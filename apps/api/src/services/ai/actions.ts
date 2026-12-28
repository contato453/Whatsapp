import type { PrismaClient } from "@azvchat/database";
import { companyFactLines } from "./company-facts.js";
import { z } from "zod";
import {
  AI_REACTION_EMOJIS,
  AI_SETTABLE_STATUSES,
  agentAllowsTool,
  AI_TOOL_NAMES,
  type AiAgentConfig,
  type AiToolName,
  type ConversationStatus,
  RealtimeEvents,
} from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import { conversationAudience } from "../../realtime/socket.js";
import type { Logger } from "pino";
import type { Server } from "socket.io";
import { AzevedoOsError, type AzevedoOsClient } from "../azevedo-os-client.js";
import { extractDocumentText } from "./knowledge-extract.js";
import { getActiveExecution, reconcileConversation } from "../../lib/follow-up-engine.js";
import { canApplyToConversation } from "../../lib/department-resource.js";
import { retrieveKnowledge, type KnowledgeSourceInput } from "./knowledge.js";
import type { AiToolCall } from "./provider.js";
import type { AiSessionState } from "./session.js";
import { buildSupervisionNotice, sendSupervisionNotice } from "./supervision-notice.js";
import { addPendingReturn } from "./same-day-return.js";

/**
 * EXECUÇÃO das ferramentas que o modelo pede. O modelo SOLICITA; quem decide
 * é este arquivo, e a decisão passa por três portas antes de encostar no
 * banco: a capacidade está ligada no agente? os argumentos são válidos? o
 * alvo (etiqueta, campo, status) é permitido para ESTA conversa? Recusa em
 * qualquer uma vira `blocked`, com motivo que volta ao modelo (para ele
 * não fingir que fez) e para o log de consumo.
 *
 * Duas execuções, uma interface: `live` grava de verdade; `dryRun` é o
 * testador — mesmas regras, mesmas recusas, nada gravado.
 */

export interface ActionConversation {
  id: string;
  organizationId: string;
  type: "individual" | "group";
  title: string;
  customTitle: string | null;
  departmentId: string | null;
  externalReference: string | null;
  externalSource: string | null;
}

export interface ActionEnvironment {
  agent: { id: string; name: string };
  config: AiAgentConfig;
  conversation: ActionConversation;
  state: AiSessionState;
  /** Etiquetas que valem para esta conversa. */
  tags: Array<{ id: string; name: string }>;
  knowledgeSources: KnowledgeSourceInput[];
  /** Respostas rápidas que valem para a conversa, quando o agente as usa como conhecimento. */
  quickReplies: KnowledgeSourceInput[];
  azevedoOsEnabled: boolean;
  /**
   * A mensagem do cliente a que `react_to_message` reage: a mais recente do
   * turno. Ausente no testador e quando a mensagem não tem id do WhatsApp.
   */
  reactTarget?: {
    messageId: string;
    externalMessageId: string;
    senderExternalId: string | null;
    whatsappInstanceId: string;
    externalChatId: string;
    assignedUserId: string | null;
  };
  /**
   * O grupo da supervisão que recebe a solicitação passada (`forward_request`)
   * e o que vai no aviso. Ausente sem grupo configurado e no testador.
   */
  supervision?: {
    targetConversationId: string;
    conversationTitle: string;
    instanceName: string | null;
    link: string | null;
  } | null;
  /** Já reagiu neste turno? O motor usa para não mandar texto por cima. */
  reacted?: boolean;
  /**
   * PDFs do Drive que o modelo pediu para mandar neste turno. Quem manda é o
   * motor, DEPOIS do texto da resposta ("Segue o contrato social."), para o
   * cliente ler a frase e receber o arquivo logo abaixo.
   */
  pendingFiles?: Array<{ data: Buffer; mimeType: string; filename: string }>;
}

/** Teto do texto de um arquivo do Drive que volta ao modelo. */
export const DRIVE_TEXT_MAX_CHARS = 12_000;
/** Teto de PDFs por turno: pedir mais que isso é engano do modelo. */
export const DRIVE_FILES_PER_TURN = 3;

