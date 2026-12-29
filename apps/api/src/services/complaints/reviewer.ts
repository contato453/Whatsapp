import type { Prisma, PrismaClient } from "@azvchat/database";
import {
  AI_USD_MICROS,
  COMPLAINT_LIMITS,
  classifyComplaint,
  currentAiModel,
  estimateCostMicros,
  estimateTranscriptionCostMicros,
  readAiAttachmentInsightOf,
  type ComplaintFailureReason,
  type ComplaintRunKind,
} from "@azvchat/shared";
import type { Logger } from "pino";
import type { Server } from "socket.io";
import type { SecretCipher } from "../../lib/ai-secrets.js";
import { loadAttendanceSettings } from "../../lib/attendance-settings.js";
import {
  audioSeconds,
  buildChunks,
  buildLines,
  chatKeyOf,
  isTeamMessage,
  mergeCopies,
  messageKeyOf,
  messageText,
  resolveReference,
  teamMemberName,
  type ComplaintMessage,
  type MaterialChunk,
} from "../../lib/complaints/material.js";
import { maskComplaintText } from "../../lib/complaints/masking.js";
import {
  buildCheckSystemPrompt,
  buildCheckUserMessage,
  buildComplaintSystemPrompt,
  buildComplaintUserMessage,
} from "../../lib/complaints/prompt.js";
import {
  mentionsOfficeMoney,
  parseCheckResponse,
  parseComplaintResponse,
  verifiedExcerpt,
  type ComplaintAiResponse,
} from "../../lib/complaints/response.js";
import { buildTeamDirectory, type TeamDirectory } from "../../lib/complaints/team.js";
import type { MediaStorage } from "../../lib/media-storage.js";
import { resolvePersonProfiles } from "../../lib/person-profile.js";
import { conversationDisplayTitle, resolveQualityTitles } from "../../lib/quality/title.js";
import { safeTimeZone } from "../../modules/dashboard/metrics.js";
import { ensureAttachmentInsights, resolveTranscriptionModel } from "../ai/attachments.js";
import { loadAiSettings, loadBudgetState, type AiSettingsView } from "../ai/budget.js";
import { resolveCredentials, type ResolvedCredentials } from "../ai/credentials.js";
import { AiProviderError } from "../ai/provider.js";

/**
 * O AGENTE REVISOR: lê as conversas e grava as reclamações.
 *
 * SEM TRIAGEM ANTES: a conversa inteira é lida. No relatório manual, o filtro
 * por palavras deixou passar reclamações escritas com todas as letras. Depois
 * da leitura, uma CONFERÊNCIA olha só o entorno do que foi apontado, tira o que
 * não é reclamação e junta o que se repete (ver `prompt.ts`).
 *
 * NUNCA PERDE MENSAGEM POR FALHA: cada conversa tem a própria marca de até
 * onde foi lida, e a marca só anda quando a leitura dela deu certo. IA fora do
 * ar, teto de custo ou reinício no meio deixam o resto para a noite seguinte.
 *
 * O log nunca leva conteúdo: só ids, contagens e resultado.
 */
