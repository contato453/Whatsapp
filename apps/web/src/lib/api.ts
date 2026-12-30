"use client";

import type {
  ComplaintAccessDto,
  ComplaintArea,
  ComplaintDto,
  ComplaintExposureDto,
  ComplaintRunDto,
  ComplaintSettingsDto,
  ComplaintSettingsOptionsDto,
  ComplaintSummaryDto,
} from "@azvchat/shared";
import { AZEVEDO_OS_SOURCE, type CallAnalysisDto, type DiskStatusDto } from "@azvchat/shared";
import type {
  ConversationPinMap,
  BroadcastAudienceDto,
  BroadcastCampaignDto,
  BroadcastContactDto,
  BroadcastDeliveryDto,
  BroadcastDeliveryStatus,
  BroadcastImportPreviewDto,
  BroadcastImportResultDto,
  BroadcastOptOutDto,
  CrmPipelineDirectoryResponse,
  AiAgentConversationCandidateDto,
  AiAgentConversationsDto,
  AiAgentDirectoryDto,
  AiBalanceDto,
  AiCreditEntryKind,
  AiAgentDto,
  AiAgentSummaryDto,
  AiAgentVersionDto,
  AiAutomationDto,
  AiKnowledgeExtractionResult,
  AiKnowledgeSourceDto,
  AiCorrectionContextDto,
  AiCorrectionDto,
  AiModelDto,
  AiProviderBillingDto,
  AiProviderDto,
  AiProviderKind,
  AiSessionDto,
  AiSettingsDto,
  AiStatsDto,
  AiTestRequestDto,
  AiTestResultDto,
  AiUsageDto,
  AiUsageKind,
  AiUsageLogDto,
  AiUsageOutcome,
  AiUsagePeriod,
  AttendanceSettings,
  AutomationGraph,
  AutomationTriggerType,
  AzevedoOsCompanyDto,
  AzevedoOsFacetsDto,
  AzevedoOsHealthDto,
  AzevedoOsRequestLinkType,
  ConfigurableRole,
  ConversationStatus,
  ParticipantClientRole,
  PermissionAction,
  QualityAgentSummaryDto,
  QualityAggregateDto,
  QualityDepartmentSummaryDto,
  QualityAvailabilityDto,
  QualityEvaluationDto,
  QualityRunDetailDto,
  QualityRunDto,
  QualitySettingsDto,
  QualitySubject,
  QualityTranscriptDto,
  ScheduleMode,
} from "@azvchat/shared";
import type { DashboardFilters } from "./dashboard-filters";
import type {
  AgentReportDto,
  AutomationExecutionDetailDto,
  AutomationExecutionSummaryDto,
  AutomationFlowDetailDto,
  AutomationFlowProblemDto,
  AutomationFlowSummaryDto,
  AutomationTemplateSummaryDto,
  CallLogResponse,
  ConversationDto,
  CrmActivityDto,
  CrmBoardDto,
  CrmEventDto,
  CrmLossReasonDto,
  CrmOpportunityDetailDto,
  CrmOpportunityDto,
  CrmPipelineDto,
  CrmProductDto,
  CrmReportDto,
  CrmStageDto,
  OrganizationFeaturesDto,
  DashboardStatsDto,
  FollowUpExecutionDto,
  FollowUpRuleDto,
  FollowUpStepAction,
  FollowUpTimeUnit,
  FollowUpTrigger,
  IntegrationTokenDto,
  IntegrationTokenGroupDto,
  MessageDto,
  PinnedItemDto,
  QuickReplyDto,
  RolePermissionOverrideDto,
  TagDto,
  UserDirectoryDto,
} from "./types";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

const TOKEN_KEY = "zapdesk.token";

/**
 * Marca na URL do login que a pessoa caiu por fim do horário de uso, e não
 * por token vencido. É só isso: o motivo real quem decide é a API.
 */
export const LOGIN_REASON_SCHEDULE = "horario";

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (typeof window === "undefined") return;
  if (token) {
    window.localStorage.setItem(TOKEN_KEY, token);
  } else {
    window.localStorage.removeItem(TOKEN_KEY);
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    /**
     * Contexto extra que a API só soma para admin (ex.: `missingVars` da
     * integração com o Azevedo-OS — nomes de variável, nunca valor). Ver
     * `AppError.details` no backend.
     */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Sessão inválida tem tratamento único: limpa o token e manda para o login.
 * O motivo importa: sessão encerrada pelo fim do horário de uso não é
 * token vencido, e mandar a pessoa para o login sem explicar faria ela
 * tentar entrar de novo achando que foi falha do sistema.
 *
 * Extraído para as buscas de mídia (lightbox, download) reusarem — engolir
 * o 401 ali deixaria a pessoa clicando numa tela morta sem entender o porquê.
 */
async function handleUnauthorized(response: Response): Promise<never> {
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    message?: string;
  } | null;
  const outsideSchedule = body?.error === "session_outside_schedule";
  setToken(null);
  if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
    window.location.href = outsideSchedule ? `/login?motivo=${LOGIN_REASON_SCHEDULE}` : "/login";
  }
  throw new ApiError(
    outsideSchedule ? (body?.message ?? "Horário encerrado") : "Sessão expirada",
    401,
    body?.error,
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (response.status === 401) {
    return handleUnauthorized(response);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      message?: string;
      error?: string;
      details?: Record<string, unknown>;
    } | null;
    throw new ApiError(
      body?.message ?? "Erro na requisição",
      response.status,
      body?.error,
      body?.details,
    );
  }
  return response.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
  postForm: <T>(path: string, form: FormData) =>
    request<T>(path, { method: "POST", body: form }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PUT", body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

/**
 * Discador de voz. Só SINALIZAÇÃO passa por aqui — o áudio é WebRTC direto
 * (UDP) entre o navegador e o servidor do AstraCalls. A chave do AstraCalls
 * nunca chega ao navegador: a troca de SDP é proxiada pela nossa API.
 */
export const callsApi = {
  start: (conversationId: string, video = false) =>
    api.post<{ callId: string }>(`/conversations/${conversationId}/calls`, { video }),
  accept: (conversationId: string, callId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/calls/${callId}/accept`),
  reject: (conversationId: string, callId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/calls/${callId}/reject`),
  end: (conversationId: string, callId: string) =>
    api.delete<{ ok: boolean }>(`/conversations/${conversationId}/calls/${callId}`),
  webrtc: (conversationId: string, callId: string, sdpOffer: string) =>
    api.post<{ sdp_answer: string }>(`/conversations/${conversationId}/calls/${callId}/webrtc`, {
      sdp_offer: sdpOffer,
    }),
  /** Registro de Ligações. Listas viajam como parâmetro repetido (?status=a&status=b). */
  list: (filters: CallLogFilters) => {
    const params = new URLSearchParams();
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    if (filters.search) params.set("search", filters.search);
    for (const s of filters.status ?? []) params.append("status", s);
    for (const d of filters.direction ?? []) params.append("direction", d);
    for (const t of filters.callType ?? []) params.append("callType", t);
    for (const i of filters.instanceId ?? []) params.append("instanceId", i);
    if (filters.limit != null) params.set("limit", String(filters.limit));
    if (filters.offset != null) params.set("offset", String(filters.offset));
    return api.get<CallLogResponse>(`/calls?${params.toString()}`);
  },
  /** URL autenticada da gravação — buscar com `fetchMediaBlobUrl`. */
  recordingPath: (callId: string) => `/calls/${callId}/recording`,
  /** Transcrição e resumo já feitos (vazios quando ainda não houve análise). */
  analysis: (callId: string) => api.get<{ analysis: CallAnalysisDto }>(`/calls/${callId}/analysis`),
  /**
   * Pede a análise: transcreve e resume. Pode levar minutos numa ligação
   * longa; análise pronta volta na hora, sem custo.
   */
  analyze: (callId: string) => api.post<{ analysis: CallAnalysisDto }>(`/calls/${callId}/analysis`),
  /** Exclui as gravações de um período (admin) para liberar espaço na VPS. */
  purgeRecordings: (from: string, to: string) =>
    api.post<{
      recordsCleared: number;
      filesDeleted: number;
      freedBytes: number;
      fileErrors: number;
      diskConfigured: boolean;
    }>("/calls/recordings/purge", { from, to }),
};

export interface CallLogFilters {
  from?: string;
  to?: string;
  search?: string;
  status?: string[];
  direction?: string[];
  callType?: string[];
  instanceId?: string[];
  limit?: number;
  offset?: number;
}

/**
 * Vínculo com departamento — o mesmo contrato para etiqueta e resposta
 * rápida: ou vale para todos, ou traz pelo menos um departamento.
 */
export interface DepartmentTargetInput {
  isGeneral: boolean;
  departmentIds: string[];
}

export interface TagInput extends DepartmentTargetInput {
  name: string;
  color: string;
}

export const tagsApi = {
  list: () => api.get<{ tags: TagDto[] }>("/tags").then((data) => data.tags),
  create: (input: TagInput) => api.post<{ tag: TagDto }>("/tags", input).then((data) => data.tag),
  update: (id: string, input: Partial<TagInput>) =>
    api.patch<{ tag: TagDto }>(`/tags/${id}`, input).then((data) => data.tag),
  remove: (id: string) => api.delete<{ ok: boolean }>(`/tags/${id}`),
};

/**
 * Cadastro do participante de grupo feito pela equipe. Os dois campos são
 * opcionais: enviar só `clientRole` não mexe no nome, e vice-versa.
 *
 * A edição grava no registro da PESSOA (único na organização): vale para
 * todos os grupos dela e para a conversa individual — `affectedGroups` diz
 * quantos grupos foram alcançados.
 */
export interface GroupParticipantInput {
  customName: string | null;
  clientRole: ParticipantClientRole | null;
}

export const groupParticipantsApi = {
  update: (id: string, input: Partial<GroupParticipantInput>) =>
    api.patch<{ ok: boolean; affectedGroups: number }>(`/group-participants/${id}`, input),
};

export interface QuickReplyInput extends DepartmentTargetInput {
  shortcut: string;
  title?: string;
  content: string;
}

export const quickRepliesApi = {
  list: () =>
    api.get<{ quickReplies: QuickReplyDto[] }>("/quick-replies").then((data) => data.quickReplies),
  create: (input: QuickReplyInput) =>
    api.post<{ quickReply: QuickReplyDto }>("/quick-replies", input).then((data) => data.quickReply),
  update: (id: string, input: Partial<QuickReplyInput>) =>
    api
      .patch<{ quickReply: QuickReplyDto }>(`/quick-replies/${id}`, input)
      .then((data) => data.quickReply),
  remove: (id: string) => api.delete<{ ok: boolean }>(`/quick-replies/${id}`),
  uploadMedia: (id: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return api
      .postForm<{ quickReply: QuickReplyDto }>(`/quick-replies/${id}/media`, form)
      .then((data) => data.quickReply);
  },
  removeMedia: (id: string) =>
    api
      .delete<{ quickReply: QuickReplyDto }>(`/quick-replies/${id}/media`)
      .then((data) => data.quickReply),
  /** Fire-and-forget após o envio: falha aqui não pode atrapalhar o atendimento. */
  markUsed: (id: string) =>
    api.post<{ ok: boolean }>(`/quick-replies/${id}/used`).catch(() => undefined),
};

/**
 * Follow-up automático. O vínculo com departamento é o MESMO contrato da
 * resposta rápida (`DepartmentTargetInput`) — uma regra vale para um, vários
 * ou todos os departamentos, nunca duplicada.
 */
export interface FollowUpStepInput {
  waitAmount: number;
  waitUnit: FollowUpTimeUnit;
  action: FollowUpStepAction;
  messageContent?: string;
  tagId?: string;
  newStatus?: ConversationStatus;
}

export interface FollowUpRuleInput extends DepartmentTargetInput {
  name: string;
  description?: string;
  status?: "active" | "inactive";
  trigger?: FollowUpTrigger;
  respectBusinessHours?: boolean;
  whatsappInstanceId?: string | null;
  finalizeOnComplete?: boolean;
  finalizeReason?: string;
  finalizeTagId?: string | null;
  steps: FollowUpStepInput[];
}

export const followUpRulesApi = {
  list: () =>
    api.get<{ rules: FollowUpRuleDto[] }>("/follow-up-rules").then((data) => data.rules),
  create: (input: FollowUpRuleInput) =>
    api.post<{ rule: FollowUpRuleDto }>("/follow-up-rules", input).then((data) => data.rule),
  update: (id: string, input: FollowUpRuleInput) =>
    api
      .patch<{ rule: FollowUpRuleDto }>(`/follow-up-rules/${id}`, input)
      .then((data) => data.rule),
  duplicate: (id: string) =>
    api
      .post<{ rule: FollowUpRuleDto }>(`/follow-up-rules/${id}/duplicate`)
      .then((data) => data.rule),
  activate: (id: string) =>
    api
      .post<{ rule: FollowUpRuleDto }>(`/follow-up-rules/${id}/activate`)
      .then((data) => data.rule),
  deactivate: (id: string) =>
    api
      .post<{ rule: FollowUpRuleDto }>(`/follow-up-rules/${id}/deactivate`)
      .then((data) => data.rule),
  remove: (id: string) => api.delete<{ ok: boolean }>(`/follow-up-rules/${id}`),
  history: (id: string) =>
    api.get<{
      stats: {
        totalExecutions: number;
        departmentsUsed: number;
        clientsReplied: number;
        resolvedByRule: number;
        canceledCount: number;
      };
      executions: FollowUpExecutionDto[];
    }>(`/follow-up-rules/${id}/history`),
};

export const followUpExecutionsApi = {
  list: (filters: { ruleId?: string; departmentId?: string; status?: string } = {}) => {
    const params = new URLSearchParams();
    if (filters.ruleId) params.set("ruleId", filters.ruleId);
    if (filters.departmentId) params.set("departmentId", filters.departmentId);
    if (filters.status) params.set("status", filters.status);
    const qs = params.toString();
    return api
      .get<{ executions: FollowUpExecutionDto[] }>(`/follow-up-executions${qs ? `?${qs}` : ""}`)
      .then((data) => data.executions);
  },
};

/** Ações do atendente dentro da conversa (seções 26-29 do pedido). */
export const conversationFollowUpApi = {
  current: (conversationId: string) =>
    api
      .get<{ execution: FollowUpExecutionDto | null }>(`/conversations/${conversationId}/follow-up`)
      .then((data) => data.execution),
  cancel: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/follow-up/cancel`),
  pause: (conversationId: string, untilAt?: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/follow-up/pause`, { untilAt }),
  resume: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/follow-up/resume`),
  postpone: (conversationId: string, until: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/follow-up/postpone`, { until }),
};