export type TerminalAction =
  | { kind: "transfer"; reason: string; subject: string; need: string; summary: string }
  | { kind: "finish"; summary: string }
  | { kind: "followup"; ruleName: string | null };

export interface ActionOutcome {
  name: string;
  /** Texto devolvido ao modelo como resultado da ferramenta. */
  result: string;
  executed: boolean;
  blockedReason: string | null;
  terminal: TerminalAction | null;
  /** Trechos usados (busca na base) — para o modo debug do testador. */
  knowledgeUsed?: Array<{ sourceTitle: string; excerpt: string }>;
}

export interface ActionDeps {
  prisma: PrismaClient;
  io: Server;
  logger: Logger;
  azevedoOs: AzevedoOsClient;
  /** Só a reação usa. Opcional para os testes que não falam com o WhatsApp. */
  provider?: WhatsAppProvider;
}

const schemas = {
  save_collected_data: z.object({ field: z.string().min(1).max(40), value: z.string().min(1).max(500) }),
  update_contact_name: z.object({ name: z.string().min(2).max(120) }),
  add_tag: z.object({ name: z.string().min(1).max(120) }),
  remove_tag: z.object({ name: z.string().min(1).max(120) }),
  add_internal_note: z.object({ content: z.string().min(1).max(4000) }),
  set_conversation_status: z.object({ status: z.enum(["open", "waiting_client", "waiting_internal"]) }),
  schedule_followup: z.object({ reason: z.string().max(500).default("") }),
  search_knowledge_base: z.object({ query: z.string().min(1).max(500) }),
  lookup_company: z.object({}),
  search_company_drive: z.object({ query: z.string().trim().min(2).max(80) }),
  read_company_drive_file: z.object({ fileId: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/) }),
  send_company_drive_file: z.object({ fileId: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/) }),
  transfer_to_human: z.object({
    reason: z.string().min(1).max(500),
    subject: z.string().max(300).default(""),
    need: z.string().max(1000).default(""),
    summary: z.string().max(4000).default(""),
    // "subject": passa à equipe só este assunto e a IA segue atendendo os
    // outros. "conversation": a conversa inteira vai para a equipe e a IA
    // para. Ausente vale "subject", que é o caso comum (pedido do escritório,
    // 28/12/2026: a IA ficava muda depois de passar um assunto só).
    scope: z.enum(["subject", "conversation"]).default("subject"),
  }),
  forward_request: z.object({
    request: z.string().trim().min(3).max(1000),
    details: z.string().max(2000).default(""),
    requester: z.string().max(120).default(""),
  }),
  finish_conversation: z.object({ summary: z.string().max(2000).default("") }),
  react_to_message: z.object({ emoji: z.enum(AI_REACTION_EMOJIS) }),
} satisfies Record<AiToolName, z.ZodTypeAny>;

function isToolName(name: string): name is AiToolName {
  return (AI_TOOL_NAMES as readonly string[]).includes(name);
}

function blocked(name: string, reason: string): ActionOutcome {
  return { name, result: `Ação recusada: ${reason}`, executed: false, blockedReason: reason, terminal: null };
}

function done(name: string, result: string, terminal: TerminalAction | null = null): ActionOutcome {
  return { name, result, executed: true, blockedReason: null, terminal };
}

function stamp(state: AiSessionState, tool: string): void {
  state.actions.push({ tool, at: new Date().toISOString() });
}

/**
 * Executa (ou simula) uma ferramenta. MUTA `env.state` — é a memória do
 * atendimento, que o motor grava ao fim do turno.
 */