export interface ComplaintReviewerDeps {
  prisma: PrismaClient;
  logger: Logger;
  /** Por função: o socket nasce depois das rotas (ver QualityAnalyzerDeps). */
  io: () => Server;
  storage: MediaStorage;
  aiCipher: SecretCipher;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Mensagem atrasada pela releitura entra; importação de 30 dias, não. */
const LATE_TOLERANCE_MS = 3 * DAY_MS;
const MAX_BACKLOG_MS = 7 * DAY_MS;
const OPEN_LOOKBACK_MS = 60 * DAY_MS;
const PARALLEL_CHATS = 3;
/** O raciocínio sai deste teto; apertado, a resposta volta cortada. */
const MAX_OUTPUT_TOKENS = 8_000;
/** Com raciocínio a resposta demora mais que a do atendimento. */
const MIN_TIMEOUT_MS = 90_000;
/** Falhas seguidas do provedor que encerram a leitura: insistir só gasta. */
const MAX_CONSECUTIVE_FAILURES = 5;

const MESSAGE_SELECT = {
  id: true,
  conversationId: true,
  externalMessageId: true,
  direction: true,
  type: true,
  content: true,
  senderExternalId: true,
  senderName: true,
  senderPhone: true,
  sentByUserId: true,
  timestamp: true,
  createdAt: true,
  metadata: true,
  mediaUrl: true,
  mimeType: true,
  filename: true,
} as const;

const CONVERSATION_SELECT = {
  id: true,
  type: true,
  externalChatId: true,
  title: true,
  customTitle: true,
  externalReference: true,
  externalSource: true,
  departmentId: true,
  department: { select: { isInternal: true } },
} as const;

type ChatConversation = Prisma.ConversationGetPayload<{ select: typeof CONVERSATION_SELECT }>;

interface Chat {
  key: string;
  conversations: ChatConversation[];
}

interface RunContext {
  runId: string;
  organizationId: string;
  kind: ComplaintRunKind;
  from: Date;
  to: Date;
  /** Lê a conversa inteira: o modelo padrão, barato. */
  model: string;
  /** Confere só o que foi apontado: o modelo escolhido na configuração. */
  checkModel: string;
  timeZone: string;
  credentials: ResolvedCredentials;
  aiSettings: AiSettingsView;
  team: TeamDirectory;
  capMicros: number;
  costMicros: number;
  processed: number;
  failed: number;
  found: number;
  consecutiveFailures: number;
  stop: ComplaintFailureReason | null;
}

interface Candidate {
  /** M3: a linha do cliente dentro do trecho lido. */
  ref: string;
  message: ComplaintMessage;
  found: ComplaintAiResponse["reclamacoes"][number];
}

export class ComplaintReviewer {
  constructor(private readonly deps: ComplaintReviewerDeps) {}

  /** Cria o registro da leitura. Quem chama decide se espera o `execute`. */
  async start(input: {
    organizationId: string;
    kind: ComplaintRunKind;
    from: Date;
    to: Date;
    requestedById?: string | null;
  }): Promise<string> {
    const run = await this.deps.prisma.complaintRun.create({
      data: {
        organizationId: input.organizationId,
        kind: input.kind,
        periodFrom: input.from,
        periodTo: input.to,
        requestedById: input.requestedById ?? null,
      },
    });
    return run.id;
  }

  /** Nunca lança: falha vira estado da leitura, que a tela e o relatório mostram. */
  async execute(runId: string): Promise<void> {
    try {
      await this.run(runId);
    } catch (err) {
      this.deps.logger.error({ event: "complaint_run_failed", runId, error: String(err) });
      await this.finish(runId, "failed", "unexpected").catch(() => undefined);
    }
  }