/**
 * Envio de arquivo para a conversa — o MESMO caminho do clipe do composer,
 * da gravação de áudio e do arrastar/colar: `POST
 * /conversations/:id/messages/media`, um arquivo por requisição (o multipart
 * da API aceita um só, e cada arquivo é uma mensagem no chat do cliente).
 *
 * Passa pelo `api.postForm` de propósito: é ele que trata o 401 limpando o
 * token e mandando para o login. Um `fetch`/XHR próprio aqui (que daria a
 * barra de progresso em bytes) engoliria a sessão vencida no meio do upload e
 * deixaria a pessoa olhando um envio parado para sempre.
 */
export const conversationMediaApi = {
  send: (
    conversationId: string,
    file: File,
    options: { caption?: string; asVoiceNote?: boolean } = {},
  ) => {
    const form = new FormData();
    if (options.asVoiceNote) form.append("asVoiceNote", "true");
    if (options.caption) form.append("caption", options.caption);
    form.append("file", file);
    return api
      .postForm<{ message: MessageDto }>(`/conversations/${conversationId}/messages/media`, form)
      .then((data) => data.message);
  },
  /** Texto puro na mesma conversa — usado quando a legenda não cabe na mídia. */
  sendText: (conversationId: string, content: string) =>
    api
      .post<{ message: MessageDto }>(`/conversations/${conversationId}/messages`, { content })
      .then((data) => data.message),
};

/**
 * Envio de texto pelo composer.
 *
 * `mentions` viaja SEPARADO do conteúdo porque menção não é formatação: o
 * WhatsApp notifica pela lista de identificadores, e o "@5511..." que aparece
 * no texto é só o que o aplicativo de quem recebe usa para desenhar o
 * destaque. Mandar o texto sem a lista entrega uma mensagem bonita que não
 * chama ninguém.
 */
export interface SendMessageInput {
  content: string;
  replyToMessageId?: string;
  /** `externalContactId` dos participantes marcados. */
  mentions?: string[];
}

/**
 * Tokens da API de integração (envio por sistema externo). Administração só de
 * admin — a rota da API recusa de novo por conta própria. O token em claro
 * volta UMA vez, no `create`, e nunca mais.
 */
export const integrationTokensApi = {
  list: () =>
    api.get<{ tokens: IntegrationTokenDto[] }>("/integration-tokens").then((data) => data.tokens),
  groups: () =>
    api
      .get<{ groups: IntegrationTokenGroupDto[] }>("/integration-tokens/groups")
      .then((data) => data.groups),
  create: (input: {
    name: string;
    whatsappInstanceId: string;
    crmPipelineId?: string | null;
    crmStageId?: string | null;
    documentConversationId?: string | null;
  }) => api.post<{ token: string; integrationToken: IntegrationTokenDto }>("/integration-tokens", input),
  // Nome e destino no CRM. O número não muda por aqui: trocar o chip de um
  // token em uso é gerar outro token.
  update: (id: string, input: { name?: string; crmPipelineId?: string | null; crmStageId?: string | null }) =>
    api
      .patch<{ integrationToken: IntegrationTokenDto }>(`/integration-tokens/${id}`, input)
      .then((data) => data.integrationToken),
  revoke: (id: string) =>
    api
      .post<{ integrationToken: IntegrationTokenDto }>(`/integration-tokens/${id}/revoke`)
      .then((data) => data.integrationToken),
};

/** Corpo de criação/edição de agente — o mesmo Zod da API. */
export interface AiAgentInput {
  name: string;
  description: string;
  status?: AiAgentDto["status"];
  isGeneral: boolean;
  departmentIds: string[];
  model: string | null;
  knowledgeSourceIds: string[];
  config: AiAgentDto["config"];
}

export interface AiAutomationInput {
  name: string;
  active: boolean;
  agentId: string;
  whatsappInstanceId: string | null;
  departmentId: string | null;
  onlyWithoutDepartment: boolean;
  onlyUnassigned: boolean;
  onlyNewConversations: boolean;
  resolvedTagId: string | null;
  priority: number;
}

export interface AiKnowledgeInput {
  title: string;
  kind: AiKnowledgeSourceDto["kind"];
  content: string;
  sourceRef?: string | null;
  active: boolean;
  /** Quais agentes usam a fonte. Ausente = não mexe nos vínculos. */
  agentIds?: string[];
}

export interface AiLogsQuery {
  limit?: number;
  before?: string;
  agentId?: string;
  kind?: AiUsageKind;
  outcome?: AiUsageOutcome;
}

