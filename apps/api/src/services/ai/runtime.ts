import type { AiAgent, AiAgentVersion, AiAutomation, AiSession, Conversation, Prisma, PrismaClient } from "@azvchat/database";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import {
  AI_ATTACHMENT_CONTEXT_LABELS,
  AI_DEFAULT_SAME_DAY_RETURN_MESSAGE,
  AI_MESSAGE_ORIGIN,
  RealtimeEvents,
  agentAcceptsConversationType,
  agentAllowsTool,
  formatPhone,
  agentServesDepartment,
  agentServesSelectedConversation,
  estimateCostMicros,
  type AiAgentConfig,
  type AiAgentConversationType,
  type AiChatTurn,
  type AiMessageOriginMetadata,
  type AiProviderKind,
  type AiSessionEndReason,
  type AiTestDebugDto,
  type AiTestResultDto,
  type AiUsageOutcome,
  readAiAttachmentInsight,
  readTeamMemberMark,
  currentAiModel,
} from "@azvchat/shared";
import type { Server } from "socket.io";
import type { Logger } from "pino";
import type { SecretCipher } from "../../lib/ai-secrets.js";
import type { MediaStorage } from "../../lib/media-storage.js";
import { loadAttendanceSettings } from "../../lib/attendance-settings.js";
import { isWithinBusinessHours } from "../../lib/automation/business-hours.js";
import { assignToUserData } from "../../lib/conversation-assignment.js";
import { conversationInclude } from "../../lib/conversation-events.js";
import { eligibleAssigneeWhere } from "../../lib/default-assignee.js";
import { resolveConversationPersonName, resolvePersonProfiles } from "../../lib/person-profile.js";
import { handleOutboundMessage, reconcileConversation } from "../../lib/follow-up-engine.js";
import { serializeConversation, serializeMessage } from "../../lib/serialize.js";
import { conversationAudience } from "../../realtime/socket.js";
import type { AuditService } from "../../modules/audit/service.js";
import type { AzevedoOsClient } from "../azevedo-os-client.js";
import { buildPreview } from "../message-ingest.js";
import {
  executeTool,
  loadApplicableTags,
  type ActionEnvironment,
  type ActionOutcome,
  type TerminalAction,
} from "./actions.js";
import { checkBudgetAlerts, loadAiSettings, loadBudgetState, type AiSettingsView } from "./budget.js";
import { parseStoredAgentConfig } from "./config-schema.js";
import { resolveCredentials, type ResolvedCredentials } from "./credentials.js";
import { retrieveKnowledge, type KnowledgeHit, type KnowledgeSourceInput } from "./knowledge.js";
import { buildHandoffSummary, buildSystemPrompt, type PromptContext } from "./prompt-builder.js";
import { AiProviderError, type AiChatMessage, type AiToolCall } from "./provider.js";
import {
  emitAiSession,
  endAiSession,
  interruptAiSessionForHuman,
  readSessionState,
  type AiSessionState,
} from "./session.js";
import { buildToolDefinitions } from "./tools.js";
import { companyFactLines } from "./company-facts.js";
import { ensureAttachmentInsights, resolveTranscriptionModel } from "./attachments.js";
import { buildSupervisionNotice, conversationLink, sendSupervisionNotice } from "./supervision-notice.js";
import { dueReturns } from "./same-day-return.js";

/**
 * O MOTOR do atendimento por IA.
 *
 * Caminho de uma mensagem recebida:
 *   WhatsApp → ingestão (grava a mensagem como sempre) → `onInboundMessage`
 *   → há sessão ativa? senão, alguma AUTOMAÇÃO casa? → turno: contexto
 *   permitido + histórico recente + conhecimento relevante → provedor →
 *   ferramentas (validadas pelo backend) → resposta pelo MESMO envio do
 *   WhatsApp → consumo e log → tempo real.
 *
 * Concorrência, em três camadas, porque cada uma cobre um caso diferente:
 *   1. DEBOUNCE por conversa (2,5s): duas mensagens rápidas do cliente viram
 *      um turno só, com as duas no contexto;
 *   2. FILA por conversa em memória: nunca há dois turnos da mesma conversa
 *      ao mesmo tempo, e mensagem que chega DURANTE um turno agenda o
 *      próximo (não é perdida nem respondida duas vezes);
 *   3. `lastProcessedMessageId` no banco: o turno lê "o que chegou depois
 *      do que já respondi" — sobrevive a reinício, e a varredura periódica
 *      (`sweep`) retoma o que ficou pendente quando o processo caiu no meio.
 * O índice parcial de "uma sessão ativa por conversa" fecha a última porta.
 *
 * Humano assumiu: as rotas chamam `interruptAiSessionForHuman`; e o turno
 * RELÊ a sessão antes de enviar — resposta gerada para uma sessão que
 * acabou de ser interrompida é descartada, nunca enviada.
 */

const DEBOUNCE_MS = 2_500;
const MAX_TOOL_ROUNDS = 4;
const MAX_OUTPUT_TOKENS = 700;
const SWEEP_MS = 60_000;
/** Turno pendente há mais que isto sem trava em memória = ficou do reinício. */
const STALE_PENDING_MS = 45_000;

/** "deferred" = turno adiado por estar fora do horário do agente (a varredura retoma). */
type TurnOutcome = "done" | "deferred";

interface TypingKeeper {
  started: boolean;
  timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>;
  stop?: () => void;
}

/** O WhatsApp apaga o "digitando..." em uns 10 s; renova antes disso. */
const TYPING_REFRESH_MS = 8_000;
/** Teto do aviso, para um turno travado não deixar o cliente esperando. */
const TYPING_MAX_MS = 90_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AiRuntimeDeps {
  prisma: PrismaClient;
  io: Server;
  logger: Logger;
  provider: WhatsAppProvider;
  audit: AuditService;
  azevedoOs: AzevedoOsClient;
  cipher: SecretCipher;
  /**
   * Storage da mídia — é de onde sai o ÁUDIO que vai ser transcrito para a IA
   * entender o que o cliente gravou (ver `transcription.ts`). O mesmo driver
   * que serve a rota autenticada de mídia: o arquivo nunca é buscado por URL.
   */
  media: MediaStorage;
  /**
   * Domínio da tela (o primeiro de WEB_ORIGIN), para o aviso à supervisão
   * levar o link da conversa. Ausente, o aviso sai sem link.
   */
  webOrigin?: string;
}

type SessionRow = AiSession & {
  agent: AiAgent;
  agentVersion: AiAgentVersion | null;
};

interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  costMicros: number | null;
  requests: number;
}

/**
 * Encerramentos que não mandam o aviso de contingência ao cliente: todos os
 * que são DECISÃO DA EQUIPE (desligar o agente, a automação ou o fluxo,
 * tirar um departamento, um tipo de conversa ou a conversa do piloto). São
 * arrumação interna, e o aviso faria o cliente notar uma troca que nada tem
 * a ver com ele (pedido do escritório: "não queria que o cliente recebesse
 * msg de contingência"). O aviso fica só para quando a IA FALHA no meio do
 * atendimento (provedor, limite, orçamento): ali o cliente acabou de
 * perguntar e ficaria no silêncio até alguém da equipe ver. Em todos os
 * casos a conversa vai para a fila humana do mesmo jeito, com o resumo em
 * nota interna e o aviso ao grupo da supervisão.
 */
const SILENT_END_REASONS: ReadonlySet<AiSessionEndReason> = new Set<AiSessionEndReason>([
  "agent_disabled",
  "automation_disabled",
  "flow_disabled",
  "conversation_type_excluded",
  "department_excluded",
  "conversation_not_selected",
]);

/** Este encerramento é decisão da equipe, e por isso não avisa o cliente? */
export function isSilentEndReason(reason: AiSessionEndReason): boolean {
  return SILENT_END_REASONS.has(reason);
}