  private async run(runId: string): Promise<void> {
    const { prisma, logger } = this.deps;
    const run = await prisma.complaintRun.findUnique({ where: { id: runId } });
    if (!run) return;
    const { organizationId } = run;
    const settings = await prisma.complaintSettings.findUnique({
      where: { organizationId },
      include: { instances: { select: { instanceId: true } } },
    });
    const instanceIds = settings?.instances.map((row) => row.instanceId) ?? [];
    if (!settings || instanceIds.length === 0) return this.finish(runId, "completed", null);

    const credentials = await resolveCredentials(prisma, this.deps.aiCipher, logger, organizationId);
    if (!credentials) return this.finish(runId, "failed", "ai_not_configured");
    const aiSettings = await loadAiSettings(prisma, organizationId);
    if ((await loadBudgetState(prisma, organizationId, aiSettings)).blocked) {
      return this.finish(runId, "failed", "budget_blocked");
    }

    const kind = run.kind as ComplaintRunKind;
    const isTest = kind === "test";
    const [phones, users, excludedPeople] = await Promise.all([
      prisma.whatsAppInstance.findMany({ where: { organizationId }, select: { phoneNumber: true } }),
      // Inativos também: quem saiu da equipe continua no histórico das conversas.
      prisma.user.findMany({ where: { organizationId }, select: { name: true, whatsappPhone: true } }),
      // Conversa individual deixada de fora é de alguém de dentro: nos grupos
      // de cliente a mesma pessoa também fala pelo escritório.
      prisma.conversation.findMany({
        where: { organizationId, type: "individual", id: { in: settings.excludedConversationIds } },
        select: { externalChatId: true, title: true, customTitle: true },
      }),
    ]);
    const attendance = await loadAttendanceSettings(prisma, organizationId);
    const context: RunContext = {
      runId,
      organizationId,
      kind,
      from: run.periodFrom,
      to: run.periodTo,
      model: currentAiModel(credentials.defaultModel),
      checkModel: currentAiModel(settings.model ?? credentials.defaultModel),
      timeZone: safeTimeZone(attendance.timezone),
      credentials,
      aiSettings,
      team: buildTeamDirectory({
        instancePhones: phones.map((row) => row.phoneNumber),
        users,
        excludedPeople: excludedPeople.map((row) => ({
          externalChatId: row.externalChatId,
          title: row.customTitle ?? row.title,
        })),
      }),
      capMicros: (isTest ? COMPLAINT_LIMITS.testCostCapUsd : COMPLAINT_LIMITS.nightlyCostCapUsd) * AI_USD_MICROS,
      costMicros: 0,
      processed: 0,
      failed: 0,
      found: 0,
      consecutiveFailures: 0,
      stop: null,
    };
    // Teste novo começa do zero, e só mexe no que é de teste.
    if (isTest) await prisma.complaint.deleteMany({ where: { organizationId, isTest: true } });

    const chats = await this.loadChats(context, instanceIds, [
      ...settings.excludedConversationIds,
      ...[settings.csConversationId, settings.financeiroConversationId].filter((id): id is string => id !== null),
    ]);
    await prisma.complaintRun.update({
      where: { id: runId },
      data: {
        model: context.checkModel === context.model ? context.model : `${context.model} + ${context.checkModel}`,
        conversationCount: chats.length,
      },
    });

    const queue = [...chats];
    const worker = async (): Promise<void> => {
      for (let chat = queue.shift(); chat && !context.stop; chat = queue.shift()) await this.readChat(context, chat);
    };
    await Promise.all(Array.from({ length: PARALLEL_CHATS }, worker));
    // Quem ficou na fila (teto de custo, IA fora do ar) e nunca foi lido precisa
    // de marca no COMEÇO deste período: sem ela, a próxima noite partiria do
    // fim desta e pularia o trecho sem ninguém ver.
    if (!isTest && queue.length > 0) {
      await prisma.complaintReadMark.createMany({
        data: queue.map((chat) => ({ organizationId, chatKey: chat.key, readUntil: context.from })),
        skipDuplicates: true,
      });
    }

    // Nada processado e tudo falhando é queda da IA, e não "leitura incompleta".
    const reason = context.stop ?? (context.failed > 0 ? "some_conversations_failed" : null);
    const status = !reason ? "completed" : context.processed === 0 && reason === "ai_unavailable" ? "failed" : "partial";
    await this.finish(runId, status, reason, context);
  }