/**
 * Inteligência artificial. A chave do provedor sobe UMA vez, no PUT, e
 * nunca volta — todo DTO daqui traz no máximo o `apiKeyHint`.
 */
export const aiApi = {
  providers: () => api.get<{ providers: AiProviderDto[]; dedicatedSecretsKey: boolean }>("/ai/providers"),
  saveProvider: (provider: AiProviderKind, input: { apiKey?: string; defaultModel?: string }) =>
    api.put<{ provider: AiProviderDto; test: { ok: boolean; message: string } | null }>(`/ai/providers/${provider}`, input),
  testProvider: (provider: AiProviderKind) =>
    api.post<{ provider: AiProviderDto; test: { ok: boolean; message: string } }>(`/ai/providers/${provider}/test`),
  disconnectProvider: (provider: AiProviderKind) =>
    api.post<{ provider: AiProviderDto }>(`/ai/providers/${provider}/disconnect`).then((data) => data.provider),
  models: (provider: AiProviderKind, refresh = false) =>
    api.get<{ models: AiModelDto[]; source: "provider" | "catalog"; fetchedAt: string | null }>(
      `/ai/providers/${provider}/models${refresh ? "?refresh=1" : ""}`,
    ),
  billing: (provider: AiProviderKind) => api.get<AiProviderBillingDto>(`/ai/providers/${provider}/billing`),

  settings: () => api.get<{ settings: AiSettingsDto }>("/ai/settings").then((data) => data.settings),
  // `transcriptionEngine` é opcional de propósito: a tela de orçamento salva
  // pela mesma rota e não mexe em quem transcreve — ausente, a API mantém.
  saveSettings: (
    input: Omit<AiSettingsDto, "updatedAt" | "localTranscription" | "transcriptionEngine"> & {
      transcriptionEngine?: AiSettingsDto["transcriptionEngine"];
    },
  ) => api.put<{ settings: AiSettingsDto }>("/ai/settings", input).then((data) => data.settings),

  // Saldo ESTIMADO: a OpenAI não expõe o saldo pré-pago, então a API soma os
  // lançamentos do admin e desconta o consumo registrado.
  balance: () => api.get<{ balance: AiBalanceDto }>("/ai/balance").then((data) => data.balance),
  addCreditEntry: (input: { kind: AiCreditEntryKind; amountCents: number; effectiveAt?: string; note?: string }) =>
    api.post<{ balance: AiBalanceDto }>("/ai/credit-entries", input).then((data) => data.balance),
  deleteCreditEntry: (id: string) =>
    api.delete<{ balance: AiBalanceDto }>(`/ai/credit-entries/${id}`).then((data) => data.balance),
  saveBalanceAlert: (lowBalanceAlertCents: number | null) =>
    api.put<{ balance: AiBalanceDto }>("/ai/balance/alert", { lowBalanceAlertCents }).then((data) => data.balance),

  usage: (period: AiUsagePeriod) => api.get<{ usage: AiUsageDto }>(`/ai/usage?period=${period}`).then((data) => data.usage),
  stats: (period: AiUsagePeriod) => api.get<{ stats: AiStatsDto }>(`/ai/stats?period=${period}`).then((data) => data.stats),
  logs: (query: AiLogsQuery = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
    const suffix = params.toString();
    return api.get<{ logs: AiUsageLogDto[]; hasMore: boolean }>(`/ai/logs${suffix ? `?${suffix}` : ""}`);
  },

  agents: () => api.get<{ agents: AiAgentSummaryDto[] }>("/ai/agents").then((data) => data.agents),
  // Recorte mínimo (id/nome/status) para o construtor de fluxos escolher um
  // agente sem precisar de `ai.agent.manage`/`ai.view_usage`.
  agentsDirectory: () =>
    api.get<{ agents: AiAgentDirectoryDto[] }>("/ai/agents/directory").then((data) => data.agents),
  agent: (id: string) => api.get<{ agent: AiAgentDto }>(`/ai/agents/${id}`).then((data) => data.agent),
  createAgent: (input: AiAgentInput) => api.post<{ agent: AiAgentDto }>("/ai/agents", input).then((data) => data.agent),
  /**
   * Devolve também quantos atendimentos em andamento a gravação encerrou —
   * passar a não atender um tipo de conversa tira a IA de quem já estava
   * sendo atendido, e a tela precisa dizer isso.
   */
  updateAgent: (id: string, input: AiAgentInput) =>
    api.patch<{ agent: AiAgentDto; stoppedSessions: number }>(`/ai/agents/${id}`, input),
  /**
   * Devolve o agente E quantos atendimentos em andamento o desligamento
   * encerrou — a tela promete que desativar encerra, então precisa poder
   * dizer quantos foram.
   */
  setAgentStatus: (id: string, status: AiAgentDto["status"]) =>
    api.post<{ agent: AiAgentDto; stoppedSessions: number }>(`/ai/agents/${id}/status`, { status }),
  duplicateAgent: (id: string) => api.post<{ agent: AiAgentDto }>(`/ai/agents/${id}/duplicate`).then((data) => data.agent),
  deleteAgent: (id: string) => api.delete<{ ok: true }>(`/ai/agents/${id}`),
  agentVersions: (id: string) =>
    api.get<{ versions: AiAgentVersionDto[] }>(`/ai/agents/${id}/versions`).then((data) => data.versions),
  // Conversas escolhidas (os grupos do piloto). Vale na hora, sem versão.
  agentConversations: (id: string) => api.get<AiAgentConversationsDto>(`/ai/agents/${id}/conversations`),
  agentConversationCandidates: (id: string, search: string, type: "group" | "individual" | "any") =>
    api
      .get<{ candidates: AiAgentConversationCandidateDto[] }>(
        `/ai/agents/${id}/conversation-candidates?${new URLSearchParams({ search, type }).toString()}`,
      )
      .then((data) => data.candidates),
  saveAgentConversations: (
    id: string,
    input: { onlySelectedConversations: boolean; conversationIds: string[]; anyHourConversationIds: string[] },
  ) =>
    api.put<AiAgentConversationsDto & { stoppedSessions: number }>(`/ai/agents/${id}/conversations`, input),
  testAgent: (id: string, input: AiTestRequestDto) =>
    api.post<{ result: AiTestResultDto }>(`/ai/agents/${id}/test`, input).then((data) => data.result),
  options: () =>
    api.get<{ users: UserDirectoryDto[]; supervisionGroups: Array<{ id: string; title: string; instanceName: string | null }> }>("/ai/options"),

  knowledge: () => api.get<{ sources: AiKnowledgeSourceDto[] }>("/ai/knowledge").then((data) => data.sources),
  createKnowledge: (input: AiKnowledgeInput) =>
    api.post<{ source: AiKnowledgeSourceDto }>("/ai/knowledge", input).then((data) => data.source),
  updateKnowledge: (id: string, input: Partial<AiKnowledgeInput>) =>
    api.patch<{ source: AiKnowledgeSourceDto }>(`/ai/knowledge/${id}`, input).then((data) => data.source),
  deleteKnowledge: (id: string) => api.delete<{ ok: true }>(`/ai/knowledge/${id}`),
  // "Corrigir resposta" na bolha da IA: a correção vira P/R na base do agente.
  correctionContext: (messageId: string) =>
    api.get<{ context: AiCorrectionContextDto }>(`/ai/messages/${messageId}/correction`).then((data) => data.context),
  saveCorrection: (messageId: string, input: { question: string; answer: string; active?: boolean }) =>
    api.put<{ correction: AiCorrectionDto }>(`/ai/messages/${messageId}/correction`, input).then((data) => data.correction),
  deleteCorrection: (messageId: string) => api.delete<{ ok: true }>(`/ai/messages/${messageId}/correction`),
  // As duas só extraem texto — nada é gravado até o Salvar de sempre.
  extractKnowledgeUrl: (url: string) => api.post<AiKnowledgeExtractionResult>("/ai/knowledge/extract-url", { url }),
  extractKnowledgeDocument: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return api.postForm<AiKnowledgeExtractionResult>("/ai/knowledge/extract-document", form);
  },

  automations: () => api.get<{ automations: AiAutomationDto[] }>("/ai/automations").then((data) => data.automations),
  createAutomation: (input: AiAutomationInput) =>
    api.post<{ automation: AiAutomationDto }>("/ai/automations", input).then((data) => data.automation),
  updateAutomation: (id: string, input: AiAutomationInput) =>
    api.patch<{ automation: AiAutomationDto; stoppedSessions: number }>(`/ai/automations/${id}`, input),
  deleteAutomation: (id: string) => api.delete<{ ok: true; stoppedSessions: number }>(`/ai/automations/${id}`),

  conversationSession: (conversationId: string) =>
    api.get<{ session: AiSessionDto | null }>(`/conversations/${conversationId}/ai`).then((data) => data.session),
  stopSession: (conversationId: string) =>
    api.post<{ session: AiSessionDto | null }>(`/conversations/${conversationId}/ai/stop`).then((data) => data.session),
  resumeSession: (conversationId: string) =>
    api.post<{ session: AiSessionDto | null }>(`/conversations/${conversationId}/ai/resume`).then((data) => data.session),
};

export interface NewContactInstance {
  id: string;
  name: string;
  phoneNumber: string | null;
  status: string;
  isBackup: boolean;
  departmentId: string | null;
}

export interface NewContactOptions {
  instances: NewContactInstance[];
  departments: Array<{ id: string; name: string }>;
  canTransfer: boolean;
  assignees: Array<{ id: string; name: string; role: string; status: string; hasAvatar: boolean }>;
  me: { id: string; name: string };
}