export class AiRuntime {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly chains = new Map<string, Promise<void>>();
  /**
   * Quando chegou a mensagem do cliente que o turno está respondendo, por
   * conversa. É a régua do tempo de resposta (`responseDelaySeconds` conta a
   * partir daqui) e do "digitando...". Vive só durante o `handleInbound`.
   */
  private readonly pace = new Map<string, Date>();
  /** O "digitando..." ligado agora, por conversa (no máximo um). */
  private readonly typing = new Map<string, TypingKeeper>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: AiRuntimeDeps) {}

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.deps.logger.info({ event: "ai_runtime_started" });
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  // -------------------------------------------------------------------------
  // Entrada
  // -------------------------------------------------------------------------

  /**
   * Chamado pelo instance-manager depois que a ingestão gravou uma mensagem
   * RECEBIDA nova. Nunca lança: falha aqui não pode encostar no caminho da
   * mensagem, que já está no banco.
   */
  onInboundMessage(input: { organizationId: string; conversationId: string; messageId: string }): void {
    const existing = this.timers.get(input.conversationId);
    if (existing) clearTimeout(existing);
    this.timers.set(
      input.conversationId,
      setTimeout(() => {
        this.timers.delete(input.conversationId);
        this.enqueue(input.conversationId, () => this.handleInbound(input.organizationId, input.conversationId));
      }, DEBOUNCE_MS),
    );
  }

  /**
   * Alguém da EQUIPE escreveu na conversa pelo próprio celular (o WhatsApp
   * pessoal do cadastro bateu com o remetente). Para a IA na hora, como se a
   * pessoa tivesse respondido pelo AZVCHAT, e descarta o turno que estava
   * esperando o debounce: a pergunta do cliente que chegou segundos antes já
   * está sendo respondida por gente, e a IA começar uma sessão por cima dela
   * é exatamente a conversa dupla que isto veio impedir.
   *
   * A sessão encerrada não volta sozinha (mesma regra de "humano assumiu"):
   * só depois de a conversa ser concluída, ou por "Devolver para IA". Nunca
   * lança.
   */
  async onTeamMemberMessage(input: {
    organizationId: string;
    conversationId: string;
    userId: string;
    userName: string;
  }): Promise<void> {
    const pending = this.timers.get(input.conversationId);
    if (pending) {
      clearTimeout(pending);
      this.timers.delete(input.conversationId);
    }
    const stopped = await interruptAiSessionForHuman(this.deps, {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      userId: input.userId,
      userName: input.userName,
    });
    this.deps.logger.info({
      event: "ai_team_member_message",
      conversationId: input.conversationId,
      userId: input.userId,
      sessionStopped: stopped,
    });
  }

  /**
   * Alguém da equipe respondeu DIRETO NO APARELHO onde está o chip, pelo
   * aplicativo do WhatsApp: a mensagem chega como de saída, mas não saiu do
   * AZVCHAT nem da IA (quem confere é `lib/own-sends.ts`). É a mesma pessoa
   * assumindo que o envio pelo composer já trata, só que por outro caminho,
   * então a regra é a mesma: a IA para na hora, o turno que esperava o
   * debounce é descartado, e ela só volta com a conversa concluída ou por
   * "Devolver para IA". Não se sabe quem digitou (o aparelho é da equipe
   * toda), então a sessão termina sem autor. Nunca lança.
   */
  async onOwnDeviceMessage(input: { organizationId: string; conversationId: string }): Promise<void> {
    const pending = this.timers.get(input.conversationId);
    if (pending) {
      clearTimeout(pending);
      this.timers.delete(input.conversationId);
    }
    const stopped = await interruptAiSessionForHuman(this.deps, {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      userId: null,
      userName: "a equipe, pelo aparelho do número",
    });
    this.deps.logger.info({
      event: "ai_own_device_message",
      conversationId: input.conversationId,
      sessionStopped: stopped,
    });
  }

  /** Fila por conversa: um turno de cada vez, sempre. */
  private enqueue(conversationId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(conversationId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(work)
      .catch((err) => {
        this.deps.logger.error({ event: "ai_turn_failed", conversationId, error: String(err) });
      })
      .finally(() => {
        if (this.chains.get(conversationId) === next) this.chains.delete(conversationId);
      });
    this.chains.set(conversationId, next);
    return next;
  }

  private async handleInbound(organizationId: string, conversationId: string): Promise<void> {
    const conversation = await this.deps.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation || conversation.archivedAt) return;

    const newest = await this.deps.prisma.message.findFirst({
      where: { conversationId, direction: "inbound", deletedAt: null },
      orderBy: { timestamp: "desc" },
      select: { createdAt: true },
    });
    if (newest) this.pace.set(conversationId, newest.createdAt);
    let session: SessionRow | null = null;
    let outcome: TurnOutcome | void = "done";
    try {
      session = await this.loadActive(conversationId);
      if (!session) {
        session = await this.tryStartSession(conversation);
        if (!session) return;
      }
      outcome = await this.runTurn(session, conversation);
    } finally {
      this.pace.delete(conversationId);
      this.stopTyping(conversation);
    }
    // Turno adiado por estar fora do horário do agente: a mensagem fica sem
    // processar DE PROPÓSITO, e quem a retoma é a varredura, na abertura do
    // expediente. Reenfileirar aqui seria um laço até lá.
    if (outcome === "deferred") return;
    // Chegou mensagem enquanto o turno rodava? O próximo turno já vê o que
    // ficou depois de `lastProcessedMessageId`.
    const pending = session ? await this.hasUnprocessedInbound(session) : false;
    if (pending) this.enqueue(conversationId, () => this.handleInbound(organizationId, conversationId));
  }

  /**
   * Liga o "digitando..." da conversa, se o agente pede e o número sabe.
   * Aparece `typingAfterSeconds` depois da mensagem do cliente e é renovado
   * a cada 8 s (o WhatsApp apaga o aviso sozinho em uns 10 s), até a
   * resposta sair ou o turno acabar. Nunca derruba o atendimento: falha do
   * aviso vira log e só.
   */
  private ensureTyping(conversation: Conversation, config: AiAgentConfig): void {
    const provider = this.deps.provider;
    if (!config.advanced.typingIndicator || !provider.sendTyping) return;
    if (this.typing.has(conversation.id)) return;
    const since = this.pace.get(conversation.id);
    if (!since) return;
    const send = (on: boolean) => {
      provider.sendTyping?.(conversation.whatsappInstanceId, conversation.externalChatId, on).catch((err: unknown) => {
        this.deps.logger.debug({ event: "ai_typing_failed", conversationId: conversation.id, err: String(err) });
      });
    };
    const keeper: TypingKeeper = { started: false, timers: [] };
    const startIn = Math.max(0, since.getTime() + config.advanced.typingAfterSeconds * 1000 - Date.now());
    keeper.timers.push(
      setTimeout(() => {
        keeper.started = true;
        send(true);
        const refresh = setInterval(() => send(true), TYPING_REFRESH_MS);
        keeper.timers.push(refresh);
        // Teto: turno travado não deixa o cliente vendo "digitando..." para sempre.
        keeper.timers.push(setTimeout(() => this.stopTyping(conversation), TYPING_MAX_MS));
      }, startIn),
    );
    keeper.stop = () => {
      for (const timer of keeper.timers) clearTimeout(timer as ReturnType<typeof setTimeout>);
      if (keeper.started) send(false);
    };
    this.typing.set(conversation.id, keeper);
  }

  private stopTyping(conversation: Pick<Conversation, "id">): void {
    const keeper = this.typing.get(conversation.id);
    if (!keeper) return;
    this.typing.delete(conversation.id);
    keeper.stop?.();
  }

  private loadActive(conversationId: string): Promise<SessionRow | null> {
    return this.deps.prisma.aiSession.findFirst({
      where: { conversationId, status: "active" },
      include: { agent: true, agentVersion: true },
    });
  }

  private async hasUnprocessedInbound(session: SessionRow): Promise<boolean> {
    const fresh = await this.deps.prisma.aiSession.findUnique({
      where: { id: session.id },
      select: { status: true, lastProcessedMessageId: true },
    });
    if (!fresh || fresh.status !== "active") return false;
    const last = fresh.lastProcessedMessageId
      ? await this.deps.prisma.message.findUnique({ where: { id: fresh.lastProcessedMessageId }, select: { timestamp: true } })
      : null;
    const count = await this.deps.prisma.message.count({
      where: {
        conversationId: session.conversationId,
        direction: "inbound",
        deletedAt: null,
        ...(last ? { timestamp: { gt: last.timestamp } } : {}),
      },
    });
    return count > 0;
  }

  // -------------------------------------------------------------------------
  // Automação → sessão
  // -------------------------------------------------------------------------

  /**
   * Alguma automação casa com esta conversa? A primeira por prioridade vence.
   * Regras que o cliente não vê mas a equipe sente:
   *   - a IA não toma conversa de gente (`onlyUnassigned`);
   *   - conversa cujo último atendimento por IA terminou em transferência,
   *     interrupção, limite ou erro NÃO volta para a IA sozinha — só depois
   *     de a conversa ser concluída (novo ciclo) ou por "Devolver para IA";
   *   - orçamento estourado com política de bloqueio: não começa, e a
   *     política de "encaminhar" aplica o destino de transferência do agente.
   */
  private async tryStartSession(conversation: Conversation): Promise<SessionRow | null> {
    const { prisma } = this.deps;
    const automations = await prisma.aiAutomation.findMany({
      where: { organizationId: conversation.organizationId, active: true, agent: { status: "active" } },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
      include: { agent: true },
    });
    if (automations.length === 0) return null;

    const inboundCount = await prisma.message.count({
      where: { conversationId: conversation.id, direction: "inbound", deletedAt: null },
    });
    // O tipo de conversa é do AGENTE, e entra na escolha (e não depois dela):
    // um grupo que a primeira automação não pode atender por causa do agente
    // dela continua livre para a próxima, cujo agente aceita grupo.
    let match: (typeof automations)[number] | undefined;
    let config: AiAgentConfig | undefined;
    for (const automation of automations) {
      if (!automationMatches(automation, conversation, { isFirstInbound: inboundCount <= 1 })) continue;
      const agentConfig = parseStoredAgentConfig(automation.agent.config);
      if (!agentAcceptsConversationType(agentConfig.advanced.conversationType, conversation.type)) continue;
      // Departamento também é do agente: automação "Qualquer departamento"
      // com agente do Comercial não entra no Fiscal, e o Fiscal segue livre
      // para a próxima automação.
      if (!(await this.agentServesConversation(automation.agent, conversation.departmentId))) continue;
      // E a lista do piloto: agente restrito às conversas escolhidas deixa as
      // outras livres para a próxima automação.
      if (!(await this.agentSelectedConversation(automation.agent, conversation.id))) continue;
      match = automation;
      config = agentConfig;
      break;
    }
    if (!match || !config) return null;

    if (!(await this.isAgentScheduledNow(config, conversation.organizationId, { agentId: match.agent.id, conversationId: conversation.id }))) {
      this.deps.logger.info({ event: "ai_session_outside_schedule", conversationId: conversation.id, automationId: match.id });
      return null;
    }

    if (!(await this.canRestart(conversation))) {
      this.deps.logger.info({ event: "ai_session_not_restarted", conversationId: conversation.id, automationId: match.id });
      return null;
    }

    const settings = await loadAiSettings(prisma, conversation.organizationId);
    const budget = await loadBudgetState(prisma, conversation.organizationId, settings);
    if (budget.blocked) {
      await this.recordUsage({
        organizationId: conversation.organizationId,
        agent: match.agent,
        conversationId: conversation.id,
        departmentId: conversation.departmentId,
        provider: "openai",
        model: match.agent.model ?? "-",
        kind: "chat",
        outcome: "blocked",
        errorCode: "budget_exceeded",
        usage: { inputTokens: 0, outputTokens: 0, costMicros: 0, requests: 0 },
        durationMs: 0,
      });
      if (budget.policy === "transfer_human") {
        await this.routeConversationForHandoff(conversation, match.agent, config, null);
      }
      return null;
    }

    const credentials = await resolveCredentials(prisma, this.deps.cipher, this.deps.logger, conversation.organizationId);
    if (!credentials) {
      this.deps.logger.warn({ event: "ai_provider_not_connected", organizationId: conversation.organizationId });
      return null;
    }

    return this.createSessionForAgent(conversation, match.agent, credentials, {
      automationId: match.id,
      automationExecutionId: null,
      originNote: `pela automação "${match.name}"`,
    });
  }

  /**
   * Entrega da conversa a um agente pelo bloco "Atendimento por IA" do
   * construtor de fluxos — chamado de `AutomationEngine.runNode`, nunca
   * daqui para lá (ver `AiRuntimeForFlow` em `services/automation/engine.ts`
   * para o porquê do acoplamento ser só nesta direção). Reaproveita a MESMA
   * checagem de orçamento/credenciais/reinício de `tryStartSession` — só
   * pula a etapa de "qual automação casa", porque aqui o agente já veio
   * escolhido no bloco.
   */
  async startSessionForFlow(input: {
    conversationId: string;
    agentId: string;
    automationExecutionId: string;
  }): Promise<{ id: string } | null> {
    const { prisma } = this.deps;
    const conversation = await prisma.conversation.findUnique({ where: { id: input.conversationId } });
    if (!conversation || conversation.archivedAt) return null;

    // Já existe sessão ativa (corrida entre o fluxo e um gatilho de
    // AiAutomation, ou o próprio índice único de "uma por conversa")? Reusa
    // em vez de tentar abrir uma segunda — o bloco não precisa saber quem
    // chegou primeiro, só que a conversa já está com uma IA.
    const existing = await this.loadActive(conversation.id);
    if (existing) return { id: existing.id };

    const agent = await prisma.aiAgent.findFirst({
      where: { id: input.agentId, organizationId: conversation.organizationId },
    });
    if (!agent || agent.status !== "active") return null;
    const config = parseStoredAgentConfig(agent.config);
    // Mesma régua da automação: agente que não atende grupo não entra no grupo
    // pelo fluxo também, e o bloco segue por "Transferido / encerrado".
    if (!agentAcceptsConversationType(config.advanced.conversationType, conversation.type)) {
      this.deps.logger.info({ event: "ai_session_conversation_type_refused", conversationId: conversation.id, agentId: agent.id });
      return null;
    }
    if (!(await this.agentServesConversation(agent, conversation.departmentId))) {
      this.deps.logger.info({ event: "ai_session_department_refused", conversationId: conversation.id, agentId: agent.id });
      return null;
    }
    if (!(await this.agentSelectedConversation(agent, conversation.id))) {
      this.deps.logger.info({ event: "ai_session_not_selected", conversationId: conversation.id, agentId: agent.id });
      return null;
    }
    if (!(await this.isAgentScheduledNow(config, conversation.organizationId, { agentId: agent.id, conversationId: conversation.id }))) {
      return null;
    }
    if (!(await this.canRestart(conversation))) return null;

    const settings = await loadAiSettings(prisma, conversation.organizationId);
    const budget = await loadBudgetState(prisma, conversation.organizationId, settings);
    if (budget.blocked) {
      await this.recordUsage({
        organizationId: conversation.organizationId,
        agent,
        conversationId: conversation.id,
        departmentId: conversation.departmentId,
        provider: "openai",
        model: agent.model ?? "-",
        kind: "chat",
        outcome: "blocked",
        errorCode: "budget_exceeded",
        usage: { inputTokens: 0, outputTokens: 0, costMicros: 0, requests: 0 },
        durationMs: 0,
      });
      // Diferente de `tryStartSession`: não chama `routeConversationForHandoff`
      // aqui. Quem decide para onde vai a conversa quando a IA não começa é
      // o PRÓPRIO FLUXO — o bloco devolve `null`, o motor de automações
      // segue pela saída "Transferido / encerrado", e é ela que já está
      // conectada a alguma coisa (senão o publicar teria travado antes).
      return null;
    }

    const credentials = await resolveCredentials(prisma, this.deps.cipher, this.deps.logger, conversation.organizationId);
    if (!credentials) return null;

    const session = await this.createSessionForAgent(conversation, agent, credentials, {
      automationId: null,
      automationExecutionId: input.automationExecutionId,
      originNote: "por um bloco de fluxo",
    });
    return session ? { id: session.id } : null;
  }

  /**
   * O que os dois caminhos de início (gatilho de `AiAutomation` e bloco de
   * fluxo) têm em comum: criar a linha, registrar histórico/auditoria/tempo
   * real, mandar a saudação. `origin.automationId` XOR
   * `origin.automationExecutionId` — nunca os dois, é o que diferencia de
   * onde a sessão nasceu (ver comentário no schema.prisma).
   */
  private async createSessionForAgent(
    conversation: Conversation,
    agent: AiAgent,
    credentials: ResolvedCredentials,
    origin: { automationId: string | null; automationExecutionId: string | null; originNote: string },
  ): Promise<SessionRow | null> {
    const { prisma } = this.deps;
    const version = await prisma.aiAgentVersion.findUnique({
      where: { agentId_version: { agentId: agent.id, version: agent.currentVersion } },
    });
    try {
      const session = await prisma.aiSession.create({
        data: {
          organizationId: conversation.organizationId,
          conversationId: conversation.id,
          agentId: agent.id,
          agentVersionId: version?.id ?? null,
          automationId: origin.automationId,
          automationExecutionId: origin.automationExecutionId,
          state: { collected: {}, summary: null, subject: null, intent: null, actions: [] },
        },
        include: { agent: true, agentVersion: true },
      });
      await prisma.conversationAssignmentHistory.create({
        data: {
          organizationId: conversation.organizationId,
          conversationId: conversation.id,
          action: "assigned",
          note: `Atendimento por IA iniciado (${agent.name}, v${session.agentVersion?.version ?? agent.currentVersion}) ${origin.originNote}.`,
        },
      });
      this.deps.audit.record({
        organizationId: conversation.organizationId,
        userId: null,
        action: "ai.session_started",
        entityType: "Conversation",
        entityId: conversation.id,
        metadata: {
          sessionId: session.id,
          agentId: agent.id,
          automationId: origin.automationId,
          automationExecutionId: origin.automationExecutionId,
        },
      });
      this.deps.logger.info({ event: "ai_session_started", sessionId: session.id, conversationId: conversation.id, agentId: agent.id });
      await emitAiSession(this.deps, conversation.organizationId, conversation.id);

      // Apresentação: sai antes da primeira resposta, sem passar pelo modelo
      // (é determinística e a equipe a escreveu palavra por palavra).
      const config = parseStoredAgentConfig(session.agentVersion?.config ?? session.agent.config);
      if (config.identity.sendGreeting && config.identity.greeting.trim()) {
        await this.sendAiText(session, conversation, config.identity.greeting.trim(), credentials, config);
      }
      return session;
    } catch (err) {
      // Perdeu a corrida do índice "uma ativa por conversa": a outra
      // mensagem (ou o outro caminho de início) do mesmo instante já abriu a
      // sessão. Usa a dela.
      if (isUniqueViolation(err)) return this.loadActive(conversation.id);
      throw err;
    }
  }

  /**
   * Pode a IA (re)começar nesta conversa? Sem sessão anterior, sim. Com
   * sessão anterior encerrada por transferência/interrupção/limite/erro, só
   * se a conversa foi CONCLUÍDA depois disso — é o sinal de que aquele ciclo
   * fechou e o cliente que voltou abre outro.
   */
  private async canRestart(conversation: Conversation): Promise<boolean> {
    const last = await this.deps.prisma.aiSession.findFirst({
      where: { conversationId: conversation.id },
      orderBy: { startedAt: "desc" },
      select: { status: true, endedAt: true },
    });
    if (!last) return true;
    if (last.status === "resolved") return true;
    if (!last.endedAt) return false;
    const resolvedAfter = await this.deps.prisma.conversationAssignmentHistory.findFirst({
      where: { conversationId: conversation.id, action: "resolved", createdAt: { gt: last.endedAt } },
      select: { id: true },
    });
    return resolvedAfter != null;
  }

  /**
   * O agente pode começar AGORA, pelo `advanced.scheduleMode` dele? Vale
   * para as duas portas de entrada (automação e bloco de fluxo) — quem
   * decide é o AGENTE, não quem o chamou. `"always"` (padrão de todo agente
   * hoje) nunca gasta a consulta ao expediente.
   */
  private async isAgentScheduledNow(
    config: AiAgentConfig,
    organizationId: string,
    target?: { agentId: string; conversationId: string },
  ): Promise<boolean> {
    if (config.advanced.scheduleMode === "always") return true;
    // Conversa marcada "a qualquer hora" na lista do agente (o grupo de teste
    // do Lincoln, 28/12/2026) passa por cima do horário.
    if (target) {
      const exempt = await this.deps.prisma.aiAgentConversation.findFirst({
        where: { agentId: target.agentId, conversationId: target.conversationId, anyHour: true },
        select: { conversationId: true },
      });
      if (exempt) return true;
    }
    const settings = await loadAttendanceSettings(this.deps.prisma, organizationId);
    const withinHours = isWithinBusinessHours(settings, new Date());
    return config.advanced.scheduleMode === "business_hours" ? withinHours : !withinHours;
  }

  // -------------------------------------------------------------------------
  // Desligar alcança quem JÁ está sendo atendido
  // -------------------------------------------------------------------------

  /**
   * DESLIGAR PRECISA VALER PARA A CONVERSA QUE JÁ ESTÁ COM A IA — era o
   * defeito, e o pior tipo dele: silencioso e do lado do cliente. O turno
   * carrega a sessão ativa ANTES de perguntar "alguma automação casa?"
   * (`handleInbound`), então desligar a automação só fechava a porta de
   * ENTRADA: a sessão aberta seguia respondendo até bater em limite, tempo,
   * orçamento ou alguém apertar "Encerrar IA" na conversa. Quem desliga
   * espera silêncio na hora, não no fim do dia — e, sem isso, a conclusão
   * natural de quem administra é que o interruptor não funciona.
   *
   * O encerramento é o MESMO `finishWithFallback` de sempre: aviso de
   * contingência ao cliente e transferência para a fila humana. Cortar no
   * meio sem avisar deixaria o cliente falando sozinho — desligar a IA é
   * decisão do escritório, e o cliente não tem nada com isso.
   *
   * Uma conversa por FILA (`enqueue`), e as filas em paralelo: cada conversa
   * continua com um turno de cada vez (nunca cruza com um turno em
   * andamento), e a rota que desligou espera o tempo de UM encerramento, não
   * o da soma deles — com `responseDelaySeconds` configurado, em série isso
   * seria um minuto por conversa segurando a resposta HTTP.
   */
  private async stopActiveSessions(
    organizationId: string,
    filter: Prisma.AiSessionWhereInput,
    reason: Extract<AiSessionEndReason, "agent_disabled" | "automation_disabled" | "flow_disabled" | "conversation_type_excluded" | "department_excluded" | "conversation_not_selected">,
  ): Promise<number> {
    const { prisma, logger } = this.deps;
    const sessions = await prisma.aiSession.findMany({
      where: { ...filter, organizationId, status: "active" },
      include: { agent: true, agentVersion: true },
    });
    if (sessions.length === 0) return 0;

    await Promise.all(
      sessions.map(async (session) => {
        const conversation = await prisma.conversation.findUnique({ where: { id: session.conversationId } });
        if (!conversation) return;
        const config = parseStoredAgentConfig(session.agentVersion?.config ?? session.agent.config);
        await this.enqueue(session.conversationId, () => this.finishWithFallback(session, conversation, config, reason, null));
      }),
    );

    // Quantas REALMENTE saíram do ar. O `enqueue` engole a falha de um
    // encerramento (e loga), então contar as que foram encontradas diria
    // "3 atendimentos encerrados" para quem talvez ainda tenha um rodando —
    // e o número que a tela mostra é justamente o que essa pessoa veio
    // conferir. A varredura pega a que sobrou no minuto seguinte.
    const stopped = await prisma.aiSession.count({
      where: { id: { in: sessions.map((session) => session.id) }, status: { not: "active" } },
    });
    logger.info({ event: "ai_sessions_stopped", organizationId, reason, found: sessions.length, stopped });
    return stopped;
  }

  /** Agente desativado: as conversas que ele atende param AGORA. */
  stopSessionsForAgent(input: { organizationId: string; agentId: string }): Promise<number> {
    return this.stopActiveSessions(input.organizationId, { agentId: input.agentId }, "agent_disabled");
  }

  /**
   * O agente passou a não atender um tipo de conversa (o caso de origem é
   * "a IA não responde grupo"): as sessões dele em conversa do tipo que
   * saiu param AGORA. Sem isto a regra valeria só para atendimento NOVO, e o
   * grupo onde a IA já estava seguiria sendo respondido — exatamente o que
   * a pessoa acabou de mandar parar. Lê o tipo da configuração ATUAL do
   * agente, e não da versão da sessão, pelo mesmo motivo do status: é
   * interruptor, não regra de conversa.
   */
  stopSessionsOutsideConversationType(input: {
    organizationId: string;
    agentId: string;
    conversationType: AiAgentConversationType;
  }): Promise<number> {
    if (input.conversationType === "any") return Promise.resolve(0);
    return this.stopActiveSessions(
      input.organizationId,
      { agentId: input.agentId, conversation: { is: { type: { not: input.conversationType } } } },
      "conversation_type_excluded",
    );
  }
  /**
   * O agente deixou de atender departamentos (desmarcados no cadastro dele,
   * ou passou de geral a restrito): as sessões dele em conversa de um
   * departamento que saiu param AGORA, pelo mesmo motivo do tipo de conversa.
   * Conversa sem departamento nunca é alcançada (`agentServesDepartment`).
   */
  async stopSessionsOutsideDepartments(input: { organizationId: string; agentId: string }): Promise<number> {
    const agent = await this.deps.prisma.aiAgent.findFirst({
      where: { id: input.agentId, organizationId: input.organizationId },
      select: { isGeneral: true, departments: { select: { departmentId: true } } },
    });
    if (!agent || agent.isGeneral) return 0;
    return this.stopActiveSessions(
      input.organizationId,
      {
        agentId: input.agentId,
        conversation: { is: { departmentId: { not: null, notIn: agent.departments.map((link) => link.departmentId) } } },
      },
      "department_excluded",
    );
  }

  /**
   * O agente atende conversa deste departamento? Lê os vínculos ATUAIS do
   * agente (e não da versão da sessão): é interruptor, como o status. Uma
   * consulta só quando precisa — agente geral e conversa sem departamento
   * passam sem ir ao banco.
   */
  private async agentServesConversation(
    agent: { id: string; isGeneral: boolean },
    departmentId: string | null,
  ): Promise<boolean> {
    if (agent.isGeneral || departmentId === null) return true;
    const links = await this.deps.prisma.aiAgentDepartment.findMany({
      where: { agentId: agent.id },
      select: { departmentId: true },
    });
    return agentServesDepartment({ isGeneral: false, departmentIds: links.map((link) => link.departmentId) }, departmentId);
  }

  /**
   * O agente atende esta conversa pela lista do piloto? Lê o estado ATUAL do
   * agente, como os departamentos: é interruptor. Agente sem a restrição
   * passa sem ir ao banco, que é o caso de quase todos.
   */
  private async agentSelectedConversation(
    agent: { id: string; onlySelectedConversations?: boolean | null },
    conversationId: string,
  ): Promise<boolean> {
    if (!agent.onlySelectedConversations) return true;
    const link = await this.deps.prisma.aiAgentConversation.findFirst({
      where: { agentId: agent.id, conversationId },
      select: { conversationId: true },
    });
    return agentServesSelectedConversation(
      { onlySelectedConversations: true, conversationIds: link ? [conversationId] : [] },
      conversationId,
    );
  }

  /**
   * A lista do piloto encolheu, ou a restrição foi ligada: as sessões do
   * agente em conversa que ficou de fora param AGORA, pelo mesmo motivo do
   * departamento — tirar o grupo da lista é mandar a IA parar de falar nele.
   */
  async stopSessionsOutsideSelection(input: { organizationId: string; agentId: string }): Promise<number> {
    const agent = await this.deps.prisma.aiAgent.findFirst({
      where: { id: input.agentId, organizationId: input.organizationId },
      select: { onlySelectedConversations: true },
    });
    if (!agent?.onlySelectedConversations) return 0;
    const links = await this.deps.prisma.aiAgentConversation.findMany({
      where: { agentId: input.agentId },
      select: { conversationId: true },
    });
    return this.stopActiveSessions(
      input.organizationId,
      { agentId: input.agentId, conversationId: { notIn: links.map((link) => link.conversationId) } },
      "conversation_not_selected",
    );
  }


  /**
   * Automação desligada (ou excluída): as sessões que ELA abriu param junto.
   * Só elas — a sessão nascida de um bloco de fluxo tem `automationId` nulo
   * e não é alcançada por este interruptor, que é o certo: quem a abriu foi
   * o fluxo, e é lá que ela se desliga.
   */
  stopSessionsForAutomation(input: { organizationId: string; automationId: string }): Promise<number> {
    return this.stopActiveSessions(input.organizationId, { automationId: input.automationId }, "automation_disabled");
  }

  /**
   * Fluxo desligado (ou excluído): a IA que um bloco dele abriu para junto.
   * Quem chama é o `AutomationEngine` — ele é que sabe quais execuções são
   * daquele fluxo, e a direção do acoplamento continua sendo só uma
   * (`AutomationEngine → AiRuntime`, ver `AiRuntimeForFlow`). Por isso a
   * entrada é a lista de EXECUÇÕES, e não o id do fluxo: este motor não
   * conhece a tabela de fluxos, e não deve passar a conhecer.
   */
  stopSessionsForFlowExecutions(input: { organizationId: string; executionIds: string[] }): Promise<number> {
    if (input.executionIds.length === 0) return Promise.resolve(0);
    return this.stopActiveSessions(
      input.organizationId,
      { automationExecutionId: { in: input.executionIds } },
      "flow_disabled",
    );
  }

  // -------------------------------------------------------------------------
  // O turno
  // -------------------------------------------------------------------------

  private async runTurn(session: SessionRow, conversation: Conversation): Promise<TurnOutcome | void> {
    const { prisma, logger } = this.deps;
    const organizationId = conversation.organizationId;
    const config = parseStoredAgentConfig(session.agentVersion?.config ?? session.agent.config);

    // Agente desligado no meio do atendimento: encerra com aviso, sem deixar
    // o cliente falando com ninguém.
    if (session.agent.status !== "active") {
      await this.finishWithFallback(session, conversation, config, "agent_disabled", null);
      return;
    }
    // Agente que deixou de atender este tipo de conversa: a configuração
    // ATUAL decide (e não a versão da sessão), como o status logo acima.
    if (!agentAcceptsConversationType(parseStoredAgentConfig(session.agent.config).advanced.conversationType, conversation.type)) {
      await this.finishWithFallback(session, conversation, config, "conversation_type_excluded", null);
      return;
    }
    // A conversa mudou para um departamento que o agente não atende (fluxo
    // que encaminhou, por exemplo), ou o agente deixou de atendê-lo.
    if (!(await this.agentServesConversation(session.agent, conversation.departmentId))) {
      await this.finishWithFallback(session, conversation, config, "department_excluded", null);
      return;
    }
    if (!(await this.agentSelectedConversation(session.agent, conversation.id))) {
      await this.finishWithFallback(session, conversation, config, "conversation_not_selected", null);
      return;
    }
    // FORA DO HORÁRIO DO AGENTE, A SESSÃO ABERTA TAMBÉM ESPERA. Antes, o
    // horário só barrava o INÍCIO do atendimento: no grupo do cliente a sessão
    // fica aberta dias, e o agente "só no expediente" respondia às 22h. A
    // configuração ATUAL decide (é interruptor, como o status). A mensagem
    // fica sem processar, sem resposta ao cliente, e a varredura a retoma na
    // abertura do próximo expediente.
    if (
      !(await this.isAgentScheduledNow(parseStoredAgentConfig(session.agent.config), organizationId, {
        agentId: session.agentId,
        conversationId: conversation.id,
      }))
    ) {
      logger.info({ event: "ai_turn_deferred_outside_schedule", sessionId: session.id, conversationId: conversation.id });
      return "deferred";
    }
    // O "digitando..." começa já: ler o anexo e o modelo pensar também são
    // tempo em que o cliente está esperando a resposta.
    this.ensureTyping(conversation, config);

    const settings = await loadAiSettings(prisma, organizationId);
    const budget = await loadBudgetState(prisma, organizationId, settings);
    if (budget.blocked) {
      await this.finishWithFallback(session, conversation, config, "budget_exceeded", null);
      return;
    }

    if (session.aiMessageCount >= config.limits.maxAiMessages) {
      await this.finishWithFallback(session, conversation, config, "message_limit", null);
      return;
    }
    if (config.limits.maxDurationMinutes != null) {
      const elapsedMinutes = (Date.now() - session.startedAt.getTime()) / 60_000;
      if (elapsedMinutes > config.limits.maxDurationMinutes) {
        await this.finishWithFallback(session, conversation, config, "duration_limit", null);
        return;
      }
    }

    const credentials = await resolveCredentials(prisma, this.deps.cipher, logger, organizationId);
    if (!credentials) {
      await this.finishWithFallback(session, conversation, config, "provider_error", null);
      return;
    }
    const model = currentAiModel(config.advanced.model ?? session.agent.model ?? credentials.defaultModel);

    // Mensagens recebidas ainda não respondidas (idempotência entre turnos).
    const lastProcessed = session.lastProcessedMessageId
      ? await prisma.message.findUnique({ where: { id: session.lastProcessedMessageId }, select: { timestamp: true } })
      : null;
    const newInbound = await prisma.message.findMany({
      where: {
        conversationId: conversation.id,
        direction: "inbound",
        deletedAt: null,
        ...(lastProcessed ? { timestamp: { gt: lastProcessed.timestamp } } : {}),
      },
      orderBy: { timestamp: "asc" },
      select: {
        id: true,
        content: true,
        type: true,
        timestamp: true,
        mediaUrl: true,
        mimeType: true,
        filename: true,
        metadata: true,
        senderExternalId: true,
        senderName: true,
        externalMessageId: true,
      },
    });
    if (newInbound.length === 0) return;
    const newestInbound = newInbound[newInbound.length - 1] as (typeof newInbound)[number];

    // ANEXO VIRA TEXTO ANTES DO TURNO. Sem isto o modelo receberia "[áudio]",
    // "[imagem]" ou "[documento]" e responderia sem saber o que o cliente
    // mandou — o caso mais comum do WhatsApp (quem tem pressa grava, fotografa
    // o comprovante ou manda o PDF) era o que a IA não atendia. A leitura fica
    // gravada no `metadata` da mensagem, então cada anexo é lido UMA vez e o
    // histórico dos turnos seguintes já a encontra.
    const attachments = {
      audio: {
        enabled: settings.transcribeAudio && config.canDo.capabilities.listen_audio,
        model: resolveTranscriptionModel(settings.transcriptionModel),
      },
      // A imagem é lida pelo MESMO modelo do turno: ele já enxerga, e um modelo
      // à parte seria mais uma configuração para o escritório manter.
      image: { enabled: settings.describeImages && config.canDo.capabilities.read_images, model },
      // Documento não tem interruptor de escritório: é lido aqui dentro, sem
      // chamada paga — só a capacidade do agente decide.
      document: { enabled: config.canDo.capabilities.read_documents },
    };
    const heardInbound = await ensureAttachmentInsights(
      { prisma, io: this.deps.io, logger, media: this.deps.media },
      {
        organizationId,
        conversation,
        credentials,
        timeoutMs: settings.timeoutMs,
        sessionId: session.id,
        agent: session.agent,
        pricingOverrides: settings.pricingOverrides,
        ...attachments,
      },
      newInbound,
    );
    const queryText = heardInbound.map((message) => messageText(message)).join("\n");

    const env = await this.buildEnvironment(session, conversation, config, settings);
    if (newestInbound.externalMessageId) {
      env.reactTarget = {
        messageId: newestInbound.id,
        externalMessageId: newestInbound.externalMessageId,
        senderExternalId: newestInbound.senderExternalId,
        whatsappInstanceId: conversation.whatsappInstanceId,
        externalChatId: conversation.externalChatId,
        assignedUserId: conversation.assignedUserId,
      };
    }
    // Histórico recente SEM as mensagens novas, que entram por último: o
    // modelo precisa terminar lendo o que o cliente acabou de dizer — a
    // apresentação enviada entre a mensagem e o turno não pode ficar como
    // "última fala".
    // Em GRUPO, cada mensagem do cliente vai marcada com o nome de quem a
    // escreveu. Sem isso o modelo via um monólogo de "cliente" sem rosto e
    // chamava todo mundo pelo nome do grupo ("Grupo, bom dia!").
    const speakers = conversation.type === "group" ? await this.loadGroupSpeakers(conversation) : null;
    const speakerOf = (message: { senderExternalId: string | null; senderName: string | null }): string | null =>
      speakers ? speakerName(speakers, message) : null;
    const history = await this.loadHistory(
      conversation.id,
      config.advanced.contextMessageLimit || settings.contextMessageLimit,
      new Set(newInbound.map((message) => message.id)),
      speakerOf,
    );
    const newTurns: AiChatMessage[] = heardInbound.map((message, index) => {
      // `ensureAttachmentInsights` devolve a mesma lista, na mesma ordem: o
      // remetente sai da mensagem original.
      const original = newInbound[index] ?? newestInbound;
      // Recebida, mas escrita por alguém da equipe pelo celular: é fala de
      // atendente, e o modelo não pode lê-la como pergunta do cliente.
      const teamMember = readTeamMemberMark(original.metadata);
      if (teamMember) {
        return { role: "assistant", content: `[Mensagem de um atendente humano (${teamMember.name})] ${messageText(message)}` };
      }
      return {
        role: "user",
        content: withSpeaker(messageText(message), speakers ? speakerOf(original) : null, !!speakers),
      };
    });
    const lastSpeaker = speakers ? speakerOf(newestInbound) : null;
    const knowledge = retrieveKnowledge(
      [...env.knowledgeSources, ...(config.knowledge.includeQuickReplies ? env.quickReplies : [])],
      queryText,
    );
    const canLookupCompany =
      env.azevedoOsEnabled && conversation.externalSource === "azevedo-os" && !!conversation.externalReference;
    const promptContext = await this.promptContext(
      session,
      conversation,
      config,
      env,
      knowledge,
      {
        audio: attachments.audio.enabled,
        image: attachments.image.enabled,
        document: attachments.document.enabled,
      },
      { lastSpeaker, preloadCompany: canLookupCompany && agentAllowsTool(config, "lookup_company") },
    );
    const system = buildSystemPrompt(config, promptContext);
    const tools = buildToolDefinitions(config, {
      hasKnowledge: env.knowledgeSources.length > 0 || (config.knowledge.includeQuickReplies && env.quickReplies.length > 0),
      canLookupCompany,
      tagNames: env.tags.map((tag) => tag.name),
      collectFieldKeys: config.dataCollection.fields.map((field) => field.key),
      canReact: !!env.reactTarget,
      canForward: !!env.supervision,
    });
    const messages: AiChatMessage[] = [{ role: "system", content: system }, ...history, ...newTurns];

    const startedAt = Date.now();
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, costMicros: 0, requests: 0 };
    const requested: string[] = [];
    const executed: string[] = [];
    const blocked: string[] = [];
    let terminal: TerminalAction | null = null;
    let reply: string | null = null;
    let outcome: AiUsageOutcome = "ok";
    let errorCode: string | null = null;

    try {
      const loop = await this.chatLoop({
        credentials,
        model,
        temperature: config.advanced.temperature,
        timeoutMs: settings.timeoutMs,
        messages,
        tools,
        env,
        mode: "live",
        usage,
        pricing: settings.pricingOverrides,
        onToolOutcome: (result) => {
          requested.push(result.name);
          if (result.executed) executed.push(result.name);
          else blocked.push(result.name);
        },
      });
      reply = loop.reply;
      terminal = loop.terminal;
    } catch (err) {
      const providerError = err instanceof AiProviderError ? err : null;
      outcome = providerError?.code === "timeout" ? "timeout" : "error";
      errorCode = providerError?.code ?? "unexpected";
      logger.warn({ event: "ai_turn_provider_error", sessionId: session.id, code: errorCode });
    }

    await this.recordUsage({
      organizationId,
      agent: session.agent,
      sessionId: session.id,
      conversationId: conversation.id,
      departmentId: conversation.departmentId,
      provider: credentials.kind,
      model,
      kind: "chat",
      outcome,
      errorCode,
      usage,
      durationMs: Date.now() - startedAt,
      toolsRequested: requested,
      toolsExecuted: executed,
      toolsBlocked: blocked,
      handoffReason: terminal?.kind === "transfer" ? terminal.reason : null,
    });

    // Assumido por humano enquanto o modelo pensava? Nada do que foi gerado
    // sai — nem a resposta, nem a transferência.
    const fresh = await prisma.aiSession.findUnique({ where: { id: session.id } });
    if (!fresh || fresh.status !== "active") {
      logger.info({ event: "ai_turn_discarded", sessionId: session.id, reason: "session_not_active" });
      return;
    }

    if (outcome !== "ok") {
      const attempts = fresh.failedAttempts + 1;
      const permanent = errorCode === "invalid_api_key" || errorCode === "model_unavailable" || errorCode === "insufficient_quota";
      await prisma.aiSession.update({
        where: { id: session.id },
        data: { failedAttempts: attempts, inputTokens: { increment: usage.inputTokens }, outputTokens: { increment: usage.outputTokens } },
      });
      if (permanent || attempts >= config.limits.maxFailedAttempts) {
        await this.finishWithFallback({ ...session, ...fresh, agent: session.agent, agentVersion: session.agentVersion }, conversation, config, "provider_error", null);
      } else {
        // Falha transitória: fica pendente e a varredura tenta de novo,
        // sem marcar a mensagem como processada (senão ela nunca teria
        // resposta) e sem responder duas vezes (a trava é a fila).
        logger.info({ event: "ai_turn_retry_later", sessionId: session.id, attempts });
      }
      return;
    }

    // Estado + contadores. `lastProcessedMessageId` avança AQUI, depois do
    // provedor responder: falha antes disto reprocessa as mesmas mensagens.
    const state = env.state;
    await prisma.aiSession.update({
      where: { id: session.id },
      data: {
        state: state as unknown as Prisma.InputJsonValue,
        lastProcessedMessageId: newestInbound.id,
        customerMessageCount: { increment: newInbound.length },
        inputTokens: { increment: usage.inputTokens },
        outputTokens: { increment: usage.outputTokens },
        costMicros: { increment: usage.costMicros ?? 0 },
        failedAttempts: 0,
        lastActivityAt: new Date(),
      },
    });

    // Reagiu (👍/✅) no lugar de responder: o texto que viesse junto é o que
    // o cliente não deve receber. Transferência ainda manda o aviso dela.
    if (env.reacted && reply?.trim()) {
      logger.info({ event: "ai_reply_skipped_after_reaction", sessionId: session.id });
      reply = null;
    }

    // Os PDFs do Drive saem DEPOIS da frase que os apresenta, em todo caminho.
    const sendFiles = () => this.sendPendingFiles(session, conversation, env, credentials, model);

    if (terminal?.kind === "transfer") {
      const message = reply?.trim() || config.handoff.transferMessage.trim();
      if (message) await this.sendAiText(session, conversation, message, credentials, config, model);
      await sendFiles();
      await this.transferToHuman(session, conversation, config, terminal, state);
      return;
    }
    if (terminal?.kind === "finish") {
      if (reply?.trim()) await this.sendAiText(session, conversation, reply.trim(), credentials, config, model);
      await sendFiles();
      await this.resolveByAi(session, conversation, terminal.summary, state);
      return;
    }
    if (terminal?.kind === "followup") {
      if (reply?.trim()) await this.sendAiText(session, conversation, reply.trim(), credentials, config, model);
      await sendFiles();
      const followup = terminal.ruleName ? `follow-up automático "${terminal.ruleName}" iniciado` : "conversa aguardando o cliente (sem regra de follow-up aplicável)";
      await endAiSession(this.deps, {
        sessionId: session.id,
        organizationId,
        conversationId: conversation.id,
        reason: "resolved_by_ai",
        summary: `${followup.charAt(0).toUpperCase()}${followup.slice(1)}. ${state.summary ?? ""}`.trim(),
        historyNote: `Atendimento por IA (${session.agent.name}) encerrado: ${followup}.`,
      });
      return;
    }

    if (reply?.trim()) {
      await this.sendAiText(session, conversation, reply.trim(), credentials, config, model);
    } else if (!env.pendingFiles?.length) {
      logger.info({ event: "ai_turn_empty_reply", sessionId: session.id });
    }
    await sendFiles();
    await emitAiSession(this.deps, organizationId, conversation.id);

    const after = await prisma.aiSession.findUnique({ where: { id: session.id }, select: { aiMessageCount: true, status: true } });
    if (after?.status === "active" && after.aiMessageCount >= config.limits.maxAiMessages) {
      await this.finishWithFallback(session, conversation, config, "message_limit", null);
    }
  }

  /**
   * Chamada ao provedor com as voltas de ferramenta. Compartilhado entre o
   * atendimento real e o testador — o que muda é `mode`.
   */
  private async chatLoop(input: {
    credentials: ResolvedCredentials;
    model: string;
    temperature: number | null;
    timeoutMs: number;
    messages: AiChatMessage[];
    tools: ReturnType<typeof buildToolDefinitions>;
    env: ActionEnvironment;
    mode: "live" | "dryRun";
    usage: TurnUsage;
    pricing: AiSettingsView["pricingOverrides"];
    onToolOutcome: (outcome: ActionOutcome) => void;
  }): Promise<{ reply: string | null; terminal: TerminalAction | null }> {
    const messages = [...input.messages];
    let terminal: TerminalAction | null = null;
    let reply: string | null = null;

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      const result = await input.credentials.provider.chat({
        apiKey: input.credentials.apiKey,
        model: input.model,
        messages,
        // Última volta sem ferramentas: obriga a resposta em texto.
        tools: round === MAX_TOOL_ROUNDS ? [] : input.tools,
        temperature: input.temperature,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        timeoutMs: input.timeoutMs,
      });
      input.usage.requests += 1;
      input.usage.inputTokens += result.usage.inputTokens;
      input.usage.outputTokens += result.usage.outputTokens;
      const cost = estimateCostMicros(input.model, result.usage.inputTokens, result.usage.outputTokens, input.pricing);
      input.usage.costMicros = cost == null ? null : (input.usage.costMicros ?? 0) + cost;

      if (result.content?.trim()) reply = result.content.trim();
      if (result.toolCalls.length === 0) break;

      messages.push({ role: "assistant", content: result.content, toolCalls: result.toolCalls });
      for (const call of result.toolCalls) {
        const outcome = await this.runTool(input.env, call, input.mode);
        input.onToolOutcome(outcome);
        messages.push({ role: "tool", toolCallId: call.id, content: outcome.result });
        if (outcome.terminal && !terminal) terminal = outcome.terminal;
      }
      // Ferramenta terminal encerra o laço: o modelo já não responde mais.
      if (terminal) break;
    }
    return { reply, terminal };
  }

  private async runTool(env: ActionEnvironment, call: AiToolCall, mode: "live" | "dryRun"): Promise<ActionOutcome> {
    try {
      return await executeTool(this.deps, env, call, mode);
    } catch (err) {
      this.deps.logger.warn({ event: "ai_tool_failed", tool: call.name, error: String(err) });
      return { name: call.name, result: "Ação falhou por erro interno.", executed: false, blockedReason: "erro interno", terminal: null };
    }
  }

  // -------------------------------------------------------------------------
  // Contexto
  // -------------------------------------------------------------------------

  private async buildEnvironment(
    session: SessionRow,
    conversation: Conversation,
    config: AiAgentConfig,
    _settings: AiSettingsView,
  ): Promise<ActionEnvironment> {
    const { prisma } = this.deps;
    const [tags, sources, quickReplies] = await Promise.all([
      loadApplicableTags(prisma, conversation.organizationId, conversation.departmentId),
      prisma.aiKnowledgeSource.findMany({
        where: { active: true, agents: { some: { agentId: session.agentId } } },
        select: { id: true, title: true, kind: true, content: true },
      }),
      config.knowledge.includeQuickReplies
        ? prisma.quickReply.findMany({
            where: {
              organizationId: conversation.organizationId,
              OR: [
                { isGeneral: true },
                ...(conversation.departmentId
                  ? [{ departments: { some: { departmentId: conversation.departmentId } } }]
                  : [{ isGeneral: false }]),
              ],
            },
            select: { id: true, shortcut: true, title: true, content: true },
          })
        : Promise.resolve([]),
    ]);
    return {
      agent: { id: session.agentId, name: session.agent.name },
      config,
      conversation: {
        id: conversation.id,
        organizationId: conversation.organizationId,
        type: conversation.type,
        title: conversation.title,
        customTitle: conversation.customTitle,
        departmentId: conversation.departmentId,
        externalReference: conversation.externalReference,
        externalSource: conversation.externalSource,
      },
      state: readSessionState(session.state),
      tags,
      knowledgeSources: sources,
      quickReplies: quickReplies.map(
        (reply): KnowledgeSourceInput => ({
          id: reply.id,
          title: reply.title || `/${reply.shortcut}`,
          kind: "text",
          content: reply.content,
        }),
      ),
      azevedoOsEnabled: this.deps.azevedoOs.enabled,
      supervision: await this.supervisionContext(conversation, config),
    };
  }

  /**
   * O que o aviso à supervisão precisa saber da conversa do cliente. Nulo sem
   * grupo configurado no agente: aí `forward_request` nem é oferecida.
   */
  private async supervisionContext(conversation: Conversation, config: AiAgentConfig): Promise<ActionEnvironment["supervision"]> {
    const targetConversationId = config.handoff.notifyConversationId;
    if (!targetConversationId) return null;
    const { prisma } = this.deps;
    const [instance, personName] = await Promise.all([
      prisma.whatsAppInstance.findUnique({ where: { id: conversation.whatsappInstanceId }, select: { name: true } }),
      resolveConversationPersonName(prisma, conversation.organizationId, conversation),
    ]);
    return {
      targetConversationId,
      conversationTitle: conversation.customTitle ?? personName ?? conversation.title,
      instanceName: instance?.name ?? null,
      link: conversationLink(this.deps.webOrigin, conversation.id),
    };
  }

  /**
   * Nome de cada pessoa do grupo, pelo identificador dela no WhatsApp. Uma
   * consulta para o grupo inteiro (grupo de cliente tem poucas dezenas de
   * pessoas), mais os perfis da equipe em lote.
   *
   * A cadeia é a mesma da tela, do mais forte para o mais fraco: nome que a
   * equipe deu à PESSOA (`PersonProfile`), o legado por grupo, o nome que
   * vem do WhatsApp. O pushName da própria mensagem fica para `speakerName`.
   */
  private async loadGroupSpeakers(conversation: Conversation): Promise<Map<string, string>> {
    const { prisma } = this.deps;
    const participants = await prisma.groupParticipant.findMany({
      where: { group: { conversationId: conversation.id } },
      select: { externalContactId: true, customName: true, name: true },
    });
    const profiles = await resolvePersonProfiles(
      prisma,
      conversation.organizationId,
      participants.map((participant) => participant.externalContactId),
    );
    const names = new Map<string, string>();
    for (const participant of participants) {
      const profile = profiles.get(participant.externalContactId);
      const name = (profile ? profile.customName : participant.customName) ?? participant.name;
      if (name?.trim()) names.set(participant.externalContactId, name.trim());
    }
    return names;
  }

  /**
   * O cadastro da empresa vinculada, já em linhas, para entrar no prompt.
   * Antes ele só vinha se o modelo chamasse a ferramenta, e no teste ele não
   * chamou: recusou o CNPJ sem nem olhar. Falha aqui não derruba o turno — a
   * IA segue sem os dados e a ferramenta continua disponível.
   */
  private async loadCompanyFacts(conversation: Conversation): Promise<Array<[string, string]> | null> {
    if (conversation.externalSource !== "azevedo-os" || !conversation.externalReference) return null;
    try {
      const company = await this.deps.azevedoOs.getCompany(conversation.externalReference);
      const lines = companyFactLines(company);
      return lines.length ? lines : null;
    } catch (err) {
      this.deps.logger.warn({ event: "ai_company_preload_failed", conversationId: conversation.id, error: String(err) });
      return null;
    }
  }

  /** Histórico recente como mensagens do chat: cliente = user, equipe/IA = assistant. */
  private async loadHistory(
    conversationId: string,
    limit: number,
    exclude: Set<string>,
    speakerOf: (message: { senderExternalId: string | null; senderName: string | null }) => string | null = () => null,
  ): Promise<AiChatMessage[]> {
    const rows = await this.deps.prisma.message.findMany({
      where: { conversationId, deletedAt: null, type: { not: "call" } },
      orderBy: { timestamp: "desc" },
      take: limit + exclude.size,
      select: {
        id: true,
        direction: true,
        content: true,
        type: true,
        senderName: true,
        senderExternalId: true,
        metadata: true,
      },
    });
    return rows.filter((row) => !exclude.has(row.id)).slice(0, limit).reverse().map((row) => {
      const text = messageText(row);
      // Mensagem RECEBIDA que veio do celular de alguém da equipe: no
      // WhatsApp ela é igual à do cliente, mas quem falou foi um atendente.
      const teamMember = row.direction === "inbound" ? readTeamMemberMark(row.metadata) : null;
      if (teamMember) {
        return {
          role: "assistant" as const,
          content: `[Mensagem de um atendente humano (${teamMember.name})] ${text}`,
        };
      }
      if (row.direction === "inbound") {
        const speaker = speakerOf(row);
        return { role: "user" as const, content: speaker ? `[${speaker}] ${text}` : text };
      }
      // Mensagem da equipe (não da IA) vai marcada: o modelo precisa saber
      // que aquilo foi um atendente humano falando, não ele mesmo.
      const isAi = (row.metadata as { origem?: string } | null)?.origem === AI_MESSAGE_ORIGIN;
      return {
        role: "assistant" as const,
        content: isAi ? text : `[Mensagem de um atendente humano${row.senderName ? ` (${row.senderName})` : ""}] ${text}`,
      };
    });
  }

  private async promptContext(
    session: SessionRow,
    conversation: Conversation,
    config: AiAgentConfig,
    env: ActionEnvironment,
    knowledge: KnowledgeHit[],
    attachmentReading: PromptContext["attachmentReading"],
    extra: { lastSpeaker: string | null; preloadCompany: boolean } = { lastSpeaker: null, preloadCompany: false },
  ): Promise<PromptContext> {
    const { prisma } = this.deps;
    const [organization, department, settings, personName] = await Promise.all([
      prisma.organization.findUnique({ where: { id: conversation.organizationId }, select: { name: true } }),
      conversation.departmentId
        ? prisma.department.findUnique({ where: { id: conversation.departmentId }, select: { name: true } })
        : Promise.resolve(null),
      loadAttendanceSettings(prisma, conversation.organizationId),
      resolveConversationPersonName(prisma, conversation.organizationId, conversation),
    ]);
    const title = conversation.customTitle || personName || conversation.title;
    // Em grupo o título é o NOME DO GRUPO, e nunca nome de pessoa: quem é o
    // cliente ali é quem escreveu por último.
    const customerName =
      conversation.type === "group"
        ? extra.lastSpeaker
        : (env.state.collected.nome ?? (looksLikeName(title) ? title : null));
    const company = extra.preloadCompany ? await this.loadCompanyFacts(conversation) : null;
    return {
      agentName: session.agent.name,
      organizationName: organization?.name ?? "o escritório",
      customerName,
      conversationType: conversation.type,
      departmentName: department?.name ?? null,
      tagNames: (await prisma.conversationTag.findMany({ where: { conversationId: conversation.id }, include: { tag: { select: { name: true } } } })).map((link) => link.tag.name),
      collected: env.state.collected,
      summary: env.state.summary,
      company,
      knowledge,
      today: formatNow(settings.timezone),
      timezone: settings.timezone,
      remainingAiMessages: Math.max(0, config.limits.maxAiMessages - session.aiMessageCount),
      attachmentReading,
    };
  }

  // -------------------------------------------------------------------------
  // Envio pelo WhatsApp
  // -------------------------------------------------------------------------

  /**
   * O MESMO caminho do envio manual (`POST /conversations/:id/messages`):
   * provider.sendText, `Message` outbound com a origem marcada, prévia da
   * conversa, `message:new` + `conversation:updated` na audiência.
   */
  private async sendAiText(
    session: SessionRow,
    conversation: Conversation,
    text: string,
    credentials: ResolvedCredentials,
    config: AiAgentConfig,
    model?: string,
  ): Promise<void> {
    const { prisma, provider, io } = this.deps;
    const counted = await prisma.aiSession.findUnique({ where: { id: session.id }, select: { aiMessageCount: true } });
    const seconds =
      (counted?.aiMessageCount ?? session.aiMessageCount) === 0
        ? (config.advanced.firstResponseDelaySeconds ?? config.advanced.responseDelaySeconds)
        : config.advanced.responseDelaySeconds;
    // Com a mensagem do cliente à mão, o tempo conta a partir da CHEGADA
    // dela: o que o modelo já demorou sai do total, e "10 s" é 10 s para o
    // cliente. Sem ela (aviso pela varredura), é espera antes de enviar.
    const since = this.pace.get(conversation.id);
    const waitMs = since ? Math.max(0, since.getTime() + seconds * 1000 - Date.now()) : seconds * 1000;
    if (waitMs > 1000) this.ensureTyping(conversation, config);
    if (waitMs > 0) {
      await delay(waitMs);
      // Humano pode ter assumido enquanto a IA "esperava para digitar" —
      // mesma trava do fim do turno (`ai_turn_discarded`), agora depois da
      // espera também: gerar a mensagem não é o único jeito de chegar tarde
      // demais.
      const fresh = await prisma.aiSession.findUnique({ where: { id: session.id }, select: { status: true } });
      if (!fresh || fresh.status !== "active") {
        this.deps.logger.info({ event: "ai_response_discarded_after_delay", sessionId: session.id });
        return;
      }
    }
    // A mensagem sai e o WhatsApp apaga o "digitando..." sozinho; desligar o
    // renovador antes impede que ele religue o aviso depois do envio.
    this.stopTyping(conversation);
    const result = await provider.sendText(conversation.whatsappInstanceId, conversation.externalChatId, text);
    const metadata: AiMessageOriginMetadata = {
      origem: AI_MESSAGE_ORIGIN,
      aiAgentId: session.agentId,
      aiAgentName: session.agent.name,
      aiSessionId: session.id,
      aiProvider: credentials.kind,
      aiModel: model ?? credentials.defaultModel,
    };
    const message = await prisma.message.create({
      data: {
        organizationId: conversation.organizationId,
        conversationId: conversation.id,
        externalMessageId: result.externalMessageId,
        direction: "outbound",
        type: "text",
        content: text,
        senderName: session.agent.name,
        timestamp: result.timestamp,
        status: "sent",
        metadata: metadata as unknown as Prisma.InputJsonValue,
      },
    });
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: result.timestamp, lastMessagePreview: buildPreview({ type: "text", content: text }) },
    });
    await prisma.aiSession.update({
      where: { id: session.id },
      data: { aiMessageCount: { increment: 1 }, lastActivityAt: new Date() },
    });
    const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: conversationInclude });
    if (full) {
      const personName = await resolveConversationPersonName(prisma, conversation.organizationId, full);
      const room = conversationAudience(conversation.organizationId, full);
      io.to(room).emit(RealtimeEvents.MessageNew, {
        conversation: serializeConversation(full, personName),
        message: serializeMessage(message),
      });
      io.to(room).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
    }
    this.deps.audit.record({
      organizationId: conversation.organizationId,
      userId: null,
      action: "message.sent.ai",
      entityType: "Conversation",
      entityId: conversation.id,
      metadata: { sessionId: session.id, agentId: session.agentId, messageId: message.id },
    });
    // Mensagem da IA conta como mensagem da equipe para o Follow-up
    // Automático: reinicia a contagem da etapa em andamento, como faria a
    // do composer. Aviso, não requisito — nunca derruba o envio.
    await this.followUp(() => handleOutboundMessage(this.deps, conversation.id), conversation.id);
  }

  /**
   * Manda os PDFs do Drive que o modelo pediu neste turno. Mesmo caminho da
   * mensagem de texto da IA (sessão relida, mensagem gravada, eventos, follow-up),
   * só que como documento. Falha num arquivo vira log e nota de contexto para
   * a equipe, sem derrubar o turno: o texto já saiu.
   */
  private async sendPendingFiles(
    session: SessionRow,
    conversation: Conversation,
    env: ActionEnvironment,
    credentials: ResolvedCredentials,
    model?: string,
  ): Promise<void> {
    const files = env.pendingFiles ?? [];
    env.pendingFiles = [];
    if (files.length === 0) return;
    const { prisma, provider, io, media } = this.deps;
    for (const file of files) {
      const fresh = await prisma.aiSession.findUnique({ where: { id: session.id }, select: { status: true } });
      if (!fresh || fresh.status !== "active") {
        this.deps.logger.info({ event: "ai_file_discarded", sessionId: session.id });
        return;
      }
      try {
        this.stopTyping(conversation);
        const result = await provider.sendMedia(conversation.whatsappInstanceId, conversation.externalChatId, {
          data: file.data,
          mimeType: file.mimeType,
          filename: file.filename,
          type: "document",
        });
        const mediaUrl = await media.save(file.data, { instanceId: conversation.whatsappInstanceId, extension: "pdf" });
        const metadata: AiMessageOriginMetadata = {
          origem: AI_MESSAGE_ORIGIN,
          aiAgentId: session.agentId,
          aiAgentName: session.agent.name,
          aiSessionId: session.id,
          aiProvider: credentials.kind,
          aiModel: model ?? credentials.defaultModel,
        };
        const message = await prisma.message.create({
          data: {
            organizationId: conversation.organizationId,
            conversationId: conversation.id,
            externalMessageId: result.externalMessageId,
            direction: "outbound",
            type: "document",
            content: null,
            mediaUrl,
            mimeType: file.mimeType,
            filename: file.filename,
            senderName: session.agent.name,
            timestamp: result.timestamp,
            status: "sent",
            metadata: metadata as unknown as Prisma.InputJsonValue,
          },
        });
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: { lastMessageAt: result.timestamp, lastMessagePreview: buildPreview({ type: "document", content: null }) },
        });
        const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: conversationInclude });
        if (full) {
          const personName = await resolveConversationPersonName(prisma, conversation.organizationId, full);
          const room = conversationAudience(conversation.organizationId, full);
          io.to(room).emit(RealtimeEvents.MessageNew, {
            conversation: serializeConversation(full, personName),
            message: serializeMessage(message),
          });
          io.to(room).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
        }
        this.deps.audit.record({
          organizationId: conversation.organizationId,
          userId: null,
          action: "message.media_sent.ai",
          entityType: "Conversation",
          entityId: conversation.id,
          metadata: { sessionId: session.id, agentId: session.agentId, messageId: message.id, source: "company_drive" },
        });
      } catch (err) {
        this.deps.logger.warn({ event: "ai_file_send_failed", sessionId: session.id, conversationId: conversation.id, error: String(err) });
      }
    }
    await this.followUp(() => handleOutboundMessage(this.deps, conversation.id), conversation.id);
  }

  /** Chama o motor de follow-up sem deixar uma falha dele encostar no turno. */
  private async followUp(work: () => Promise<void>, conversationId: string): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.deps.logger.warn({ event: "ai_follow_up_hook_failed", conversationId, error: String(err) });
    }
  }

  // -------------------------------------------------------------------------
  // Saídas
  // -------------------------------------------------------------------------

  /** Encerra por erro/limite/orçamento: avisa o cliente e entrega ao humano. */
  private async finishWithFallback(
    session: SessionRow,
    conversation: Conversation,
    config: AiAgentConfig,
    reason: AiSessionEndReason,
    credentials: ResolvedCredentials | null,
  ): Promise<void> {
    const state = readSessionState(session.state);
    const creds = credentials ?? (await resolveCredentials(this.deps.prisma, this.deps.cipher, this.deps.logger, conversation.organizationId));
    // Desligamento feito pela equipe é arrumação interna, e o cliente não
    // pode perceber (ver SILENT_END_REASONS). A conversa vai para a fila
    // humana do mesmo jeito, com o resumo em nota interna, só sem o aviso.
    const fallback = isSilentEndReason(reason) ? "" : config.handoff.fallbackMessage.trim();
    if (fallback && creds) {
      try {
        await this.sendAiText(session, conversation, fallback, creds, config);
      } catch (err) {
        this.deps.logger.warn({ event: "ai_fallback_send_failed", sessionId: session.id, error: String(err) });
      }
    }
    await this.transferToHuman(
      session,
      conversation,
      config,
      { kind: "transfer", reason: reasonLabel(reason), subject: state.subject ?? "", need: "", summary: state.summary ?? "" },
      state,
      reason,
    );
  }

  /**
   * Transferência: resumo como nota interna, conversa roteada ao destino do
   * agente (departamento e responsável), histórico e sessão encerrada. A
   * ordem importa: a nota entra ANTES da conversa mudar de sala, para quem
   * receber já achá-la no painel.
   */
  private async transferToHuman(
    session: SessionRow,
    conversation: Conversation,
    config: AiAgentConfig,
    terminal: Extract<TerminalAction, { kind: "transfer" }>,
    state: AiSessionState,
    reason: AiSessionEndReason = "ai_transfer",
  ): Promise<void> {
    const { prisma } = this.deps;
    const personName = await resolveConversationPersonName(prisma, conversation.organizationId, conversation);
    const summary = buildHandoffSummary({
      agentName: session.agent.name,
      customerName: state.collected.nome ?? conversation.customTitle ?? personName ?? (looksLikeName(conversation.title) ? conversation.title : null),
      subject: terminal.subject || state.subject,
      need: terminal.need || null,
      summary: terminal.summary || state.summary,
      reason: terminal.reason,
      collected: state.collected,
      fields: config.dataCollection.fields,
      aiMessages: session.aiMessageCount,
      customerMessages: session.customerMessageCount,
    });
    await prisma.internalNote.create({
      data: { organizationId: conversation.organizationId, conversationId: conversation.id, userId: null, content: summary },
    });
    // O mesmo resumo, curto, no grupo da supervisão: a nota interna sozinha
    // não avisa ninguém. Falhar aqui nunca impede a transferência.
    const supervision = await this.supervisionContext(conversation, config);
    if (supervision) {
      await sendSupervisionNotice(this.deps, {
        organizationId: conversation.organizationId,
        targetConversationId: supervision.targetConversationId,
        agentId: session.agentId,
        agentName: session.agent.name,
        text: buildSupervisionNotice({
          kind: "transfer",
          agentName: session.agent.name,
          conversationTitle: supervision.conversationTitle,
          instanceName: supervision.instanceName,
          requester: state.collected.nome ?? null,
          request: terminal.need || terminal.subject || state.subject || "",
          details: terminal.summary || state.summary || null,
          reason: terminal.reason,
          link: supervision.link,
        }),
      });
    }
    await this.routeConversationForHandoff(conversation, session.agent, config, terminal.reason);
    // Volta a "aberto" na fila humana: uma régua de follow-up pendurada sai.
    await this.followUp(() => reconcileConversation(this.deps, conversation.id), conversation.id);
    await endAiSession(this.deps, {
      sessionId: session.id,
      organizationId: conversation.organizationId,
      conversationId: conversation.id,
      reason,
      summary,
      historyNote: `Atendimento por IA (${session.agent.name}) transferido para humano: ${terminal.reason}`,
    });
    this.deps.audit.record({
      organizationId: conversation.organizationId,
      userId: null,
      action: "ai.session_transferred",
      entityType: "Conversation",
      entityId: conversation.id,
      metadata: { sessionId: session.id, agentId: session.agentId, reason },
    });
  }

  /**
   * Destino da transferência: departamento do agente (quando definido) e
   * responsável conforme o modo. "Pela regra" reaproveita o responsável
   * padrão do departamento/número; "específico" só se a pessoa enxerga a
   * conversa (`eligibleAssigneeWhere`) — atribuir a quem não vê some com a
   * conversa da fila.
   */
  private async routeConversationForHandoff(
    conversation: Conversation,
    agent: AiAgent,
    config: AiAgentConfig,
    reasonNote: string | null,
  ): Promise<void> {
    const { prisma } = this.deps;
    const departmentId = agent.handoffDepartmentId ?? conversation.departmentId;
    let assigneeId: string | null = null;
    if (config.handoff.assigneeMode === "specific" && agent.handoffAssigneeId) {
      const eligible = await prisma.user.findFirst({
        where: eligibleAssigneeWhere({
          userId: agent.handoffAssigneeId,
          organizationId: conversation.organizationId,
          whatsappInstanceId: conversation.whatsappInstanceId,
          departmentId,
        }),
        select: { id: true },
      });
      assigneeId = eligible?.id ?? null;
    } else if (config.handoff.assigneeMode === "rules") {
      const [department, instance] = await Promise.all([
        departmentId ? prisma.department.findUnique({ where: { id: departmentId }, select: { defaultAssigneeId: true } }) : null,
        prisma.whatsAppInstance.findUnique({ where: { id: conversation.whatsappInstanceId }, select: { defaultAssigneeId: true } }),
      ]);
      const candidate = department?.defaultAssigneeId ?? instance?.defaultAssigneeId ?? null;
      if (candidate) {
        const eligible = await prisma.user.findFirst({
          where: eligibleAssigneeWhere({ userId: candidate, organizationId: conversation.organizationId, whatsappInstanceId: conversation.whatsappInstanceId, departmentId }),
          select: { id: true },
        });
        assigneeId = eligible?.id ?? null;
      }
    }

    const departmentChanged = departmentId !== conversation.departmentId;
    await prisma.$transaction([
      prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          departmentId,
          status: "open",
          ...(assigneeId ? assignToUserData(assigneeId) : { assignedUserId: null, assignedToAll: false }),
        },
      }),
      ...(departmentChanged
        ? [
            prisma.conversationAssignmentHistory.create({
              data: {
                organizationId: conversation.organizationId,
                conversationId: conversation.id,
                action: "transferred_department",
                fromDepartmentId: conversation.departmentId,
                toDepartmentId: departmentId,
                note: `Transferido pela IA (${agent.name})${reasonNote ? `: ${reasonNote}` : ""}`,
              },
            }),
          ]
        : []),
      ...(assigneeId
        ? [
            prisma.conversationAssignmentHistory.create({
              data: {
                organizationId: conversation.organizationId,
                conversationId: conversation.id,
                action: "assigned",
                toUserId: assigneeId,
                toDepartmentId: departmentId,
                note: `Responsável definido na transferência pela IA (${agent.name})`,
              },
            }),
          ]
        : []),
    ]);
    // Mudou de sala (departamento/responsável): publica para a audiência NOVA.
    const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: conversationInclude });
    if (full) {
      const personName = await resolveConversationPersonName(prisma, conversation.organizationId, full);
      this.deps.io.to(conversationAudience(conversation.organizationId, full)).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
    }
  }

  private async resolveByAi(session: SessionRow, conversation: Conversation, summary: string, state: AiSessionState): Promise<void> {
    const { prisma } = this.deps;
    const automation = session.automationId
      ? await prisma.aiAutomation.findUnique({ where: { id: session.automationId }, select: { resolvedTagId: true } })
      : null;
    await prisma.$transaction([
      prisma.conversation.update({ where: { id: conversation.id }, data: { status: "resolved" } }),
      prisma.conversationAssignmentHistory.create({
        data: {
          organizationId: conversation.organizationId,
          conversationId: conversation.id,
          action: "resolved",
          note: `Concluído pela IA (${session.agent.name})`,
        },
      }),
      ...(automation?.resolvedTagId
        ? [
            prisma.conversationTag.upsert({
              where: { conversationId_tagId: { conversationId: conversation.id, tagId: automation.resolvedTagId } },
              update: {},
              create: { conversationId: conversation.id, tagId: automation.resolvedTagId },
            }),
          ]
        : []),
    ]);
    if (summary || state.summary) {
      await prisma.internalNote.create({
        data: {
          organizationId: conversation.organizationId,
          conversationId: conversation.id,
          userId: null,
          content: `[${session.agent.name}] Atendimento concluído pela IA.\n${summary || state.summary}`,
        },
      });
    }
    await endAiSession(this.deps, {
      sessionId: session.id,
      organizationId: conversation.organizationId,
      conversationId: conversation.id,
      reason: "resolved_by_ai",
      summary: summary || state.summary,
      historyNote: `Atendimento por IA (${session.agent.name}) concluído.`,
    });
    // Concluída não é "aguardando cliente": cancela follow-up em andamento.
    await this.followUp(() => reconcileConversation(this.deps, conversation.id), conversation.id);
    const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: conversationInclude });
    if (full) {
      const personName = await resolveConversationPersonName(prisma, conversation.organizationId, full);
      this.deps.io.to(conversationAudience(conversation.organizationId, full)).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
    }
  }

  // -------------------------------------------------------------------------
  // Ações da equipe
  // -------------------------------------------------------------------------

  /** "Devolver para IA": abre nova sessão com o mesmo agente, por decisão explícita. */
  async resumeSession(input: { organizationId: string; conversationId: string; userId: string; userName: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { prisma } = this.deps;
    const conversation = await prisma.conversation.findFirst({ where: { id: input.conversationId, organizationId: input.organizationId } });
    if (!conversation) return { ok: false, reason: "Conversa não encontrada." };
    if (conversation.archivedAt) return { ok: false, reason: "Conversa arquivada não volta para a IA." };
    const active = await prisma.aiSession.findFirst({ where: { conversationId: conversation.id, status: "active" }, select: { id: true } });
    if (active) return { ok: false, reason: "A IA já está atendendo esta conversa." };
    const last = await prisma.aiSession.findFirst({
      where: { conversationId: conversation.id },
      orderBy: { startedAt: "desc" },
      include: { agent: true },
    });
    if (!last) return { ok: false, reason: "Esta conversa nunca passou pela IA." };
    if (last.agent.status !== "active") return { ok: false, reason: "O agente deste atendimento não está ativo." };
    const credentials = await resolveCredentials(prisma, this.deps.cipher, this.deps.logger, input.organizationId);
    if (!credentials) return { ok: false, reason: "O provedor de IA não está conectado." };
    const version = await prisma.aiAgentVersion.findUnique({
      where: { agentId_version: { agentId: last.agentId, version: last.agent.currentVersion } },
    });
    const session = await prisma.aiSession.create({
      data: {
        organizationId: input.organizationId,
        conversationId: conversation.id,
        agentId: last.agentId,
        agentVersionId: version?.id ?? null,
        automationId: last.automationId,
        // Memória preservada: o que já foi coletado não é perguntado de novo.
        state: (last.state ?? { collected: {}, summary: null, subject: null, intent: null, actions: [] }) as Prisma.InputJsonValue,
        // A partir daqui: só responde ao que chegar depois de agora.
        lastProcessedMessageId: (await prisma.message.findFirst({ where: { conversationId: conversation.id, direction: "inbound" }, orderBy: { timestamp: "desc" }, select: { id: true } }))?.id ?? null,
      },
    });
    await prisma.$transaction([
      prisma.conversation.update({ where: { id: conversation.id }, data: { assignedUserId: null, assignedToAll: false } }),
      prisma.conversationAssignmentHistory.create({
        data: {
          organizationId: input.organizationId,
          conversationId: conversation.id,
          action: "unassigned",
          performedByUserId: input.userId,
          note: `Conversa devolvida para a IA (${last.agent.name}) por ${input.userName}.`,
        },
      }),
    ]);
    this.deps.audit.record({
      organizationId: input.organizationId,
      userId: input.userId,
      action: "ai.session_resumed",
      entityType: "Conversation",
      entityId: conversation.id,
      metadata: { sessionId: session.id, agentId: last.agentId },
    });
    await emitAiSession(this.deps, input.organizationId, conversation.id);
    const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: conversationInclude });
    if (full) {
      const personName = await resolveConversationPersonName(prisma, conversation.organizationId, full);
      this.deps.io.to(conversationAudience(conversation.organizationId, full)).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
    }
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Testador
  // -------------------------------------------------------------------------

  /**
   * Simulação: mesmo prompt, mesmas ferramentas e mesmas recusas do
   * atendimento real — mas nada é gravado e nada sai pelo WhatsApp. O
   * consumo entra no log como `kind = test`, porque custa de verdade.
   */
  async runTest(input: {
    organizationId: string;
    agent: AiAgent;
    transcript: AiChatTurn[];
    state: Record<string, unknown> | null;
    debug: boolean;
  }): Promise<AiTestResultDto> {
    const { prisma } = this.deps;
    const config = parseStoredAgentConfig(input.agent.config);
    const settings = await loadAiSettings(prisma, input.organizationId);
    const credentials = await resolveCredentials(prisma, this.deps.cipher, this.deps.logger, input.organizationId);
    if (!credentials) throw new AiProviderError("invalid_api_key", "O provedor de IA não está conectado.");
    const model = currentAiModel(config.advanced.model ?? input.agent.model ?? credentials.defaultModel);

    const [tags, sources, organization, attendance] = await Promise.all([
      loadApplicableTags(prisma, input.organizationId, null),
      prisma.aiKnowledgeSource.findMany({
        where: { active: true, agents: { some: { agentId: input.agent.id } } },
        select: { id: true, title: true, kind: true, content: true },
      }),
      prisma.organization.findUnique({ where: { id: input.organizationId }, select: { name: true } }),
      loadAttendanceSettings(prisma, input.organizationId),
    ]);
    const state = readSessionState(input.state);
    const env: ActionEnvironment = {
      agent: { id: input.agent.id, name: input.agent.name },
      config,
      conversation: {
        id: "teste",
        organizationId: input.organizationId,
        type: "individual",
        title: "Cliente simulado",
        customTitle: null,
        departmentId: null,
        externalReference: null,
        externalSource: null,
      },
      state,
      tags,
      knowledgeSources: sources,
      quickReplies: [],
      azevedoOsEnabled: false,
    };
    const lastCustomer = [...input.transcript].reverse().find((turn) => turn.role === "customer");
    const knowledge = retrieveKnowledge(sources, lastCustomer?.content ?? "");
    const aiMessages = input.transcript.filter((turn) => turn.role === "assistant").length;
    const system = buildSystemPrompt(config, {
      agentName: input.agent.name,
      organizationName: organization?.name ?? "o escritório",
      customerName: state.collected.nome ?? null,
      conversationType: "individual",
      departmentName: null,
      tagNames: [],
      collected: state.collected,
      summary: state.summary,
      company: null,
      knowledge,
      today: formatNow(attendance.timezone),
      timezone: attendance.timezone,
      remainingAiMessages: Math.max(0, config.limits.maxAiMessages - aiMessages),
      // O testador digita texto: não há anexo para ler. O que ele precisa
      // mostrar é o prompt que o agente TERIA, então a seção de anexos reflete
      // a configuração em vigor, igual ao atendimento real.
      attachmentReading: {
        audio: settings.transcribeAudio && config.canDo.capabilities.listen_audio,
        image: settings.describeImages && config.canDo.capabilities.read_images,
        document: config.canDo.capabilities.read_documents,
      },
    });
    const tools = buildToolDefinitions(config, {
      hasKnowledge: sources.length > 0,
      canLookupCompany: false,
      tagNames: tags.map((tag) => tag.name),
      collectFieldKeys: config.dataCollection.fields.map((field) => field.key),
    });
    const messages: AiChatMessage[] = [
      { role: "system", content: system },
      ...input.transcript.map((turn): AiChatMessage =>
        turn.role === "customer" ? { role: "user", content: turn.content } : { role: "assistant", content: turn.content },
      ),
    ];

    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, costMicros: 0, requests: 0 };
    const debug: AiTestDebugDto = {
      agentId: input.agent.id,
      agentVersion: input.agent.currentVersion,
      model,
      knowledgeUsed: knowledge.map((hit) => ({ sourceTitle: hit.sourceTitle, excerpt: hit.text.slice(0, 200) })),
      toolsRequested: [],
      toolsBlocked: [],
      toolsExecuted: [],
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      handoff: null,
      finished: false,
    };
    const startedAt = Date.now();
    let outcome: AiUsageOutcome = "ok";
    let errorCode: string | null = null;
    let reply: string | null = null;
    let terminal: TerminalAction | null = null;
    try {
      const loop = await this.chatLoop({
        credentials,
        model,
        temperature: config.advanced.temperature,
        timeoutMs: settings.timeoutMs,
        messages,
        tools,
        env,
        mode: "dryRun",
        usage,
        pricing: settings.pricingOverrides,
        onToolOutcome: (result) => {
          debug.toolsRequested.push({ name: result.name, arguments: {} });
          if (result.executed) debug.toolsExecuted.push({ name: result.name, result: result.result.slice(0, 300) });
          else debug.toolsBlocked.push({ name: result.name, reason: result.blockedReason ?? "" });
          if (result.knowledgeUsed) debug.knowledgeUsed.push(...result.knowledgeUsed);
        },
      });
      reply = loop.reply;
      terminal = loop.terminal;
    } catch (err) {
      outcome = err instanceof AiProviderError && err.code === "timeout" ? "timeout" : "error";
      errorCode = err instanceof AiProviderError ? err.code : "unexpected";
      await this.recordUsage({
        organizationId: input.organizationId,
        agent: input.agent,
        provider: credentials.kind,
        model,
        kind: "test",
        outcome,
        errorCode,
        usage,
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    await this.recordUsage({
      organizationId: input.organizationId,
      agent: input.agent,
      provider: credentials.kind,
      model,
      kind: "test",
      outcome,
      errorCode,
      usage,
      durationMs: Date.now() - startedAt,
      toolsRequested: debug.toolsRequested.map((tool) => tool.name),
      toolsExecuted: debug.toolsExecuted.map((tool) => tool.name),
      toolsBlocked: debug.toolsBlocked.map((tool) => tool.name),
      handoffReason: terminal?.kind === "transfer" ? terminal.reason : null,
    });
    debug.inputTokens = usage.inputTokens;
    debug.outputTokens = usage.outputTokens;
    debug.costMicros = usage.costMicros;
    if (terminal?.kind === "transfer") {
      debug.handoff = { reason: terminal.reason, summary: terminal.summary };
      reply = reply?.trim() || config.handoff.transferMessage;
    }
    debug.finished = terminal?.kind === "finish";
    return {
      reply,
      state: state as unknown as Record<string, unknown>,
      ended: terminal?.kind === "transfer" ? "transferred" : terminal ? "resolved" : null,
      debug: input.debug ? debug : null,
    };
  }

  // -------------------------------------------------------------------------
  // Varredura
  // -------------------------------------------------------------------------

  /**
   * A cada minuto: (a) sessão de agente desativado ou de automação
   * desligada é encerrada com fallback; (b) sessão além do tempo máximo,
   * idem; (c) sessão com mensagem recebida sem resposta há mais de 45s e
   * sem turno em memória (reinício no meio do caminho, ou falha
   * transitória) ganha um turno de novo.
   *
   * O (a) é a REDE DE SEGURANÇA do desligamento: as rotas já encerram na
   * hora, mas o desligamento pode ter acontecido com a API fora do ar, direto
   * no banco, ou o encerramento pode ter falhado. Sem isto, a sessão sobrevive
   * ao interruptor e só para na próxima mensagem do cliente — que é uma
   * resposta da IA a mais depois de a casa achar que a desligou.
   */
  async sweep(): Promise<void> {
    const { prisma, logger } = this.deps;
    try {
      const active = await prisma.aiSession.findMany({
        where: { status: "active" },
        include: { agent: true, agentVersion: true },
      });
      // Quais automações que abriram estas sessões continuam ligadas — uma
      // consulta para a varredura inteira, e não uma por sessão. Automação
      // EXCLUÍDA não aparece aqui: o `SetNull` do banco já zerou o
      // `automationId` da sessão, e por isso a rota de excluir encerra
      // antes de apagar (depois não haveria mais como saber quais eram).
      const automationIds = [...new Set(active.map((session) => session.automationId).filter((id): id is string => id != null))];
      const liveAutomations = automationIds.length
        ? await prisma.aiAutomation.findMany({ where: { id: { in: automationIds }, active: true }, select: { id: true } })
        : [];
      const ligadas = new Set(liveAutomations.map((row) => row.id));
      // Expediente lido uma vez por organização na varredura inteira.
      const calendars = new Map<string, Awaited<ReturnType<typeof loadAttendanceSettings>>>();
      const calendarOf = async (organizationId: string) => {
        let calendar = calendars.get(organizationId);
        if (!calendar) {
          calendar = await loadAttendanceSettings(prisma, organizationId);
          calendars.set(organizationId, calendar);
        }
        return calendar;
      };
      for (const session of active) {
        if (this.chains.has(session.conversationId) || this.timers.has(session.conversationId)) continue;
        const conversation = await prisma.conversation.findUnique({ where: { id: session.conversationId } });
        if (!conversation) continue;
        const config = parseStoredAgentConfig(session.agentVersion?.config ?? session.agent.config);
        if (conversation.archivedAt) {
          await endAiSession(this.deps, {
            sessionId: session.id,
            organizationId: conversation.organizationId,
            conversationId: conversation.id,
            reason: "conversation_archived",
            historyNote: `Atendimento por IA (${session.agent.name}) encerrado: conversa arquivada.`,
          });
          continue;
        }
        if (session.agent.status !== "active") {
          logger.info({ event: "ai_sweep_agent_disabled", sessionId: session.id });
          await this.enqueue(conversation.id, () => this.finishWithFallback(session, conversation, config, "agent_disabled", null));
          continue;
        }
        if (!agentAcceptsConversationType(parseStoredAgentConfig(session.agent.config).advanced.conversationType, conversation.type)) {
          logger.info({ event: "ai_sweep_conversation_type_excluded", sessionId: session.id });
          await this.enqueue(conversation.id, () =>
            this.finishWithFallback(session, conversation, config, "conversation_type_excluded", null),
          );
          continue;
        }
        if (!(await this.agentServesConversation(session.agent, conversation.departmentId))) {
          logger.info({ event: "ai_sweep_department_excluded", sessionId: session.id });
          await this.enqueue(conversation.id, () => this.finishWithFallback(session, conversation, config, "department_excluded", null));
          continue;
        }
        if (!(await this.agentSelectedConversation(session.agent, conversation.id))) {
          logger.info({ event: "ai_sweep_conversation_not_selected", sessionId: session.id });
          await this.enqueue(conversation.id, () =>
            this.finishWithFallback(session, conversation, config, "conversation_not_selected", null),
          );
          continue;
        }
        if (session.automationId && !ligadas.has(session.automationId)) {
          logger.info({ event: "ai_sweep_automation_disabled", sessionId: session.id, automationId: session.automationId });
          await this.enqueue(conversation.id, () => this.finishWithFallback(session, conversation, config, "automation_disabled", null));
          continue;
        }
        if (config.limits.maxDurationMinutes != null) {
          const elapsedMinutes = (Date.now() - session.startedAt.getTime()) / 60_000;
          if (elapsedMinutes > config.limits.maxDurationMinutes) {
            await this.enqueue(conversation.id, () => this.finishWithFallback(session, conversation, config, "duration_limit", null));
            continue;
          }
        }
        // Retorno do mesmo dia: assunto passado à equipe, sem ninguém da equipe
        // ter entrado na conversa até o prazo (a entrada dela encerra a sessão).
        const currentConfig = parseStoredAgentConfig(session.agent.config);
        if (currentConfig.handoff.sameDayReturn) {
          const due = dueReturns(
            readSessionState(session.state).pendingReturns ?? [],
            new Date(),
            await calendarOf(conversation.organizationId),
            currentConfig.handoff.sameDayReturnMinutesBeforeClose,
          );
          if (due.length) {
            await this.enqueue(conversation.id, () => this.sendSameDayReturns(session.id, conversation.id));
            continue;
          }
        }
        // Fora do horário do agente, a mensagem pendente espera a abertura do
        // expediente: retomar aqui só faria o turno se adiar de novo.
        if (
          !(await this.isAgentScheduledNow(currentConfig, conversation.organizationId, {
            agentId: session.agentId,
            conversationId: conversation.id,
          }))
        ) {
          continue;
        }
        // Mensagem recebida sem resposta há mais que o prazo?
        const last = session.lastProcessedMessageId
          ? await prisma.message.findUnique({ where: { id: session.lastProcessedMessageId }, select: { timestamp: true } })
          : null;
        const pending = await prisma.message.findFirst({
          where: {
            conversationId: conversation.id,
            direction: "inbound",
            deletedAt: null,
            ...(last ? { timestamp: { gt: last.timestamp } } : {}),
            createdAt: { lt: new Date(Date.now() - STALE_PENDING_MS) },
          },
          select: { id: true },
        });
        if (pending) {
          logger.info({ event: "ai_sweep_resume_turn", sessionId: session.id });
          this.enqueue(conversation.id, () => this.handleInbound(conversation.organizationId, conversation.id));
        }
      }
    } catch (err) {
      logger.error({ event: "ai_sweep_failed", error: String(err) });
    }
  }

  /**
   * Volta ao cliente pelos assuntos passados à equipe que ninguém respondeu
   * até o prazo do dia (`same-day-return.ts`), e avisa o grupo da supervisão.
   * Relê tudo antes de mandar: a equipe pode ter entrado na conversa (sessão
   * encerrada) ou o retorno já ter saído. Uma mensagem só ao cliente, mesmo
   * com mais de um assunto vencido; cada assunto é marcado e nunca volta.
   */
  private async sendSameDayReturns(sessionId: string, conversationId: string): Promise<void> {
    const { prisma, logger } = this.deps;
    const session = await prisma.aiSession.findUnique({ where: { id: sessionId }, include: { agent: true, agentVersion: true } });
    if (!session || session.status !== "active") return;
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation || conversation.archivedAt || conversation.status === "resolved") return;
    const config = parseStoredAgentConfig(session.agent.config);
    if (!config.handoff.sameDayReturn) return;
    const state = readSessionState(session.state);
    const pending = state.pendingReturns ?? [];
    const calendar = await loadAttendanceSettings(prisma, conversation.organizationId);
    const now = new Date();
    const due = dueReturns(pending, now, calendar, config.handoff.sameDayReturnMinutesBeforeClose);
    if (!due.length) return;

    const credentials = await resolveCredentials(prisma, this.deps.cipher, logger, conversation.organizationId);
    if (!credentials) {
      logger.warn({ event: "ai_same_day_return_no_provider", sessionId });
      return;
    }
    // Marca ANTES de mandar: uma falha no meio não pode fazer o cliente
    // receber o mesmo "ainda estou verificando" a cada minuto da varredura.
    const dueAt = new Set(due.map((item) => item.at));
    state.pendingReturns = pending.map((item) => (dueAt.has(item.at) && !item.returnedAt ? { ...item, returnedAt: now.toISOString() } : item));
    await prisma.aiSession.update({ where: { id: sessionId }, data: { state: state as unknown as Prisma.InputJsonValue } });

    const text = config.handoff.sameDayReturnMessage.trim() || AI_DEFAULT_SAME_DAY_RETURN_MESSAGE;
    try {
      await this.sendAiText(session, conversation, text, credentials, config, currentAiModel(config.advanced.model ?? session.agent.model ?? credentials.defaultModel));
    } catch (err) {
      logger.warn({ event: "ai_same_day_return_send_failed", sessionId, error: String(err) });
      return;
    }
    // A sessão pode ter sido encerrada durante a espera de resposta (equipe entrou):
    // aí a mensagem não saiu, e a supervisão não precisa do aviso.
    const after = await prisma.aiSession.findUnique({ where: { id: sessionId }, select: { status: true } });
    if (after?.status !== "active") return;

    const clock = new Intl.DateTimeFormat("pt-BR", { timeZone: calendar.timezone, hour: "2-digit", minute: "2-digit" });
    const subjects = due.map((item) => `${item.subject || "assunto sem descrição"} (passado às ${clock.format(new Date(item.at))})`);
    await prisma.internalNote.create({
      data: {
        organizationId: conversation.organizationId,
        conversationId: conversation.id,
        userId: null,
        content: `[${session.agent.name}] RETORNO AO CLIENTE: ninguém da equipe respondeu ${due.length > 1 ? "estes assuntos" : "este assunto"} até o fim do dia, e avisei o cliente que ainda estou verificando.\n${subjects.join("\n")}`,
      },
    });
    const supervision = await this.supervisionContext(conversation, config);
    if (supervision) {
      await sendSupervisionNotice(
        { prisma, io: this.deps.io, logger, provider: this.deps.provider },
        {
          organizationId: conversation.organizationId,
          targetConversationId: supervision.targetConversationId,
          agentId: session.agentId,
          agentName: session.agent.name,
          text: buildSupervisionNotice({
            kind: "pending_return",
            agentName: session.agent.name,
            conversationTitle: supervision.conversationTitle,
            instanceName: supervision.instanceName,
            requester: due.map((item) => item.requester).filter(Boolean).join(", ") || null,
            request: subjects.join("; "),
            details: "Ninguém da equipe respondeu na conversa até agora. Avisei o cliente que ainda estou verificando e que trago o retorno por aqui.",
            link: supervision.link,
          }),
        },
      );
    }
    logger.info({ event: "ai_same_day_return_sent", sessionId, conversationId, subjects: due.length });
    await emitAiSession(this.deps, conversation.organizationId, conversation.id);
  }

  // -------------------------------------------------------------------------
  // Consumo
  // -------------------------------------------------------------------------

  private async recordUsage(input: {
    organizationId: string;
    agent: Pick<AiAgent, "id" | "name"> | null;
    sessionId?: string;
    conversationId?: string;
    departmentId?: string | null;
    provider: AiProviderKind;
    model: string;
    kind: "chat" | "test";
    outcome: AiUsageOutcome;
    errorCode: string | null;
    usage: TurnUsage;
    durationMs: number;
    toolsRequested?: string[];
    toolsExecuted?: string[];
    toolsBlocked?: string[];
    handoffReason?: string | null;
  }): Promise<void> {
    try {
      await this.deps.prisma.aiUsageLog.create({
        data: {
          organizationId: input.organizationId,
          sessionId: input.sessionId ?? null,
          agentId: input.agent?.id ?? null,
          agentName: input.agent?.name ?? null,
          conversationId: input.conversationId ?? null,
          departmentId: input.departmentId ?? null,
          provider: input.provider,
          model: input.model,
          kind: input.kind,
          outcome: input.outcome,
          inputTokens: input.usage.inputTokens,
          outputTokens: input.usage.outputTokens,
          costMicros: input.usage.costMicros,
          durationMs: input.durationMs,
          errorCode: input.errorCode,
          toolsRequested: input.toolsRequested ?? [],
          toolsExecuted: input.toolsExecuted ?? [],
          toolsBlocked: input.toolsBlocked ?? [],
          handoffReason: input.handoffReason ?? null,
        },
      });
      if ((input.usage.costMicros ?? 0) > 0) {
        await checkBudgetAlerts(this.deps, input.organizationId);
      }
    } catch (err) {
      // Consumo é registro, não caminho crítico: falha aqui não derruba o turno.
      this.deps.logger.warn({ event: "ai_usage_log_failed", error: String(err) });
    }
  }
}