  /**
   * Os chats com novidade do cliente no período, com as cópias do mesmo grupo
   * juntas. Chat com reclamação em aberto entra também quando só a EQUIPE
   * escreveu: é assim que a solução aparece.
   */
  private async loadChats(context: RunContext, instanceIds: string[], excludedIds: string[]): Promise<Chat[]> {
    const { prisma } = this.deps;
    const { organizationId } = context;
    const isTest = context.kind === "test";
    const recent: Prisma.MessageWhereInput = isTest
      ? { timestamp: { gte: context.from, lt: context.to } }
      : { createdAt: { gt: new Date(context.to.getTime() - MAX_BACKLOG_MS), lte: context.to } };
    const openKeys = isTest
      ? []
      : (
          await prisma.complaint.findMany({
            where: { organizationId, isTest: false, situation: "aberta", reviewStatus: { not: "discarded" } },
            select: { chatKey: true },
            distinct: ["chatKey"],
          })
        ).map((row) => row.chatKey);

    const conversations = await prisma.conversation.findMany({
      where: {
        organizationId,
        whatsappInstanceId: { in: instanceIds },
        OR: [
          { messages: { some: { ...recent, direction: "inbound", deletedAt: null } } },
          {
            AND: [
              { OR: [{ externalChatId: { in: openKeys } }, { id: { in: openKeys } }] },
              { messages: { some: { ...recent, deletedAt: null } } },
            ],
          },
        ],
      },
      select: CONVERSATION_SELECT,
    });

    const excluded = await prisma.conversation.findMany({
      where: { organizationId, id: { in: excludedIds } },
      select: { id: true, type: true, externalChatId: true },
    });
    // Pela chave do chat, e não pelo id: o grupo de destino existe em mais de
    // um número, e a cópia seria lida como conversa de cliente.
    const skip = new Set(excluded.map(chatKeyOf));
    const chats = new Map<string, Chat>();
    for (const conversation of conversations) {
      const key = chatKeyOf(conversation);
      if (conversation.department?.isInternal) skip.add(key);
      if (/@(broadcast|newsletter)$/.test(conversation.externalChatId)) skip.add(key);
      const chat = chats.get(key) ?? { key, conversations: [] };
      chat.conversations.push(conversation);
      chats.set(key, chat);
    }
    return [...chats.values()].filter((chat) => !skip.has(chat.key)).sort((a, b) => a.key.localeCompare(b.key));
  }

  private async readChat(context: RunContext, chat: Chat): Promise<void> {
    const { prisma, logger } = this.deps;
    const isTest = context.kind === "test";
    const markWhere = { organizationId_chatKey: { organizationId: context.organizationId, chatKey: chat.key } };
    const mark = isTest ? null : await prisma.complaintReadMark.findUnique({ where: markWhere });
    const since = mark?.readUntil ?? context.from;
    try {
      await this.review(context, chat, since);
      if (!isTest) {
        await prisma.complaintReadMark.upsert({
          where: markWhere,
          create: { organizationId: context.organizationId, chatKey: chat.key, readUntil: context.to },
          update: { readUntil: context.to },
        });
      }
      context.processed += 1;
      context.consecutiveFailures = 0;
    } catch (err) {
      const provider = err instanceof AiProviderError ? err : null;
      if (err instanceof CostCapReached) {
        context.stop ??= "cost_cap";
      } else {
        context.failed += 1;
        context.consecutiveFailures += 1;
        logger.warn({
          event: "complaint_chat_failed",
          runId: context.runId,
          conversationId: chat.conversations[0]?.id,
          code: provider?.code ?? "unexpected",
          error: provider ? undefined : String(err),
        });
        if (provider?.permanent || (provider && context.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES)) {
          context.stop ??= "ai_unavailable";
        }
      }
      // Sem marca, a próxima noite começaria do período DELA e pularia este
      // trecho em silêncio. Gravar o começo é o que garante a releitura.
      if (!isTest && !mark) {
        await prisma.complaintReadMark
          .create({ data: { organizationId: context.organizationId, chatKey: chat.key, readUntil: since } })
          .catch(() => undefined);
      }
    }
    await prisma.complaintRun
      .update({ where: { id: context.runId }, data: progressOf(context) })
      .catch(() => undefined);
  }