export async function executeTool(
  deps: ActionDeps,
  env: ActionEnvironment,
  call: AiToolCall,
  mode: "live" | "dryRun",
): Promise<ActionOutcome> {
  if (!isToolName(call.name)) return blocked(call.name, "ferramenta desconhecida.");
  const name = call.name;
  if (!agentAllowsTool(env.config, name)) {
    return blocked(name, "esta ação não está liberada para este agente.");
  }
  const parsed = schemas[name].safeParse(call.arguments);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return blocked(name, `argumentos inválidos (${issue?.path.join(".") || "?"}: ${issue?.message ?? "inválido"}).`);
  }
  const args = parsed.data as Record<string, unknown>;
  const live = mode === "live";
  const { prisma } = deps;
  const conversation = env.conversation;

  switch (name) {
    case "save_collected_data": {
      const { field, value } = args as { field: string; value: string };
      const known = env.config.dataCollection.fields.find((entry) => entry.key === field);
      if (!known) return blocked(name, `o campo "${field}" não está na lista de dados a coletar.`);
      env.state.collected[field] = value.trim();
      stamp(env.state, name);
      return done(name, `Registrado: ${known.label} = ${value.trim()}.`);
    }

    case "update_contact_name": {
      const { name: contactName } = args as { name: string };
      if (conversation.type === "group") return blocked(name, "conversa de grupo não tem nome de contato.");
      // Só quando a conversa ainda não tem nome dado pela equipe: o apelido
      // da equipe (`customTitle`) é decisão de gente e a IA não sobrescreve.
      if (conversation.customTitle) return blocked(name, "a conversa já tem um nome definido pela equipe.");
      if (live) {
        await prisma.conversation.update({ where: { id: conversation.id }, data: { customTitle: contactName.trim() } });
        conversation.customTitle = contactName.trim();
      }
      env.state.collected.nome = env.state.collected.nome ?? contactName.trim();
      stamp(env.state, name);
      return done(name, `Nome da conversa atualizado para "${contactName.trim()}".`);
    }

    case "add_tag":
    case "remove_tag": {
      const { name: tagName } = args as { name: string };
      const tag = env.tags.find((entry) => entry.name.toLowerCase() === tagName.trim().toLowerCase());
      if (!tag) return blocked(name, `a etiqueta "${tagName}" não existe ou não vale para esta conversa.`);
      if (live) {
        if (name === "add_tag") {
          await prisma.conversationTag.upsert({
            where: { conversationId_tagId: { conversationId: conversation.id, tagId: tag.id } },
            update: {},
            create: { conversationId: conversation.id, tagId: tag.id },
          });
        } else {
          await prisma.conversationTag.deleteMany({ where: { conversationId: conversation.id, tagId: tag.id } });
        }
      }
      stamp(env.state, name);
      return done(name, name === "add_tag" ? `Etiqueta "${tag.name}" aplicada.` : `Etiqueta "${tag.name}" removida.`);
    }

    case "add_internal_note": {
      const { content } = args as { content: string };
      if (live) {
        await prisma.internalNote.create({
          data: {
            organizationId: conversation.organizationId,
            conversationId: conversation.id,
            userId: null,
            content: `[${env.agent.name}] ${content.trim()}`,
          },
        });
      }
      stamp(env.state, name);
      return done(name, "Nota interna registrada (o cliente não a vê).");
    }

    case "forward_request": {
      // Passa o pedido à supervisão SEM encerrar a IA: nota interna na conversa
      // do cliente (o registro) e o resumo no grupo da supervisão (o aviso).
      const { request, details, requester } = args as { request: string; details: string; requester: string };
      const supervision = env.supervision;
      if (!supervision?.targetConversationId) {
        return blocked(name, "não há grupo da supervisão configurado neste agente. Use transfer_to_human.");
      }
      let notice: "sent" | "no_target" | "failed" | "simulated" = "simulated";
      if (live) {
        const noteLines = [`[${env.agent.name}] SOLICITAÇÃO: ${request.trim()}`];
        if (requester.trim()) noteLines.push(`Quem pediu: ${requester.trim()}`);
        if (details.trim()) noteLines.push(`Detalhes: ${details.trim()}`);
        await prisma.internalNote.create({
          data: { organizationId: conversation.organizationId, conversationId: conversation.id, userId: null, content: noteLines.join("\n") },
        });
        notice = await sendSupervisionNotice(
          { prisma, io: deps.io, logger: deps.logger, provider: deps.provider },
          {
            organizationId: conversation.organizationId,
            targetConversationId: supervision.targetConversationId,
            agentId: env.agent.id,
            agentName: env.agent.name,
            text: buildSupervisionNotice({
              kind: "request",
              agentName: env.agent.name,
              conversationTitle: supervision.conversationTitle,
              instanceName: supervision.instanceName,
              requester: requester || null,
              request,
              details: details || null,
              link: supervision.link,
            }),
          },
        );
        // Anotado para o retorno do mesmo dia, se ninguém da equipe responder.
        env.state.pendingReturns = addPendingReturn(env.state.pendingReturns, {
          subject: request,
          requester: requester || null,
          at: new Date(),
        });
      }
      stamp(env.state, name);
      return done(
        name,
        notice === "sent" || notice === "simulated"
          ? "Solicitação registrada e enviada à supervisão. Confirme ao cliente em primeira pessoa, com naturalidade, que você vai providenciar e traz o retorno por aqui. Não cite a equipe, sem protocolo e sem prometer prazo. Continue atendendo as outras dúvidas normalmente; não transfira por causa deste pedido."
          : "Solicitação registrada na nota interna, mas o aviso ao grupo da supervisão não saiu. Confirme ao cliente em primeira pessoa que você vai verificar e traz o retorno por aqui, sem citar a equipe e sem prometer prazo, e continue atendendo.",
      );
    }

    case "set_conversation_status": {
      const { status } = args as { status: ConversationStatus };
      if (!AI_SETTABLE_STATUSES.includes(status)) return blocked(name, "status não permitido.");
      if (live) {
        await prisma.conversation.update({ where: { id: conversation.id }, data: { status } });
        // Mesmo gatilho das rotas da equipe: entrar em "aguardando cliente"
        // inicia a régua de follow-up aplicável; sair dele cancela.
        await reconcileConversation(deps, conversation.id);
      }
      stamp(env.state, name);
      return done(name, `Status do atendimento: ${status}.`);
    }

    case "schedule_followup": {
      // A IA NÃO cria follow-up: ela põe a conversa em "aguardando cliente" e
      // o motor de Follow-up Automático (seção 19 do CLAUDE.md) inicia a
      // REGRA que a equipe cadastrou para este departamento/número — a mesma
      // que iniciaria se um atendente trocasse o status na mão. Sem regra
      // aplicável a conversa fica aguardando o cliente do mesmo jeito, e o
      // modelo é avisado para não prometer um lembrete que não vai sair.
      let ruleName: string | null = null;
      if (live) {
        await prisma.conversation.update({ where: { id: conversation.id }, data: { status: "waiting_client" } });
        await reconcileConversation(deps, conversation.id);
        const execution = await getActiveExecution(prisma, conversation.id);
        ruleName = execution?.rule.name ?? null;
      }
      stamp(env.state, name);
      return done(
        name,
        ruleName
          ? `Conversa em "aguardando cliente" e follow-up automático "${ruleName}" iniciado. Sua participação termina aqui.`
          : live
            ? "Conversa em \"aguardando cliente\". Não há regra de follow-up automático para esta conversa: não prometa lembrete. Sua participação termina aqui."
            : "Conversa em \"aguardando cliente\"; no atendimento real a regra de follow-up aplicável seria iniciada. Sua participação termina aqui.",
        { kind: "followup", ruleName },
      );
    }

    case "search_knowledge_base": {
      const { query } = args as { query: string };
      const sources = [...env.knowledgeSources, ...(env.config.knowledge.includeQuickReplies ? env.quickReplies : [])];
      const hits = retrieveKnowledge(sources, query, { topK: 4 });
      stamp(env.state, name);
      if (hits.length === 0) {
        return { ...done(name, "Nada encontrado na base para esta pergunta."), knowledgeUsed: [] };
      }
      const text = hits.map((hit) => `[${hit.sourceTitle}]\n${hit.text}`).join("\n\n");
      return {
        ...done(name, text),
        knowledgeUsed: hits.map((hit) => ({ sourceTitle: hit.sourceTitle, excerpt: hit.text.slice(0, 200) })),
      };
    }

    case "lookup_company": {
      if (!env.azevedoOsEnabled) return blocked(name, "a integração com o Azevedo-OS não está disponível.");
      if (conversation.externalSource !== "azevedo-os" || !conversation.externalReference) {
        return blocked(name, "esta conversa não está vinculada a uma empresa.");
      }
      try {
        const company = await deps.azevedoOs.getCompany(conversation.externalReference);
        stamp(env.state, name);
        // Tudo o que o Azevedo-OS manda da empresa vinculada, e só dela (o id
        // vem da conversa, nunca do modelo). Nada financeiro atravessa (§15).
        const lines = companyFactLines(company).map(([label, value]) => `${label}: ${value}`);
        return done(name, lines.length ? lines.join("\n") : "Empresa vinculada sem dados de cadastro preenchidos.");
      } catch (err) {
        deps.logger.warn({ event: "ai_lookup_company_failed", conversationId: conversation.id, error: String(err) });
        return blocked(name, "o Azevedo-OS não respondeu agora.");
      }
    }

    case "search_company_drive":
    case "read_company_drive_file":
    case "send_company_drive_file": {
      if (!env.azevedoOsEnabled) return blocked(name, "a integração com o Azevedo-OS não está disponível.");
      if (conversation.externalSource !== "azevedo-os" || !conversation.externalReference) {
        return blocked(name, "esta conversa não está vinculada a uma empresa.");
      }
      // A empresa é a da CONVERSA, nunca um argumento do modelo: é assim que
      // um cliente não chega à pasta de outro, por mais que peça.
      const companyId = conversation.externalReference;
      try {
        if (name === "search_company_drive") {
          const { query } = args as { query: string };
          const found = await deps.azevedoOs.searchCompanyDrive(companyId, query);
          stamp(env.state, name);
          if (!found.folderConfigured) return done(name, "A empresa não tem pasta no Drive cadastrada no Portal.");
          if (found.files.length === 0) return done(name, `Nenhum arquivo com "${query}" no nome na pasta da empresa.`);
          const lines = found.files.map(
            (f) =>
              `- ${f.name} (id: ${f.id}${f.folder ? `; pasta: ${f.folder}` : ""}${f.modifiedAt ? `; alterado em ${f.modifiedAt.slice(0, 10)}` : ""}${f.sendable ? "; PDF, pode ser enviado" : ""})`,
          );
          if (found.truncated) lines.push("(há mais resultados; refine a busca se não achou o certo)");
          return done(name, lines.join("\n"));
        }

        const { fileId } = args as { fileId: string };
        if (name === "send_company_drive_file") {
          const pending = env.pendingFiles ?? [];
          if (pending.length >= DRIVE_FILES_PER_TURN) return blocked(name, "já há arquivos demais para enviar neste turno.");
          const file = await deps.azevedoOs.downloadCompanyDriveFile(companyId, fileId);
          if (!file.sendable || file.mimeType !== "application/pdf") {
            return blocked(name, "só arquivo em PDF pode ser enviado no grupo.");
          }
          stamp(env.state, name);
          if (live) {
            pending.push({ data: file.data, mimeType: "application/pdf", filename: file.filename });
            env.pendingFiles = pending;
          }
          return done(
            name,
            `O arquivo "${file.filename}" será enviado logo depois da sua resposta. Escreva uma frase curta apresentando o documento; não cole o conteúdo.`,
          );
        }

        const file = await deps.azevedoOs.downloadCompanyDriveFile(companyId, fileId);
        const extracted = await readDriveText(file.data, file.filename, file.mimeType);
        stamp(env.state, name);
        if (!extracted) return done(name, `Não consegui ler o texto de "${file.filename}" (pode ser um documento digitalizado).`);
        const cut = extracted.length > DRIVE_TEXT_MAX_CHARS;
        return done(
          name,
          `Conteúdo de "${file.filename}"${cut ? " (trecho inicial)" : ""}:\n${cut ? extracted.slice(0, DRIVE_TEXT_MAX_CHARS) : extracted}`,
        );
      } catch (err) {
        if (err instanceof AzevedoOsError && err.failure === "not_found") {
          return blocked(name, "esse arquivo não está na pasta desta empresa.");
        }
        deps.logger.warn({ event: "ai_company_drive_failed", tool: name, conversationId: conversation.id, error: String(err) });
        return blocked(name, "o Drive da empresa não respondeu agora.");
      }
    }

    case "transfer_to_human": {
      const { reason, subject, need, summary, scope } = args as {
        reason: string;
        subject: string;
        need: string;
        summary: string;
        scope: "subject" | "conversation";
      };
      // Passar SÓ O ASSUNTO: registra a nota e avisa a supervisão, como o
      // forward_request, e a sessão continua ativa. Quem para a IA a partir
      // daí é a equipe entrando na conversa (envio pelo AZVCHAT, pelo
      // aparelho do chip ou pelo celular cadastrado), que já encerra a
      // sessão como `human_takeover`. Sem grupo da supervisão não há quem
      // saiba do assunto, então cai na transferência da conversa inteira.
      const canHandOffSubject = live ? !!env.supervision?.targetConversationId : !!env.config.handoff.notifyConversationId;
      if (scope === "subject" && canHandOffSubject) {
        let notice: "sent" | "no_target" | "failed" | "simulated" = "simulated";
        if (live && env.supervision) {
          const noteLines = [`[${env.agent.name}] ASSUNTO PASSADO À EQUIPE: ${(subject || need || reason).trim()}`];
          if (need.trim()) noteLines.push(`Necessidade: ${need.trim()}`);
          noteLines.push(`Motivo: ${reason.trim()}`);
          if (summary.trim()) noteLines.push(`Resumo: ${summary.trim()}`);
          noteLines.push("A IA segue respondendo os outros assuntos até alguém da equipe entrar na conversa.");
          await prisma.internalNote.create({
            data: { organizationId: conversation.organizationId, conversationId: conversation.id, userId: null, content: noteLines.join("\n") },
          });
          notice = await sendSupervisionNotice(
            { prisma, io: deps.io, logger: deps.logger, provider: deps.provider },
            {
              organizationId: conversation.organizationId,
              targetConversationId: env.supervision.targetConversationId,
              agentId: env.agent.id,
              agentName: env.agent.name,
              text: buildSupervisionNotice({
                kind: "transfer",
                agentName: env.agent.name,
                conversationTitle: env.supervision.conversationTitle,
                instanceName: env.supervision.instanceName,
                requester: env.state.collected.nome ?? null,
                request: need || subject || "",
                details: summary || null,
                reason,
                link: env.supervision.link,
              }),
            },
          );
          env.state.pendingReturns = addPendingReturn(env.state.pendingReturns, {
            subject: (subject || need || reason).trim(),
            requester: env.state.collected.nome ?? null,
            at: new Date(),
          });
        }
        env.state.subject = subject || env.state.subject;
        stamp(env.state, name);
        return done(
          name,
          (notice === "failed" || notice === "no_target"
            ? "Assunto registrado na nota interna, mas o aviso ao grupo da supervisão não saiu. "
            : "Assunto passado à equipe. ") +
            "Diga ao cliente em uma frase, em primeira pessoa, que você vai verificar esse assunto e traz o retorno por aqui (no assunto financeiro, use a frase do financeiro), sem prometer prazo. Continue atendendo as outras dúvidas normalmente e não chame transfer_to_human de novo para o mesmo assunto.",
        );
      }
      env.state.subject = subject || env.state.subject;
      env.state.summary = summary || env.state.summary;
      stamp(env.state, name);
      return done(name, "Transferência registrada. Não responda mais ao cliente.", {
        kind: "transfer",
        reason: reason.trim(),
        subject: subject.trim(),
        need: need.trim(),
        summary: summary.trim(),
      });
    }

    case "react_to_message": {
      const { emoji } = args as { emoji: (typeof AI_REACTION_EMOJIS)[number] };
      const target = env.reactTarget;
      if (!target) return blocked(name, "não há mensagem do cliente para reagir.");
      if (env.reacted) return blocked(name, "já reagiu à mensagem do cliente neste turno.");
      if (live) {
        if (!deps.provider) return blocked(name, "o número não está disponível para reagir.");
        await deps.provider.sendReaction(
          target.whatsappInstanceId,
          target.externalChatId,
          {
            externalMessageId: target.externalMessageId,
            fromMe: false,
            participantExternalId: conversation.type === "group" ? target.senderExternalId : null,
          },
          emoji,
        );
        // A mesma linha que a reação feita pela tela grava (`me:<org>`): é
        // o número do escritório reagindo, e a bolha mostra igual.
        const ownKey = `me:${conversation.organizationId}`;
        await prisma.messageReaction.upsert({
          where: { messageId_senderExternalId: { messageId: target.messageId, senderExternalId: ownKey } },
          update: { emoji, senderName: env.agent.name },
          create: { messageId: target.messageId, emoji, senderExternalId: ownKey, senderName: env.agent.name, fromMe: true },
        });
        const reactions = await prisma.messageReaction.findMany({ where: { messageId: target.messageId } });
        deps.io
          .to(
            conversationAudience(conversation.organizationId, {
              whatsappInstanceId: target.whatsappInstanceId,
              departmentId: conversation.departmentId,
              assignedUserId: target.assignedUserId,
            }),
          )
          .emit(RealtimeEvents.MessageReaction, {
            conversationId: conversation.id,
            messageId: target.messageId,
            reactions: reactions.map((entry) => ({ emoji: entry.emoji, senderName: entry.senderName, fromMe: entry.fromMe })),
          });
      }
      env.reacted = true;
      stamp(env.state, name);
      return done(name, `Reagiu com ${emoji} à mensagem do cliente. Não escreva texto nenhum agora.`);
    }

    case "finish_conversation": {
      const { summary } = args as { summary: string };
      env.state.summary = summary || env.state.summary;
      stamp(env.state, name);
      return done(name, "Atendimento marcado como concluído. Não responda mais.", {
        kind: "finish",
        summary: summary.trim(),
      });
    }
  }
}