// ---------------------------------------------------------------------------
// Puras
// ---------------------------------------------------------------------------

/** A automação casa com a conversa? Fonte única, testável sem banco. */
export function automationMatches(
  automation: Pick<
    AiAutomation,
    "whatsappInstanceId" | "departmentId" | "onlyWithoutDepartment" | "onlyUnassigned" | "onlyNewConversations"
  >,
  conversation: Pick<Conversation, "whatsappInstanceId" | "departmentId" | "assignedUserId" | "assignedToAll" | "archivedAt">,
  context: { isFirstInbound: boolean },
): boolean {
  if (conversation.archivedAt) return false;
  if (automation.whatsappInstanceId && automation.whatsappInstanceId !== conversation.whatsappInstanceId) return false;
  if (automation.onlyWithoutDepartment) {
    if (conversation.departmentId !== null) return false;
  } else if (automation.departmentId && automation.departmentId !== conversation.departmentId) {
    return false;
  }
  if (automation.onlyUnassigned && (conversation.assignedUserId || conversation.assignedToAll)) return false;
  if (automation.onlyNewConversations && !context.isFirstInbound) return false;
  return true;
}

/**
 * A linha da mensagem como o MODELO a lê. Mídia vira rótulo, e o ANEXO vira o
 * que foi lido — quando foi: leitura que não saiu chega marcada como
 * indisponível, e não como "[imagem]" genérico, porque o prompt ensina o modelo
 * a pedir que o cliente escreva nesse caso exato. Confundir os dois faria a IA
 * tratar silêncio como se o cliente nada tivesse mandado.
 */