  private async review(context: RunContext, chat: Chat, since: Date): Promise<void> {
    const { prisma } = this.deps;
    const isTest = context.kind === "test";
    const conversationIds = chat.conversations.map((conversation) => conversation.id);
    const where: Prisma.MessageWhereInput = {
      conversationId: { in: conversationIds },
      deletedAt: null,
      ...(isTest
        ? { timestamp: { gte: context.from, lt: context.to } }
        : {
            createdAt: { gt: since, lte: context.to },
            timestamp: { gte: new Date(since.getTime() - LATE_TOLERANCE_MS) },
          }),
    };
    const rows = await prisma.message.findMany({ where, orderBy: { timestamp: "asc" }, select: MESSAGE_SELECT });
    let fresh = mergeCopies(rows as ComplaintMessage[]);
    const open = await this.loadKnown(context, chat.key, true);
    const isClient = (message: ComplaintMessage) =>
      !isTeamMessage(message, context.team) && message.type !== "call";
    if (fresh.length === 0 || (open.length === 0 && !fresh.some(isClient))) return;

    fresh = await this.transcribe(context, chat, fresh, isClient);

    const first = fresh[0] as ComplaintMessage;
    const freshKeys = new Set(fresh.map(messageKeyOf));
    const before = await prisma.message.findMany({
      where: { conversationId: { in: conversationIds }, deletedAt: null, timestamp: { lt: first.timestamp } },
      orderBy: { timestamp: "desc" },
      // Folga para as cópias do mesmo grupo, que são fundidas logo abaixo.
      take: COMPLAINT_LIMITS.contextMessages * chat.conversations.length,
      select: MESSAGE_SELECT,
    });
    const contextLines = buildLines(
      mergeCopies(before as ComplaintMessage[]).filter((message) => !freshKeys.has(messageKeyOf(message))),
      context.team,
    );
    const chunks = buildChunks(contextLines, buildLines(fresh, context.team), context.timeZone);

    for (const chunk of chunks) {
      const known = await this.loadKnown(context, chat.key, false);
      const refs = new Map(known.map((item, index) => [`R${index + 1}`, item]));
      const input = {
        isGroup: chat.conversations[0]?.type === "group",
        open: [...refs].map(([ref, item]) => ({
          ref,
          date: item.occurredAt.toLocaleDateString("pt-BR", { timeZone: context.timeZone }),
          situation: item.situation,
          reason: maskComplaintText(item.reason),
        })),
      };
      const response = await this.ask(
        context,
        chat,
        context.model,
        buildComplaintSystemPrompt(),
        buildComplaintUserMessage({ ...input, material: chunk.text }),
        parseComplaintResponse,
      );

      for (const update of response.atualizacoes) {
        const item = refs.get(update.registro);
        if (!item) continue;
        await prisma.complaint.update({
          where: { id: item.id },
          data: {
            situation: update.situacao,
            ...(update.insistiu ? { repeatCount: { increment: 1 }, repeatedAt: context.to } : {}),
            ...(update.como_foi_tratada ? { outcome: update.como_foi_tratada } : {}),
          },
        });
      }
      const candidates = this.candidates(context, chunk, response.reclamacoes);
      const checked = await this.check(context, chat, chunk, input, candidates);
      for (const item of checked.repeated) {
        const original = refs.get(item.ref);
        if (original) {
          await prisma.complaint.update({
            where: { id: original.id },
            data: { repeatCount: { increment: 1 }, repeatedAt: context.to, situation: item.found.situacao },
          });
        }
      }
      for (const { message, found } of checked.confirmed) await this.save(context, chat, fresh, message, found);
    }
  }

  /** Referência inventada ou de contexto não vira registro, e fica no log. */
  private candidates(
    context: RunContext,
    chunk: MaterialChunk,
    found: ComplaintAiResponse["reclamacoes"],
  ): Candidate[] {
    const result: Candidate[] = [];
    for (const item of found) {
      const ref = resolveReference(chunk, item.mensagem, item.trecho);
      const line = ref ? chunk.references.get(ref) : undefined;
      if (ref && line) result.push({ ref, message: line.message, found: item });
    }
    if (result.length < found.length) {
      this.deps.logger.info({
        event: "complaint_reference_dropped",
        runId: context.runId,
        count: found.length - result.length,
      });
    }
    return result;
  }