export interface NewContactStartResult {
  conversationId: string;
  created: boolean;
  archived: boolean;
}

/**
 * Iniciar conversa com um número que ainda não escreveu. A primeira
 * mensagem, quando a conversa é nova, sai por `messagesApi.send` — a mesma
 * rota do composer.
 */
export const newContactApi = {
  options: (query: { instanceId?: string; departmentId?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.instanceId) params.set("instanceId", query.instanceId);
    if (query.departmentId) params.set("departmentId", query.departmentId);
    const qs = params.toString();
    return api.get<NewContactOptions>(`/conversations/start-options${qs ? `?${qs}` : ""}`);
  },
  check: (phone: string, instanceId: string) =>
    api.post<{ hasWhatsApp: boolean | null; unchecked?: boolean }>("/conversations/start/check", {
      phone,
      instanceId,
    }),
  start: (body: {
    phone: string;
    instanceId: string;
    name?: string;
    saveName?: boolean;
    departmentId?: string | null;
    assigneeId?: string;
  }) => api.post<NewContactStartResult>("/conversations/start", body),
};

export const messagesApi = {
  send: (conversationId: string, input: SendMessageInput) =>
    api
      .post<{ message: MessageDto }>(`/conversations/${conversationId}/messages`, input)
      .then((data) => data.message),
  /**
   * Edita o texto (ou a legenda, em mídia) de uma mensagem já enviada. O
   * WhatsApp só aceita por alguns minutos — passado o prazo, a API recusa em
   * vez de gravar um texto que o cliente nunca vai ver.
   */
  edit: (messageId: string, content: string) =>
    api
      .patch<{ message: MessageDto }>(`/messages/${messageId}`, { content })
      .then((data) => data.message),
};

/**
 * Fixação (pin) — INTERNA ao AZVCHAT, nunca sai daqui em direção ao
 * WhatsApp. `replaceItemId` é o id do registro de fixação (não da mensagem
 * nem da nota) mais antigo, oferecido pela tela quando o limite de 3 já foi
 * atingido e a equipe escolhe substituir.
 */
export const pinnedItemsApi = {
  pinMessage: (messageId: string, replaceItemId?: string) =>
    api.post<{ items: PinnedItemDto[] }>(
      `/messages/${messageId}/pin`,
      replaceItemId ? { replaceItemId } : {},
    ),
  unpinMessage: (messageId: string) =>
    api.post<{ items: PinnedItemDto[] }>(`/messages/${messageId}/unpin`),
  pinNote: (conversationId: string, noteId: string, replaceItemId?: string) =>
    api.post<{ items: PinnedItemDto[] }>(
      `/conversations/${conversationId}/notes/${noteId}/pin`,
      replaceItemId ? { replaceItemId } : {},
    ),
  unpinNote: (conversationId: string, noteId: string) =>
    api.post<{ items: PinnedItemDto[] }>(
      `/conversations/${conversationId}/notes/${noteId}/unpin`,
    ),
};

/**
 * Cliente do Azevedo-OS visto pelo navegador: tudo passa pela API do
 * AZVCHAT, que é quem tem o token. Nenhuma chamada daqui sai para o
 * Azevedo-OS.
 *
 * Vincular e desvincular reusam `PATCH /conversations/:id/reference` — o
 * campo é o mesmo do código de cadastro manual, e dois caminhos de escrita
 * para o mesmo campo seria pedir para eles divergirem.
 */
export const azevedoOsApi = {
  /**
   * Valores dos dois seletores de característica do cliente (regime e folha).
   *
   * `facets` nulo com `unavailable` falso é integração desligada, e a tela
   * nem desenha os seletores; nulo com `unavailable` verdadeiro é o portal
   * mudo, e aí eles aparecem avisando. A rota nunca devolve erro justamente
   * para a Inbox abrir igual nos dois casos.
   */
  facets: () =>
    api.get<{ facets: AzevedoOsFacetsDto | null; unavailable: boolean }>(
      "/integrations/azevedo-os/company-facets",
    ),
  /**
   * Tipos de link de solicitação, para o menu de variáveis do cadastro de
   * resposta rápida. Mesmo contrato das facetas: `types` nulo com
   * `unavailable` falso é integração desligada (o bloco some do menu); com
   * `unavailable` verdadeiro, portal mudo (o bloco aparece avisando).
   */
  requestLinkTypes: () =>
    api.get<{ types: AzevedoOsRequestLinkType[] | null; unavailable: boolean }>(
      "/integrations/azevedo-os/request-link-types",
    ),
  /** Empresa vinculada; `null` quando a conversa não tem vínculo. */
  company: (conversationId: string) =>
    api
      .get<{ company: AzevedoOsCompanyDto | null }>(
        `/conversations/${conversationId}/external-company`,
      )
      .then((data) => data.company),
  /** A conversa vai junto: a API confere o acesso a ela antes de pesquisar. */
  search: (conversationId: string, search: string) =>
    api
      .get<{ companies: AzevedoOsCompanyDto[] }>(
        `/integrations/azevedo-os/companies?conversationId=${conversationId}&search=${encodeURIComponent(search)}`,
      )
      .then((data) => data.companies),
  link: (conversationId: string, companyId: string) =>
    api.patch<{ ok: boolean }>(`/conversations/${conversationId}/reference`, {
      externalReference: companyId,
      externalSource: AZEVEDO_OS_SOURCE,
    }),
  unlink: (conversationId: string) =>
    api.patch<{ ok: boolean }>(`/conversations/${conversationId}/reference`, {
      externalReference: null,
    }),
  /**
   * Verificação de saúde — só admin (a API recusa de novo com 403). Faz
   * uma consulta ao vivo no servidor, então não chame em loop nem a cada
   * tecla: é para o card de Configurações, sob clique de "Checar agora".
   */
  health: () =>
    api.get<{ health: AzevedoOsHealthDto }>("/integrations/azevedo-os/health").then((data) => data.health),
};

/**
 * Arquivamento de conversa: some da Inbox e deixa de contar nos números do
 * sistema, sem apagar nada. Responder não desarquiva — só o botão.
 */
export const conversationArchiveApi = {
  archive: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/archive`),
  unarchive: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/unarchive`),
};

/**
 * Leitura da conversa — POR USUÁRIO, sempre.
 *
 * `read` avança a marca de quem chamou até a última mensagem; `unread` recua
 * de propósito, para a pessoa reservar a conversa para depois. Nenhuma das
 * duas mexe no aviso de ninguém mais, e as outras abas desta mesma pessoa
 * são avisadas pelo evento `conversation:read`.
 */
export const conversationReadApi = {
  read: (conversationId: string) =>
    api.post<{ ok: boolean; unreadCount: number }>(`/conversations/${conversationId}/read`),
  unread: (conversationId: string) =>
    api.post<{ ok: boolean; unreadCount: number }>(`/conversations/${conversationId}/unread`),
};

/**
 * Conversa fixada no topo da lista — SÓ para quem fixa, como no WhatsApp
 * Web. As duas devolvem o mapa inteiro das fixadas desta pessoa, e as
 * outras abas dela recebem o mesmo mapa pelo evento `conversation:pins`.
 */
export const conversationPinApi = {
  pin: (conversationId: string) =>
    api.post<{ pinned: ConversationPinMap }>(`/conversations/${conversationId}/pin`),
  unpin: (conversationId: string) =>
    api.post<{ pinned: ConversationPinMap }>(`/conversations/${conversationId}/unpin`),
};

/**
 * Responsável da conversa. As três saídas do seletor num lugar só: uma
 * pessoa, o atendimento coletivo ("@todos") ou ninguém.
 *
 * Passar de @todos para uma pessoa não precisa de chamada extra — a API
 * desliga a marcação na própria atribuição, porque as duas nunca coexistem.
 */
export const conversationAssignmentApi = {
  /**
   * Quem pode receber ESTA conversa. A decisão é da API
   * (`conversationAssigneeWhere`, em `lib/access.ts`): a tela não monta
   * filtro de candidato por conta própria, senão a lista e a rota
   * divergiriam na primeira mudança de regra.
   *
   * `others` só vem para supervisor e admin — são os ativos que NÃO
   * enxergam a conversa, oferecidos com confirmação antes de gravar.
   */
  assignees: (conversationId: string) =>
    api.get<{
      users: UserDirectoryDto[];
      others: UserDirectoryDto[];
      canAssignBeyondReach: boolean;
    }>(`/conversations/${conversationId}/assignees`),
  assign: (conversationId: string, userId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/assign`, { userId }),
  assignAll: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/assign-all`),
  unassign: (conversationId: string) =>
    api.post<{ ok: boolean }>(`/conversations/${conversationId}/unassign`),
};

/**
 * Número de backup: marcação da instância e arquivamento em massa. Tudo de
 * supervisor para cima — a API recusa por conta própria quem chamar direto.
 */
export const instanceBackupApi = {
  setBackup: (instanceId: string, isBackup: boolean) =>
    api.patch<{ instance: unknown }>(`/whatsapp-instances/${instanceId}`, { isBackup }),
  /** Quantas conversas o arquivamento em massa alcançaria agora. */
  archivableCount: (instanceId: string) =>
    api
      .get<{ count: number }>(`/whatsapp-instances/${instanceId}/archivable-count`)
      .then((data) => data.count),
  archiveAll: (instanceId: string) =>
    api.post<{ archived: number }>(`/whatsapp-instances/${instanceId}/archive-all`),
};