/** Etiquetas que valem para esta conversa (geral ou do departamento dela). */
export async function loadApplicableTags(
  prisma: PrismaClient,
  organizationId: string,
  departmentId: string | null,
): Promise<Array<{ id: string; name: string }>> {
  const tags = await prisma.tag.findMany({
    where: { organizationId },
    include: { departments: { select: { departmentId: true } } },
    orderBy: { name: "asc" },
  });
  return tags
    .filter((tag) => canApplyToConversation(tag, departmentId))
    .map((tag) => ({ id: tag.id, name: tag.name }));
}

/**
 * O texto de um arquivo do Drive. Documento do Google já chega exportado em
 * texto ou CSV; PDF e Word passam pelo mesmo extrator da base de conhecimento.
 * Devolve `null` quando não sai texto (PDF digitalizado, formato que não lemos).
 */
async function readDriveText(data: Buffer, filename: string, mimeType: string): Promise<string | null> {
  if (mimeType.startsWith("text/")) {
    const text = data.toString("utf8").trim();
    return text || null;
  }
  const lower = filename.toLowerCase();
  const name =
    mimeType === "application/pdf" && !lower.endsWith(".pdf")
      ? `${filename}.pdf`
      : mimeType.includes("wordprocessingml") && !lower.endsWith(".docx")
        ? `${filename}.docx`
        : filename;
  try {
    const result = await extractDocumentText(data, name);
    return result.content.trim() || null;
  } catch {
    return null;
  }
}