  /**
   * A CONFERÊNCIA. Falhou (IA fora do formato, tempo esgotado)? Vale a leitura:
   * apontar demais a equipe descarta num clique, e perder em silêncio não tem
   * conserto. Só o teto de custo e a chave recusada interrompem.
   */
  private async check(
    context: RunContext,
    chat: Chat,
    chunk: MaterialChunk,
    input: Omit<Parameters<typeof buildCheckUserMessage>[0], "candidates" | "material">,
    candidates: Candidate[],
  ): Promise<{ confirmed: Candidate[]; repeated: Candidate[] }> {
    if (candidates.length === 0) return { confirmed: [], repeated: [] };
    const keys = new Map(candidates.map((candidate, index) => [`C${index + 1}`, candidate]));
    let answer;
    try {
      answer = await this.ask(
        context,
        chat,
        context.checkModel,
        buildCheckSystemPrompt(),
        buildCheckUserMessage({
          ...input,
          candidates: [...keys].map(([ref, item]) => ({
            ref,
            message: item.ref,
            reason: maskComplaintText(item.found.motivo),
          })),
          material: chunk.around(
            candidates.map((item) => item.ref),
            COMPLAINT_LIMITS.checkWindow,
          ),
        }),
        parseCheckResponse,
      );
    } catch (err) {
      if (err instanceof CostCapReached || (err instanceof AiProviderError && err.permanent)) throw err;
      this.deps.logger.warn({ event: "complaint_check_failed", runId: context.runId, count: candidates.length });
      return { confirmed: candidates, repeated: [] };
    }
    const verdicts = new Map(answer.conferencia.map((item) => [item.candidata, item]));
    const confirmed: Candidate[] = [];
    /** `ref` aqui é a da reclamação já registrada (R1). */
    const repeated: Candidate[] = [];
    for (const [key, candidate] of keys) {
      const verdict = verdicts.get(key);
      if (!verdict) {
        confirmed.push(candidate);
        continue;
      }
      if (!verdict.confirma) continue;
      if (verdict.repete && input.open.some((item) => item.ref === verdict.repete)) {
        repeated.push({ ...candidate, ref: verdict.repete });
        continue;
      }
      // Repetir outra candidata só vale se a outra também foi confirmada.
      const twin = verdict.repete && verdict.repete !== key ? verdicts.get(verdict.repete) : undefined;
      if (twin?.confirma && !twin.repete) continue;
      confirmed.push({
        ...candidate,
        found: {
          ...candidate.found,
          fatos: verdict.fatos,
          area: verdict.area,
          // As duas passadas discordando da área é dúvida, e dúvida é Financeiro.
          area_certa: verdict.area_certa && candidate.found.area_certa && verdict.area === candidate.found.area,
        },
      });
    }
    return { confirmed, repeated };
  }

  /**
   * As reclamações que este chat já tem. As resolvidas entram também: sem elas,
   * a mesma queixa citada de novo dois dias depois virava outra.
   */
  private loadKnown(context: RunContext, chatKey: string, onlyOpen: boolean) {
    return this.deps.prisma.complaint.findMany({
      where: {
        organizationId: context.organizationId,
        isTest: context.kind === "test",
        chatKey,
        reviewStatus: { not: "discarded" },
        occurredAt: { gte: new Date(context.to.getTime() - OPEN_LOOKBACK_MS) },
        ...(onlyOpen ? { situation: "aberta" } : {}),
      },
      orderBy: { occurredAt: "desc" },
      take: 15,
      select: { id: true, reason: true, occurredAt: true, situation: true },
    });
  }

  /** Só áudio do CLIENTE, só o que falta e só até o teto de duração. */
  private async transcribe(
    context: RunContext,
    chat: Chat,
    messages: ComplaintMessage[],
    isClient: (message: ComplaintMessage) => boolean,
  ): Promise<ComplaintMessage[]> {
    const pending = messages.filter(
      (message) =>
        message.type === "audio" &&
        isClient(message) &&
        readAiAttachmentInsightOf("audio", message.metadata) == null &&
        (audioSeconds(message.metadata) ?? 0) <= COMPLAINT_LIMITS.maxAudioSeconds,
    );
    if (pending.length === 0) return messages;
    const model = resolveTranscriptionModel(context.aiSettings.transcriptionModel);
    const metadata = new Map<string, unknown>();
    for (const message of pending) {
      this.assertBudget(context);
      const conversation = await this.deps.prisma.conversation.findUnique({ where: { id: message.conversationId } });
      if (!conversation) continue;
      const [read] = await ensureAttachmentInsights(
        { prisma: this.deps.prisma, io: this.deps.io(), logger: this.deps.logger, media: this.deps.storage },
        {
          organizationId: context.organizationId,
          conversation,
          credentials: context.credentials,
          timeoutMs: context.aiSettings.timeoutMs,
          sessionId: null,
          agent: null,
          pricingOverrides: context.aiSettings.pricingOverrides,
          audio: { enabled: true, model },
          image: { enabled: false, model: context.credentials.defaultModel },
          document: { enabled: false },
        },
        [message],
      );
      if (read) metadata.set(message.id, read.metadata);
      context.costMicros += estimateTranscriptionCostMicros(model, audioSeconds(message.metadata)) ?? 0;
    }
    return messages.map((message) =>
      metadata.has(message.id) ? { ...message, metadata: metadata.get(message.id) } : message,
    );
  }