/**
 * Filtros do dashboard. Valem para a tela inteira: os cards, o ranking e o
 * top de usuários respondem todos ao mesmo recorte.
 *
 * `from`/`to` são datas civis "AAAA-MM-DD" e só valem com `period=custom`.
 * `departmentId` e `assignedUserId` aceitam "none" para "sem departamento" e
 * "sem responsável".
 */
/**
 * Recorte do Dashboard. Cada filtro é uma LISTA, e os valores marcados dentro
 * dela somam (OU); filtros diferentes cruzam (E). O período é o único que
 * continua único: ele é um intervalo, não um conjunto.
 *
 * O tipo vive em `lib/dashboard-filters.ts`, junto da leitura e da gravação
 * no navegador — aqui só se monta a consulta.
 */
export const dashboardApi = {
  stats: (filters: DashboardFilters) => {
    const params = new URLSearchParams({ period: filters.period });
    if (filters.period === "custom" && filters.from && filters.to) {
      params.set("from", filters.from);
      params.set("to", filters.to);
    }
    // Parâmetro REPETIDO, e não separado por vírgula: é o formato que a Inbox
    // já usa e o que a API lê primeiro. Lista vazia não escreve nada, que é
    // o "todos" daquele filtro.
    const lista = (nome: string, valores: readonly string[]): void => {
      for (const valor of valores) params.append(nome, valor);
    };
    lista("instanceId", filters.instanceIds);
    lista("status", filters.statuses);
    lista("departmentId", filters.departmentIds);
    lista("assignedUserId", filters.assignedUserIds);
    return api.get<DashboardStatsDto>(`/dashboard/stats?${params.toString()}`);
  },
};

/**
 * Parâmetros de atendimento da organização. A leitura é liberada para todo
 * mundo (o dashboard depende dela); a gravação exige supervisor e é barrada
 * pela API mesmo que alguém chame direto.
 */
/**
 * Tela de Permissões. O CATÁLOGO não vem da API: a tela o importa de
 * `@azvchat/shared`, que é a fonte única dos rótulos, das áreas e dos
 * padrões. Daqui vem só o que a organização gravou por cima.
 */
export const permissionsApi = {
  list: () =>
    api
      .get<{ overrides: RolePermissionOverrideDto[] }>("/permissions")
      .then((data) => data.overrides),
  save: (entries: Array<{ role: ConfigurableRole; action: PermissionAction; allowed: boolean }>) =>
    api
      .put<{ overrides: RolePermissionOverrideDto[] }>("/permissions", { entries })
      .then((data) => data.overrides),
};

/**
 * Relatório de atendimentos e o drill-down de cada célula.
 *
 * O painel lateral NÃO tem rota própria: ele reusa `GET /conversations` com
 * os mesmos filtros da Inbox, e o predicado de cada célula sai de
 * `lib/report-slice.ts` no servidor. Uma listagem só é o que garante que o
 * painel nunca mostre conversa que a pessoa não veria na Inbox.
 */
export const reportsApi = {
  agents: (from: string, to: string, filters: ReportFilters) =>
    api.get<AgentReportDto>(`/reports/agents?${reportParams(from, to, filters).toString()}`),
  /**
   * As conversas que formam uma célula. `slice` traz o recorte já traduzido
   * para os filtros que a lista entende — status mais token de atendimento,
   * ou o intervalo de concluídas.
   */
  sliceConversations: (
    slice: ReportSliceQuery,
    filters: ReportFilters,
    offset: number,
    limit: number,
  ) => {
    const params = new URLSearchParams();
    // Os MESMOS filtros da barra vão junto: sem eles o painel listaria o
    // recorte inteiro e o número da célula pararia de bater com a lista.
    // `departmentId` aqui é o que CRUZA, e não o `dept:` de `assignment`.
    for (const id of filters.departmentId) params.append("departmentId", id);
    for (const id of filters.instanceId) params.append("instanceId", id);
    // `archived` NÃO é mandado: o padrão da rota já é "não arquivadas", e o
    // parâmetro é lido com `z.coerce.boolean()` — a string "false" viraria
    // `true` e o painel listaria justamente o contrário do que a célula
    // conta, que ignora arquivada dos dois lados.
    // O relatório não conta departamento interno; o painel também não pode
    // listá-lo, senão a célula diz "4" e a lista mostra 5.
    params.set("excludeInternal", "true");
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    // Concluídas NÃO leva token de atendimento: a coluna conta quem CONCLUIU
    // no período, e a conversa pode ter mudado de mão (ou ficado sem dono)
    // depois disso. Filtrar pelo responsável de agora devolveria menos
    // conversas do que a célula mostra.
    if (slice.assignment) params.set("assignment", slice.assignment);
    // Concluídas é do PERÍODO e mede o evento de conclusão, então não filtra
    // status: a conversa concluída e reaberta continua sendo trabalho fechado
    // dentro das datas. Os três status de fila, ao contrário, são de agora.
    if (slice.status) params.set("status", slice.status);
    if (slice.resolvedBy) {
      params.set("resolvedBy", slice.resolvedBy);
      params.set("resolvedFrom", slice.resolvedFrom);
      params.set("resolvedTo", slice.resolvedTo);
    }
    return api.get<{ conversations: ConversationDto[]; total: number }>(
      `/conversations?${params.toString()}`,
    );
  },
};

/** Os filtros da barra do relatório, do jeito que as duas rotas os leem. */
export interface ReportFilters {
  /** Ids de departamento; `FILTER_NONE` é "sem departamento". */
  departmentId: string[];
  /** Ids de conexão (o chip de WhatsApp). */
  instanceId: string[];
}

/**
 * Parâmetro REPETIDO, e não separado por vírgula: é o formato que a Inbox e
 * o Dashboard já usam. Lista vazia não escreve nada, que é o "todos".
 */
function reportParams(from: string, to: string, filters: ReportFilters): URLSearchParams {
  const params = new URLSearchParams({ from, to });
  for (const id of filters.departmentId) params.append("departmentId", id);
  for (const id of filters.instanceId) params.append("instanceId", id);
  return params;
}

/** O recorte de uma célula, já no vocabulário de `GET /conversations`. */
export type ReportSliceQuery =
  | { assignment: string; status: ConversationStatus; resolvedBy?: undefined }
  | {
      assignment?: undefined;
      status?: undefined;
      resolvedBy: string;
      resolvedFrom: string;
      resolvedTo: string;
    };

export const attendanceSettingsApi = {
  get: () =>
    api
      .get<{ settings: AttendanceSettings }>("/attendance-settings")
      .then((data) => data.settings),
  save: (input: AttendanceSettings) =>
    api
      .put<{ settings: AttendanceSettings }>("/attendance-settings", input)
      .then((data) => data.settings),
};

export interface AutomationFlowUpdateInput {
  name?: string;
  description?: string | null;
  triggerType?: AutomationTriggerType;
  triggerConfig?: Record<string, unknown> | null;
  whatsappInstanceId?: string | null;
  departmentId?: string | null;
  priority?: number;
  cooldownMinutes?: number;
  scheduleMode?: ScheduleMode;
  draftGraph?: AutomationGraph;
}

/**
 * Onde o fluxo mora. `departmentId: null` é GERAL e `whatsappInstanceId:
 * null` é todos os números — os dois pedem a chave de alcance geral.
 */
export interface AutomationFlowScopeInput {
  departmentId: string | null;
  whatsappInstanceId: string | null;
}

/** Construtor de fluxos, templates e histórico de execução — ver `modules/automation`. */
export const automationApi = {
  /** `departmentId` só estreita o que a pessoa já vê; `none` = os gerais. */
  listFlows: (filters: { departmentId?: string } = {}) =>
    api
      .get<{ flows: AutomationFlowSummaryDto[] }>(
        `/automation-flows${filters.departmentId ? `?departmentId=${encodeURIComponent(filters.departmentId)}` : ""}`,
      )
      .then((data) => data.flows),
  createFlow: (
    input: AutomationFlowScopeInput & { name: string; description?: string; triggerType?: AutomationTriggerType; templateKey?: string },
  ) =>
    api.post<{ flow: AutomationFlowDetailDto }>("/automation-flows", input).then((data) => data.flow),
  getFlow: (id: string) =>
    api.get<{ flow: AutomationFlowDetailDto }>(`/automation-flows/${id}`).then((data) => data.flow),
  updateFlow: (id: string, input: AutomationFlowUpdateInput) =>
    api.patch<{ flow: AutomationFlowDetailDto }>(`/automation-flows/${id}`, input).then((data) => data.flow),
  validateFlow: (id: string) =>
    api.get<{ problems: AutomationFlowProblemDto[] }>(`/automation-flows/${id}/validate`).then((data) => data.problems),
  publishFlow: (id: string) =>
    api.post<{ flow: AutomationFlowDetailDto }>(`/automation-flows/${id}/publish`).then((data) => data.flow),
  activateFlow: (id: string) =>
    api.post<{ flow: AutomationFlowDetailDto }>(`/automation-flows/${id}/activate`).then((data) => data.flow),
  /**
   * Devolve o fluxo E quantos atendimentos em andamento o desligamento
   * encerrou — a tela promete que desligar para o fluxo, então precisa poder
   * dizer quantos foram.
   */
  deactivateFlow: (id: string) =>
    api.post<{ flow: AutomationFlowDetailDto; stoppedExecutions: number }>(`/automation-flows/${id}/deactivate`),
  duplicateFlow: (id: string) =>
    api.post<{ flow: AutomationFlowDetailDto }>(`/automation-flows/${id}/duplicate`).then((data) => data.flow),
  deleteFlow: (id: string) => api.delete<{ ok: boolean; stoppedExecutions: number }>(`/automation-flows/${id}`),
  listTemplates: () =>
    api.get<{ templates: AutomationTemplateSummaryDto[] }>("/automation-templates").then((data) => data.templates),
  useTemplate: (key: string, scope: AutomationFlowScopeInput) =>
    api.post<{ flow: AutomationFlowDetailDto }>(`/automation-templates/${key}/use`, scope).then((data) => data.flow),
  listExecutions: (filters: { flowId?: string; conversationId?: string; status?: string } = {}) => {
    const params = new URLSearchParams();
    if (filters.flowId) params.set("flowId", filters.flowId);
    if (filters.conversationId) params.set("conversationId", filters.conversationId);
    if (filters.status) params.set("status", filters.status);
    const query = params.toString();
    return api
      .get<{ executions: AutomationExecutionSummaryDto[] }>(`/automation-executions${query ? `?${query}` : ""}`)
      .then((data) => data.executions);
  },
  getExecution: (id: string) =>
    api.get<{ execution: AutomationExecutionDetailDto }>(`/automation-executions/${id}`).then((data) => data.execution),
};