/**
 * Quem escreveu uma mensagem do grupo, para marcar a fala no contexto da IA.
 * Nunca o LID cru: identificador interno não é nome nem telefone.
 */
function speakerName(
  names: Map<string, string>,
  message: { senderExternalId: string | null; senderName: string | null },
): string | null {
  const byId = message.senderExternalId ? names.get(message.senderExternalId) : undefined;
  if (byId) return byId;
  const pushName = message.senderName?.trim();
  if (pushName && looksLikeName(pushName)) return pushName;
  const id = message.senderExternalId;
  if (id && id.endsWith("@s.whatsapp.net")) return formatPhone(id.split("@")[0] ?? "");
  return null;
}

/** A fala do grupo marcada com o nome; sem nome conhecido, marcada como de alguém do grupo. */
function withSpeaker(text: string, speaker: string | null, isGroup: boolean): string {
  if (!isGroup) return text;
  return `[${speaker ?? "Pessoa do grupo"}] ${text}`;
}

/** "Agora" no fuso do escritório, com data e hora. */
function formatNow(timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "full", timeStyle: "short", timeZone }).format(new Date());
}

function messageText(message: { content: string | null; type: string; metadata?: unknown }): string {
  if (message.type === "text") return message.content ?? "";
  const insight = readAiAttachmentInsight(message.metadata);
  if (insight) {
    const labels = AI_ATTACHMENT_CONTEXT_LABELS[insight.kind];
    // A legenda que o cliente escreveu junto do anexo entra sempre: ela costuma
    // dizer o que ele quer ("esse boleto está certo?"), e o conteúdo lido
    // sozinho não responde isso.
    const caption = message.content?.trim() ? ` (legenda do cliente: ${message.content.trim()})` : "";
    if (insight.status === "ok" && insight.text) return `${labels.ok} ${insight.text}${caption}`;
    return `${labels.unavailable}${caption}`;
  }
  // Sem registro nenhum é o caso de a leitura estar desligada para aquele tipo:
  // aí o rótulo genérico basta, e o prompt já diz o que a IA não lê.
  const labels: Record<string, string> = {
    image: "[imagem]",
    audio: "[áudio]",
    video: "[vídeo]",
    document: "[documento]",
    sticker: "[figurinha]",
    location: "[localização]",
    contact: "[contato]",
    poll: "[enquete]",
  };
  const label = labels[message.type] ?? "[mensagem]";
  return message.content ? `${label} ${message.content}` : label;
}

/** Título que é telefone/JID não é nome. */
function looksLikeName(title: string): boolean {
  return !/^[\d+\s()-]+$/.test(title) && !title.includes("@");
}

function reasonLabel(reason: AiSessionEndReason): string {
  switch (reason) {
    case "message_limit":
      return "Limite de mensagens da IA atingido";
    case "duration_limit":
      return "Tempo máximo sob atendimento da IA atingido";
    case "provider_error":
      return "Falha do provedor de IA";
    case "budget_exceeded":
      return "Orçamento mensal de IA atingido";
    case "agent_disabled":
      return "Agente desativado durante o atendimento";
    case "automation_disabled":
      return "Automação de IA desligada durante o atendimento";
    case "flow_disabled":
      return "Fluxo de automação desligado durante o atendimento";
    case "conversation_type_excluded":
      return "O agente deixou de atender este tipo de conversa";
    case "department_excluded":
      return "O agente não atende o departamento desta conversa";
    case "conversation_not_selected":
      return "A conversa saiu da lista de conversas do agente";
    case "attempt_limit":
      return "Limite de tentativas sem resolver";
    default:
      return reason;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}