  private assertBudget(context: RunContext): void {
    if (context.stop) throw new CostCapReached();
    if (context.costMicros >= context.capMicros) throw new CostCapReached();
  }

  /** Uma retentativa, inclusive para resposta fora do formato. */
  private async ask<T>(
    context: RunContext,
    chat: Chat,
    model: string,
    system: string,
    user: string,
    parse: (raw: string | null) => T | null,
  ): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      this.assertBudget(context);
      const startedAt = Date.now();
      try {
        const result = await context.credentials.provider.chat({
          apiKey: context.credentials.apiKey,
          model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          // Sem ferramenta nenhuma: a leitura aponta, não age.
          tools: [],
          temperature: 0,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          timeoutMs: Math.max(context.aiSettings.timeoutMs, MIN_TIMEOUT_MS),
          // Na retentativa, sem raciocínio: se foi ele que estourou o teto ou o
          // tempo, repetir igual falharia igual.
          ...(attempt === 1 ? { reasoning: "low" as const } : {}),
        });
        const cost = estimateCostMicros(
          model,
          result.usage.inputTokens,
          result.usage.outputTokens,
          context.aiSettings.pricingOverrides,
        );
        context.costMicros += cost ?? 0;
        const parsed = parse(result.content);
        await this.logUsage(context, chat, model, result.usage, cost, startedAt, parsed ? null : "invalid_response");
        if (parsed) return parsed;
        lastError = new AiProviderError("invalid_response", "Resposta fora do formato.");
      } catch (err) {
        lastError = err;
        const code = err instanceof AiProviderError ? err.code : "unexpected";
        await this.logUsage(context, chat, model, { inputTokens: 0, outputTokens: 0 }, null, startedAt, code);
        if (err instanceof AiProviderError && err.permanent) throw err;
      }
    }
    throw lastError;
  }

  private async save(
    context: RunContext,
    chat: Chat,
    messages: ComplaintMessage[],
    message: ComplaintMessage,
    found: ComplaintAiResponse["reclamacoes"][number],
  ): Promise<void> {
    const { prisma } = this.deps;
    // Na dúvida entre as áreas, vai para o Financeiro: errar para cá mostra a
    // menos gente; errar para a CS mostraria cobrança a quem não pode ver.
    const certain = found.area_certa && !(found.area === "cs" && mentionsOfficeMoney(found.motivo, messageText(message)));
    const area = certain ? found.area : "financeiro";
    const { severity, impact } = classifyComplaint(found.fatos);
    const dedupeKey = `${chat.key}:${messageKeyOf(message)}:${area}`;
    const conversation =
      chat.conversations.find((candidate) => candidate.id === message.conversationId) ??
      (chat.conversations[0] as ChatConversation);
    const titles = await resolveQualityTitles(prisma, context.organizationId, [conversation]);
    const linked = chat.conversations.find((item) => item.externalSource === "azevedo-os" && item.externalReference);
    try {
      await prisma.complaint.create({
        data: {
          organizationId: context.organizationId,
          runId: context.runId,
          isTest: context.kind === "test",
          chatKey: chat.key,
          dedupeKey,
          conversationId: conversation.id,
          messageId: message.id,
          area,
          areaUncertain: !certain,
          severity,
          impact,
          situation: found.situacao,
          // Empresa vinculada no Azevedo-OS junta os vários grupos dela.
          companyKey: linked ? `os:${linked.externalReference}` : chat.key,
          companyName: titles.get(conversation.id) ?? conversationDisplayTitle(conversation) ?? "Conversa sem nome",
          complainantName: await this.complainantName(context, conversation, message),
          reason: maskComplaintText(found.motivo),
          excerpt: verifiedExcerpt(found.trecho, maskComplaintText(messageText(message))) || "[áudio ou arquivo sem texto]",
          handledByName: await this.handledBy(context, messages, message),
          outcome: found.como_foi_tratada ? maskComplaintText(found.como_foi_tratada) : null,
          fromAudio: message.type === "audio",
          occurredAt: message.timestamp,
        },
      });
      context.found += 1;
    } catch (err) {
      // Já registrada (noite repetida depois de uma falha no meio): a linha que
      // existe pode ter sido conferida por alguém e nunca é sobrescrita.
      if ((err as { code?: string }).code === "P2002") return;
      throw err;
    }
  }

  /** O nome que a equipe deu à pessoa vence o que ela pôs no WhatsApp. */
  private async complainantName(
    context: RunContext,
    conversation: ChatConversation,
    message: ComplaintMessage,
  ): Promise<string | null> {
    if (conversation.type !== "group") return null;
    if (message.senderExternalId) {
      const profiles = await resolvePersonProfiles(this.deps.prisma, context.organizationId, [message.senderExternalId]);
      const custom = profiles.get(message.senderExternalId)?.customName?.trim();
      if (custom) return custom;
    }
    return message.senderName?.trim() || null;
  }

  /** A primeira PESSOA da equipe que falou depois da reclamação. */
  private async handledBy(
    context: RunContext,
    messages: ComplaintMessage[],
    complaint: ComplaintMessage,
  ): Promise<string | null> {
    for (const message of messages) {
      if (message.timestamp <= complaint.timestamp) continue;
      if (message.sentByUserId) {
        const user = await this.deps.prisma.user.findUnique({
          where: { id: message.sentByUserId },
          select: { name: true },
        });
        if (user) return user.name;
      }
      if (message.direction === "inbound" && isTeamMessage(message, context.team)) {
        return teamMemberName(message) ?? message.senderName ?? "Equipe";
      }
    }
    return null;
  }

  private async logUsage(
    context: RunContext,
    chat: Chat,
    model: string,
    usage: { inputTokens: number; outputTokens: number },
    costMicros: number | null,
    startedAt: number,
    errorCode: string | null,
  ): Promise<void> {
    try {
      await this.deps.prisma.aiUsageLog.create({
        data: {
          organizationId: context.organizationId,
          conversationId: chat.conversations[0]?.id ?? null,
          departmentId: chat.conversations[0]?.departmentId ?? null,
          provider: context.credentials.kind,
          model,
          kind: "complaints",
          outcome: errorCode === "timeout" ? "timeout" : errorCode ? "error" : "ok",
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          // Resposta fora do formato foi cobrada do mesmo jeito.
          costMicros,
          durationMs: Date.now() - startedAt,
          errorCode,
          toolsRequested: [],
          toolsExecuted: [],
          toolsBlocked: [],
        },
      });
    } catch (err) {
      this.deps.logger.warn({ event: "complaint_usage_log_failed", error: String(err) });
    }
  }

  private async finish(
    runId: string,
    status: "completed" | "partial" | "failed",
    failureReason: ComplaintFailureReason | null,
    context?: RunContext,
  ): Promise<void> {
    await this.deps.prisma.complaintRun.update({
      where: { id: runId },
      data: { status, failureReason, finishedAt: new Date(), ...(context ? progressOf(context) : {}) },
    });
    this.deps.logger.info({
      event: "complaint_run_finished",
      runId,
      status,
      failureReason,
      processed: context?.processed ?? 0,
      failed: context?.failed ?? 0,
      found: context?.found ?? 0,
      costMicros: context?.costMicros ?? 0,
    });
  }
}

class CostCapReached extends Error {}

function progressOf(context: RunContext) {
  return {
    processedCount: context.processed,
    failedCount: context.failed,
    complaintCount: context.found,
    costMicros: Math.round(context.costMicros),
  };
}