/**
 * URL autenticável de mídia — a rota exige o header Authorization e token por
 * query não é aceito, então um `src`/`href` apontando direto para a API nunca
 * funcionaria: o binário vem por fetch autenticado e vira blob temporário.
 * Quem consome é responsável por revogar a URL criada (`URL.revokeObjectURL`),
 * senão a memória cresce a cada mídia aberta ao longo do dia.
 */
export async function fetchMediaBlobUrl(messageId: string): Promise<string> {
  return fetchAuthedBlobUrl(`/messages/${messageId}/media`);
}

/**
 * Áudio da mensagem já convertido para MP3 pela API — o formato padrão do
 * download da bolha de áudio. Mesma rota e mesmo caminho autenticado da mídia
 * original: o que muda é só o `format`.
 */
export async function fetchAudioMp3BlobUrl(messageId: string): Promise<string> {
  return fetchAuthedBlobUrl(`/messages/${messageId}/media?format=mp3`);
}

/**
 * Baixa um binário AUTENTICADO (com o Bearer) e devolve um blob URL temporário.
 * Base do `fetchMediaBlobUrl` e usado também pela gravação de chamada — a rota
 * exige o header, então nada de apontar `src` direto para a API.
 */
export async function fetchAuthedBlobUrl(path: string): Promise<string> {
  const token = getToken();
  const response = await fetch(`${API_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  // Sessão vencida no meio da ação segue o mesmo caminho do client: limpa o
  // token e vai para o login, em vez de virar um "falha ao carregar" mudo.
  if (response.status === 401) return handleUnauthorized(response);
  if (!response.ok) throw new ApiError("Falha ao carregar mídia", response.status);
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

/**
 * Fotos de perfil aparecem em várias telas ao mesmo tempo (lista, cabeçalho,
 * painel). O cache evita baixar a mesma imagem repetidas vezes.
 */
const avatarCache = new Map<string, Promise<string>>();

function fetchAvatar(cacheKey: string, path: string): Promise<string> {
  const cached = avatarCache.get(cacheKey);
  if (cached) return cached;
  const token = getToken();
  const promise = fetch(`${API_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
    .then(async (response) => {
      if (!response.ok) throw new ApiError("Sem foto de perfil", response.status);
      return URL.createObjectURL(await response.blob());
    })
    .catch((err) => {
      avatarCache.delete(cacheKey);
      throw err;
    });
  avatarCache.set(cacheKey, promise);
  return promise;
}

export function fetchConversationAvatarUrl(conversationId: string): Promise<string> {
  return fetchAvatar(`conv:${conversationId}`, `/conversations/${conversationId}/avatar`);
}

export function fetchParticipantAvatarUrl(participantId: string): Promise<string> {
  return fetchAvatar(`part:${participantId}`, `/group-participants/${participantId}/avatar`);
}

/** Foto de perfil interna do usuário do sistema (não é a do WhatsApp). */
export function fetchUserAvatarUrl(userId: string): Promise<string> {
  return fetchAvatar(`user:${userId}`, `/users/${userId}/avatar`);
}

/** Descarta o cache da foto de um usuário (após troca ou remoção). */
export function invalidateUserAvatar(userId: string): void {
  avatarCache.delete(`user:${userId}`);
}

/** Descarta o cache de uma foto (após atualização manual). */
export function invalidateConversationAvatar(conversationId: string): void {
  avatarCache.delete(`conv:${conversationId}`);
}

// ============================================================
// CRM
// ============================================================

/**
 * Filtros do quadro e da tabela. Listas viajam como parâmetro REPETIDO
 * (?assignedUserId=a&assignedUserId=b), igual ao resto do sistema: os valores
 * marcados somam entre si e os filtros diferentes cruzam.
 */
export interface CrmFilters {
  pipelineId?: string;
  search?: string;
  assignedUserId?: string[];
  departmentId?: string[];
  tagId?: string[];
  origin?: string[];
  productId?: string[];
  overdueActivity?: boolean;
  status?: string[];
  offset?: number;
}

function crmParams(filters: CrmFilters): string {
  const params = new URLSearchParams();
  if (filters.pipelineId) params.set("pipelineId", filters.pipelineId);
  if (filters.search) params.set("search", filters.search);
  for (const value of filters.assignedUserId ?? []) params.append("assignedUserId", value);
  for (const value of filters.departmentId ?? []) params.append("departmentId", value);
  for (const value of filters.tagId ?? []) params.append("tagId", value);
  for (const value of filters.origin ?? []) params.append("origin", value);
  for (const value of filters.productId ?? []) params.append("productId", value);
  for (const value of filters.status ?? []) params.append("status", value);
  if (filters.overdueActivity) params.set("overdueActivity", "true");
  if (filters.offset != null) params.set("offset", String(filters.offset));
  return params.toString();
}

export interface CrmOpportunityInput {
  pipelineId: string;
  stageId?: string | null;
  title?: string;
  conversationId?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  assignedUserId?: string | null;
  departmentId?: string | null;
  productId?: string | null;
  value?: number | null;
  discount?: number | null;
  probability?: number | null;
  expectedCloseDate?: string | null;
  origin?: string | null;
  notes?: string | null;
  tagIds?: string[];
}

/**
 * Módulos do escritório (hoje, o CRM). Leitura para qualquer sessão — é ela
 * que decide o menu; gravação só para admin, e a API recusa de novo.
 */
export const organizationApi = {
  features: () =>
    api.get<{ features: OrganizationFeaturesDto }>("/organization/features").then((d) => d.features),
  crmImpact: () =>
    api.get<{ pendingFollowUps: number; openOpportunities: number }>(
      "/organization/features/crm-impact",
    ),
  setCrm: (crm: boolean) =>
    api.patch<{ features: OrganizationFeaturesDto; followUpsCancelados: number }>(
      "/organization/features",
      { crm },
    ),
};

/**
 * Estado do servidor, só para o administrador (a API recusa os demais). Hoje
 * só o disco: é a faixa de disco cheio (`components/system/disk-alert.tsx`).
 */
export const systemApi = {
  disk: () => api.get<DiskStatusDto>("/system/disk"),
};

export const crmApi = {
  // Funis e etapas para o bloco "Enviar para funil (CRM)" do construtor de
  // fluxos: basta `automation.manage`, e o CRM desligado volta como
  // `enabled: false` em vez de erro.
  pipelinesDirectory: () => api.get<CrmPipelineDirectoryResponse>("/crm/pipelines/directory"),
  pipelines: () =>
    api.get<{ pipelines: CrmPipelineDto[] }>("/crm/pipelines").then((data) => data.pipelines),
  createPipeline: (input: {
    name: string;
    description?: string | null;
    color?: string;
    isGeneral: boolean;
    departmentIds: string[];
    autoCreateTagId?: string | null;
    assignmentMode?: string;
    assignmentFixedUserId?: string | null;
    assigneeIds?: string[];
  }) => api.post<{ pipeline: CrmPipelineDto }>("/crm/pipelines", input).then((d) => d.pipeline),
  updatePipeline: (
    id: string,
    input: Partial<{
      name: string;
      description: string | null;
      color: string;
      isActive: boolean;
      isDefault: boolean;
      autoCreateTagId: string | null;
      assignmentMode: string;
      assignmentFixedUserId: string | null;
      assigneeIds: string[];
      isGeneral: boolean;
      departmentIds: string[];
    }>,
  ) => api.patch<{ pipeline: CrmPipelineDto }>(`/crm/pipelines/${id}`, input).then((d) => d.pipeline),
  removePipeline: (id: string) => api.delete<{ ok: boolean }>(`/crm/pipelines/${id}`),

  createStage: (
    pipelineId: string,
    input: {
      name: string;
      color?: string;
      probability?: number;
      type?: string;
      slaDays?: number | null;
      actions?: unknown[];
    },
  ) =>
    api
      .post<{ stage: CrmStageDto }>(`/crm/pipelines/${pipelineId}/stages`, input)
      .then((d) => d.stage),
  updateStage: (
    id: string,
    input: Partial<{
      name: string;
      color: string;
      probability: number;
      type: string;
      slaDays: number | null;
      actions: unknown[];
    }>,
  ) => api.patch<{ stage: CrmStageDto }>(`/crm/stages/${id}`, input).then((d) => d.stage),
  reorderStages: (pipelineId: string, stageIds: string[]) =>
    api.post<{ ok: boolean }>(`/crm/pipelines/${pipelineId}/stages/reorder`, { stageIds }),
  /** `moveToStageId` é obrigatório quando a etapa ainda tem cards. */
  removeStage: (id: string, moveToStageId?: string) =>
    api.delete<{ ok: boolean }>(
      `/crm/stages/${id}${moveToStageId ? `?moveToStageId=${moveToStageId}` : ""}`,
    ),

  board: (filters: CrmFilters) => api.get<CrmBoardDto>(`/crm/board?${crmParams(filters)}`),
  list: (filters: CrmFilters) =>
    api.get<{ total: number; opportunities: CrmOpportunityDto[] }>(
      `/crm/opportunities?${crmParams(filters)}`,
    ),
  get: (id: string) => api.get<CrmOpportunityDetailDto>(`/crm/opportunities/${id}`),
  history: (id: string) =>
    api.get<{ events: CrmEventDto[] }>(`/crm/opportunities/${id}/history`).then((d) => d.events),
  create: (input: CrmOpportunityInput) =>
    api.post<{ opportunity: CrmOpportunityDto; duplicated: boolean }>("/crm/opportunities", input),
  update: (id: string, input: Partial<Omit<CrmOpportunityInput, "pipelineId">>) =>
    api
      .patch<{ opportunity: CrmOpportunityDto }>(`/crm/opportunities/${id}`, input)
      .then((d) => d.opportunity),
  /**
   * Arrastar o card. `fromStageId` é a etapa que a TELA acredita ser a atual:
   * o servidor recusa com 409 se o banco discordar, e a tela se corrige em vez
   * de gravar por cima do que o colega acabou de fazer.
   */
  move: (
    id: string,
    input: {
      stageId: string;
      fromStageId?: string | null;
      beforeId?: string | null;
      afterId?: string | null;
      lossReasonId?: string | null;
      lossNote?: string | null;
      closedValue?: number | null;
    },
  ) =>
    api
      .post<{ opportunity: CrmOpportunityDto }>(`/crm/opportunities/${id}/move`, input)
      .then((d) => d.opportunity),
  win: (id: string, closedValue?: number | null) =>
    api
      .post<{ opportunity: CrmOpportunityDto }>(`/crm/opportunities/${id}/win`, { closedValue })
      .then((d) => d.opportunity),
  lose: (id: string, lossReasonId: string, lossNote?: string | null) =>
    api
      .post<{ opportunity: CrmOpportunityDto }>(`/crm/opportunities/${id}/lose`, {
        lossReasonId,
        lossNote,
      })
      .then((d) => d.opportunity),
  reopen: (id: string, stageId?: string | null) =>
    api
      .post<{ opportunity: CrmOpportunityDto }>(`/crm/opportunities/${id}/reopen`, { stageId })
      .then((d) => d.opportunity),
  addTag: (id: string, tagId: string) =>
    api.post<{ ok: boolean }>(`/crm/opportunities/${id}/tags/${tagId}`),
  removeTag: (id: string, tagId: string) =>
    api.delete<{ ok: boolean }>(`/crm/opportunities/${id}/tags/${tagId}`),

  activities: (params: {
    range?: string;
    mine?: boolean;
    assignedUserId?: string;
    opportunityId?: string;
  }) => {
    const search = new URLSearchParams();
    if (params.range) search.set("range", params.range);
    if (params.mine) search.set("mine", "true");
    if (params.assignedUserId) search.set("assignedUserId", params.assignedUserId);
    if (params.opportunityId) search.set("opportunityId", params.opportunityId);
    return api.get<{ activities: CrmActivityDto[]; overdueCount: number }>(
      `/crm/activities?${search.toString()}`,
    );
  },
  createActivity: (
    opportunityId: string,
    input: {
      type?: string;
      title: string;
      description?: string | null;
      assignedUserId?: string | null;
      dueAt: string;
      priority?: string;
    },
  ) =>
    api
      .post<{ activity: CrmActivityDto }>(
        `/crm/opportunities/${opportunityId}/activities`,
        input,
      )
      .then((d) => d.activity),
  updateActivity: (
    id: string,
    input: Partial<{
      type: string;
      title: string;
      description: string | null;
      assignedUserId: string | null;
      dueAt: string;
      priority: string;
      status: string;
    }>,
  ) => api.patch<{ activity: CrmActivityDto }>(`/crm/activities/${id}`, input).then((d) => d.activity),

  /** O que o painel de contexto da conversa mostra: os cards deste cliente. */
  byConversation: (conversationId: string) =>
    api
      .get<{ opportunities: CrmOpportunityDto[] }>(`/conversations/${conversationId}/crm`)
      .then((d) => d.opportunities),

  settings: () =>
    api.get<{ products: CrmProductDto[]; lossReasons: CrmLossReasonDto[] }>("/crm/settings"),
  createProduct: (input: { name: string; defaultValue?: number | null }) =>
    api.post<{ product: CrmProductDto }>("/crm/products", input).then((d) => d.product),
  updateProduct: (id: string, input: Partial<{ name: string; defaultValue: number | null; active: boolean }>) =>
    api.patch<{ product: CrmProductDto }>(`/crm/products/${id}`, input).then((d) => d.product),
  createLossReason: (name: string) =>
    api.post<{ lossReason: CrmLossReasonDto }>("/crm/loss-reasons", { name }).then((d) => d.lossReason),
  updateLossReason: (id: string, input: Partial<{ name: string; active: boolean }>) =>
    api.patch<{ lossReason: CrmLossReasonDto }>(`/crm/loss-reasons/${id}`, input).then((d) => d.lossReason),

  reports: (params: { pipelineId?: string; from?: string; to?: string }) => {
    const search = new URLSearchParams();
    if (params.pipelineId) search.set("pipelineId", params.pipelineId);
    if (params.from) search.set("from", params.from);
    if (params.to) search.set("to", params.to);
    return api.get<CrmReportDto>(`/crm/reports?${search.toString()}`);
  },
};

/**
 * QUALITY — avaliação do atendimento pela IA.
 *
 * Todas as rotas são de ADMINISTRADOR e respondem 404 para qualquer outro
 * papel: o atendente não descobre nem que o módulo existe. Nada aqui faz
 * `fetch` solto — é o client único da casa, como todo o resto.
 */
/**
 * A busca de conversas que a Inbox já usa. Ela existe aqui para o seletor de
 * conversas do Quality reaproveitá-la em vez de nascer com uma busca própria,
 * que divergiria da que a equipe conhece.
 */
export const searchApi = {
  query: (q: string, limit = 20) =>
    api.get<{ conversations: ConversationDto[] }>(
      `/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
};

/** Reclamações do agente revisor. Fora da lista do módulo, tudo é 404. */
export const complaintsApi = {
  access: () => api.get<{ access: ComplaintAccessDto }>("/complaints/access").then((d) => d.access),
  list: (query: { area: ComplaintArea; from: string; to: string; test?: boolean }) =>
    api.get<{ complaints: ComplaintDto[]; summary: ComplaintSummaryDto }>(
      `/complaints?${new URLSearchParams({
        area: query.area,
        from: query.from,
        to: query.to,
        test: String(query.test ?? false),
      }).toString()}`,
    ),
  review: (
    id: string,
    input: Partial<Pick<ComplaintDto, "reviewStatus" | "reviewNote" | "severity" | "situation" | "area">>,
  ) => api.post<{ complaint: ComplaintDto }>(`/complaints/${id}/review`, input).then((d) => d.complaint),
  settings: () =>
    api.get<{
      settings: ComplaintSettingsDto;
      options: ComplaintSettingsOptionsDto;
      exposure: ComplaintExposureDto[];
    }>("/complaints/settings"),
  saveSettings: (input: ComplaintSettingsDto) =>
    api.put<{ settings: ComplaintSettingsDto }>("/complaints/settings", input).then((d) => d.settings),
  previewReport: (input: { area: ComplaintArea; date: string; test: boolean }) =>
    api.post<{ text: string }>("/complaints/report-preview", input).then((d) => d.text),
  runs: () => api.get<{ runs: ComplaintRunDto[] }>("/complaints/runs").then((d) => d.runs),
  startTest: (input: { from: string; to: string }) =>
    api.post<{ run: ComplaintRunDto }>("/complaints/runs", input).then((d) => d.run),
};

export const qualityApi = {
  availability: () =>
    api.get<{ availability: QualityAvailabilityDto }>("/quality/availability").then((d) => d.availability),
  settings: () => api.get<{ settings: QualitySettingsDto }>("/quality/settings").then((d) => d.settings),
  saveSettings: (input: Omit<QualitySettingsDto, "updatedAt">) =>
    api.put<{ settings: QualitySettingsDto }>("/quality/settings", input).then((d) => d.settings),

  runs: (limit = 30) =>
    api.get<{ runs: QualityRunDto[] }>(`/quality/runs?limit=${limit}`).then((d) => d.runs),
  run: (id: string) => api.get<{ run: QualityRunDetailDto }>(`/quality/runs/${id}`).then((d) => d.run),
  start: (input: { conversationIds: string[]; from: string; to: string }) =>
    api.post<{ run: QualityRunDto }>("/quality/runs", input).then((d) => d.run),
  transcripts: (runId: string, itemId: string) =>
    api
      .get<{ transcripts: QualityTranscriptDto[] }>(`/quality/runs/${runId}/items/${itemId}/transcripts`)
      .then((d) => d.transcripts),

  evaluations: (
    query: {
      userId?: string;
      /** `none` é "sem departamento", nunca a ausência do filtro. */
      departmentId?: string;
      subject?: QualitySubject;
      from?: string;
      to?: string;
      minScore?: number;
      maxScore?: number;
      includeDiscarded?: boolean;
    } = {},
  ) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") search.set(key, String(value));
    }
    const suffix = search.toString();
    return api
      .get<{ evaluations: QualityEvaluationDto[] }>(`/quality/evaluations${suffix ? `?${suffix}` : ""}`)
      .then((d) => d.evaluations);
  },
  discard: (id: string, comment?: string) =>
    api
      .post<{ evaluation: QualityEvaluationDto }>(`/quality/evaluations/${id}/discard`, { comment })
      .then((d) => d.evaluation),
  restore: (id: string) =>
    api.post<{ evaluation: QualityEvaluationDto }>(`/quality/evaluations/${id}/restore`).then((d) => d.evaluation),
  comment: (id: string, comment: string) =>
    api
      .patch<{ evaluation: QualityEvaluationDto }>(`/quality/evaluations/${id}/comment`, { comment })
      .then((d) => d.evaluation),

  agents: (query: { from?: string; to?: string; departmentId?: string } = {}) => {
    const suffix = buscaQuality(query);
    return api
      .get<{ agents: QualityAgentSummaryDto[] }>(`/quality/agents${suffix}`)
      .then((d) => d.agents);
  },

  /** A leitura por setor, com a linha do escritório inteiro junto. */
  departments: (query: { from?: string; to?: string } = {}) =>
    api.get<{
      departments: QualityDepartmentSummaryDto[];
      overall: QualityAggregateDto;
    }>(`/quality/departments${buscaQuality(query)}`),

  /**
   * As conversas que ENTRARIAM numa análise do setor no período — as que têm
   * mensagem de atendente ali dentro, que é a condição que o analisador aplica.
   * Só lista; quem dispara continua sendo `runs.create`.
   */
  candidates: (query: {
    from: string;
    to: string;
    departmentId?: string;
    instanceId?: string[];
    userId?: string;
    onlyOverdue?: boolean;
    limit?: number;
  }) => {
    const search = new URLSearchParams();
    search.set("from", query.from);
    search.set("to", query.to);
    if (query.departmentId) search.set("departmentId", query.departmentId);
    // Parâmetro REPETIDO, como a Inbox e o Dashboard já fazem.
    for (const id of query.instanceId ?? []) search.append("instanceId", id);
    if (query.userId) search.set("userId", query.userId);
    if (query.onlyOverdue) search.set("onlyOverdue", "true");
    if (query.limit) search.set("limit", String(query.limit));
    return api.get<{
      conversations: ConversationDto[];
      total: number;
      omitted: number;
      limit: number;
    }>(`/quality/candidates?${search.toString()}`);
  },
};

/** Monta a query das leituras do Quality, que compartilham período e setor. */
function buscaQuality(query: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") search.set(key, value);
  }
  const suffix = search.toString();
  return suffix ? `?${suffix}` : "";
}

export interface BroadcastOptionsDto {
  instances: { id: string; name: string; status: string }[];
  pipelines: { id: string; name: string; stages: { id: string; name: string }[] }[];
  tags: { id: string; name: string; color: string | null }[];
}

export interface BroadcastCampaignInput {
  name: string;
  audienceId: string;
  whatsappInstanceId: string;
  message: string;
  messageVariants?: string[];
  scheduledFor?: string | null;
  minIntervalSeconds: number;
  maxIntervalSeconds: number;
  dailyLimit?: number | null;
  respectBusinessHours: boolean;
  crmMode: string;
  crmPipelineId?: string | null;
  crmStageId?: string | null;
  tagId?: string | null;
}

/**
 * DISPAROS EM MASSA. A prévia e a importação da planilha são as duas únicas
 * chamadas do módulo que sobem arquivo — e o arquivo sobe DUAS vezes, uma em
 * cada passo, de propósito: guardar a planilha no servidor entre a prévia e a
 * confirmação criaria um arquivo temporário com telefone de cliente esperando
 * alguém lembrar de apagar.
 */
export const broadcastApi = {
  options: () => api.get<BroadcastOptionsDto>("/broadcast/options"),

  audiences: {
    list: () =>
      api.get<{ audiences: BroadcastAudienceDto[] }>("/broadcast/audiences").then((d) => d.audiences),
    get: (id: string) =>
      api.get<{ audience: BroadcastAudienceDto; contacts: BroadcastContactDto[] }>(
        `/broadcast/audiences/${id}`,
      ),
    create: (input: { name: string; description?: string | null }) =>
      api
        .post<{ audience: BroadcastAudienceDto }>("/broadcast/audiences", input)
        .then((d) => d.audience),
    update: (id: string, input: { name?: string; description?: string | null }) =>
      api
        .patch<{ audience: BroadcastAudienceDto }>(`/broadcast/audiences/${id}`, input)
        .then((d) => d.audience),
    remove: (id: string) => api.delete<{ ok: true }>(`/broadcast/audiences/${id}`),
    addContacts: (
      id: string,
      contacts: { phone: string; name?: string | null; company?: string | null }[],
    ) =>
      api
        .post<{ result: BroadcastImportResultDto }>(`/broadcast/audiences/${id}/contacts`, {
          contacts,
        })
        .then((d) => d.result),
    removeContact: (contactId: string) =>
      api.delete<{ ok: true }>(`/broadcast/contacts/${contactId}`),
    previewImport: (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return api
        .postForm<{ preview: BroadcastImportPreviewDto }>("/broadcast/import/preview", form)
        .then((d) => d.preview);
    },
    import: (
      id: string,
      file: File,
      mapping: { phoneColumn: string; nameColumn?: string; companyColumn?: string; extraColumns: string[] },
    ) => {
      const form = new FormData();
      // Os campos vêm ANTES do arquivo: o @fastify/multipart entrega os
      // campos já lidos em `file.fields` só quando eles chegam primeiro no
      // corpo — invertido, o mapeamento chegaria vazio na rota.
      form.append("phoneColumn", mapping.phoneColumn);
      if (mapping.nameColumn) form.append("nameColumn", mapping.nameColumn);
      if (mapping.companyColumn) form.append("companyColumn", mapping.companyColumn);
      if (mapping.extraColumns.length > 0) {
        form.append("extraColumns", mapping.extraColumns.join("\n"));
      }
      form.append("file", file);
      return api
        .postForm<{ result: BroadcastImportResultDto }>(`/broadcast/audiences/${id}/import`, form)
        .then((d) => d.result);
    },
    /** O modelo .xlsx para preencher — rota autenticada, então vem como blob. */
    templateBlobUrl: () => fetchAuthedBlobUrl("/broadcast/import/template"),
  },

  optOuts: {
    list: () =>
      api.get<{ optOuts: BroadcastOptOutDto[] }>("/broadcast/opt-outs").then((d) => d.optOuts),
    add: (phone: string) =>
      api.post<{ optOut: BroadcastOptOutDto | null }>("/broadcast/opt-outs", { phone }),
    remove: (id: string) => api.delete<{ ok: true }>(`/broadcast/opt-outs/${id}`),
  },

  campaigns: {
    list: () =>
      api.get<{ campaigns: BroadcastCampaignDto[] }>("/broadcast/campaigns").then((d) => d.campaigns),
    get: (id: string) =>
      api.get<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}`).then((d) => d.campaign),
    create: (input: BroadcastCampaignInput) =>
      api
        .post<{ campaign: BroadcastCampaignDto }>("/broadcast/campaigns", input)
        .then((d) => d.campaign),
    update: (id: string, input: Partial<BroadcastCampaignInput>) =>
      api
        .patch<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}`, input)
        .then((d) => d.campaign),
    remove: (id: string) => api.delete<{ ok: true }>(`/broadcast/campaigns/${id}`),
    /** Cópia em RASCUNHO — é o "editar" de campanha que já saiu do rascunho. */
    duplicate: (id: string) =>
      api
        .post<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/duplicate`)
        .then((d) => d.campaign),
    start: (id: string) =>
      api.post<{
        campaign: BroadcastCampaignDto;
        queued: number;
        skippedOptOut: number;
        skippedInvalid: number;
      }>(`/broadcast/campaigns/${id}/start`),
    pause: (id: string) =>
      api
        .post<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/pause`)
        .then((d) => d.campaign),
    resume: (id: string) =>
      api
        .post<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/resume`)
        .then((d) => d.campaign),
    cancel: (id: string) =>
      api
        .post<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/cancel`)
        .then((d) => d.campaign),
    testSend: (id: string, phone: string) =>
      api.post<{ sent: boolean; content: string }>(`/broadcast/campaigns/${id}/test-send`, { phone }),
    /**
     * Anexo da campanha: imagem ou a gravação do microfone. A API converte a
     * voz uma vez aqui, no upload — falha de conversão volta como 422 nesta
     * chamada, e não no meio do disparo.
     */
    uploadMedia: (id: string, file: File) => {
      const form = new FormData();
      form.append("file", file);
      return api
        .postForm<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/media`, form)
        .then((d) => d.campaign);
    },
    removeMedia: (id: string) =>
      api
        .delete<{ campaign: BroadcastCampaignDto }>(`/broadcast/campaigns/${id}/media`)
        .then((d) => d.campaign),
    /** O arquivo do anexo, autenticado — nada de `src` apontando para a API. */
    mediaBlobUrl: (id: string) => fetchAuthedBlobUrl(`/broadcast/campaigns/${id}/media`),
    deliveries: (id: string, params: { status?: BroadcastDeliveryStatus; cursor?: string } = {}) => {
      const search = new URLSearchParams();
      if (params.status) search.set("status", params.status);
      if (params.cursor) search.set("cursor", params.cursor);
      const query = search.toString();
      return api.get<{ deliveries: BroadcastDeliveryDto[]; nextCursor: string | null }>(
        `/broadcast/campaigns/${id}/deliveries${query ? `?${query}` : ""}`,
      );
    },
  },
};
