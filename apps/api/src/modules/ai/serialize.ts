import type {
  AiAgent,
  AiAgentVersion,
  AiAutomation,
  AiKnowledgeSource,
  AiProviderConfig,
  AiUsageLog,
  Department,
} from "@azvchat/database";
import {
  currentAiModel,
  aiModelRetiresOn,
  isAiModelRetired,
  aiModelInfo,
  isAiProviderKind,
  type AiAgentDto,
  type AiAgentStatus,
  type AiAgentSummaryDto,
  type AiAgentVersionDto,
  type AiAutomationDto,
  type AiKnowledgeSourceDto,
  type AiModelDto,
  type AiProviderDto,
  type AiProviderKind,
  type AiUsageLogDto,
} from "@azvchat/shared";
import { parseStoredAgentConfig } from "../../services/ai/config-schema.js";

/**
 * Serializadores do módulo de IA. A regra do resto do sistema vale
 * dobrada aqui: a chave do provedor NUNCA sai — nem cifrada. Só o `hint`.
 */

export function serializeAiProvider(
  kind: AiProviderKind,
  config: AiProviderConfig | null,
): AiProviderDto {
  return {
    provider: kind,
    status: config?.apiKeyEncrypted ? config.status : "not_connected",
    apiKeyHint: config?.apiKeyEncrypted ? config.apiKeyHint : null,
    defaultModel: config?.defaultModel ?? null,
    lastTestedAt: config?.lastTestedAt?.toISOString() ?? null,
    lastTestError: config?.lastTestError ?? null,
    modelsFetchedAt: config?.modelsFetchedAt?.toISOString() ?? null,
    updatedAt: config?.updatedAt.toISOString() ?? null,
  };
}

/** Lista do provedor (ids) enriquecida com o catálogo local (rótulo, finalidade, preço). */
export function serializeModels(ids: string[] | null): AiModelDto[] {
  const known = new Map<string, AiModelDto>();
  for (const id of ids ?? []) {
    // A lista fica horas em cache: o modelo desligado hoje ainda pode estar nela.
    if (isAiModelRetired(id)) continue;
    const info = aiModelInfo(id);
    const retiresOn = aiModelRetiresOn(id);
    known.set(id, {
      id,
      label: info?.label ?? id,
      purpose: info?.purpose ?? "Modelo disponível na sua conta (sem descrição no catálogo local)",
      inputPerMillion: info?.inputPerMillion ?? null,
      outputPerMillion: info?.outputPerMillion ?? null,
      recommended: info?.recommended ?? false,
      ...(retiresOn ? { retiresOn } : {}),
      fromProvider: true,
    });
  }
  return [...known.values()].sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.id.localeCompare(b.id));
}

type AgentWithRelations = AiAgent & {
  departments?: Array<{ department: Department }>;
  knowledgeSources?: Array<{ sourceId: string }>;
  _count?: { sessions: number; selectedConversations?: number };
};

export function serializeAiAgentSummary(
  agent: AgentWithRelations,
  extras: { costMicros: number; defaultModel: string | null },
): AiAgentSummaryDto {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    status: agent.status as AiAgentStatus,
    isGeneral: agent.isGeneral,
    departments: (agent.departments ?? []).map((link) => ({
      id: link.department.id,
      name: link.department.name,
      color: link.department.color,
    })),
    provider: "openai",
    model: currentAiModel(agent.model ?? extras.defaultModel),
    version: agent.currentVersion,
    sessionsCount: agent._count?.sessions ?? 0,
    costMicros: extras.costMicros,
    knowledgeSourceIds: (agent.knowledgeSources ?? []).map((link) => link.sourceId),
    onlySelectedConversations: agent.onlySelectedConversations ?? false,
    selectedConversationsCount: agent._count?.selectedConversations ?? 0,
    updatedAt: agent.updatedAt.toISOString(),
    createdAt: agent.createdAt.toISOString(),
  };
}

export function serializeAiAgent(
  agent: AgentWithRelations,
  extras: { costMicros: number; defaultModel: string | null },
): AiAgentDto {
  const config = parseStoredAgentConfig(agent.config);
  // As colunas com FK são a verdade do destino de transferência (o banco as
  // zera quando o alvo some); o JSON só carrega a cópia.
  config.handoff.departmentId = agent.handoffDepartmentId;
  config.handoff.assigneeUserId = agent.handoffAssigneeId;
  return { ...serializeAiAgentSummary(agent, extras), config };
}

export function serializeAiAgentVersion(
  version: AiAgentVersion & { createdBy?: { id: string; name: string } | null },
): AiAgentVersionDto {
  return {
    id: version.id,
    version: version.version,
    model: version.model,
    createdBy: version.createdBy ?? null,
    createdAt: version.createdAt.toISOString(),
  };
}

/** O `include` de toda leitura de fonte — a lista e a resposta de gravar. */
export const AI_KNOWLEDGE_INCLUDE = {
  agents: { select: { agentId: true } },
  createdBy: { select: { id: true, name: true } },
  correctedMessage: { select: { conversationId: true } },
} as const;

export function serializeAiKnowledgeSource(
  source: AiKnowledgeSource & {
    agents?: Array<{ agentId: string }>;
    createdBy?: { id: string; name: string } | null;
    correctedMessage?: { conversationId: string } | null;
  },
): AiKnowledgeSourceDto {
  const agentIds = (source.agents ?? []).map((link) => link.agentId);
  return {
    id: source.id,
    title: source.title,
    kind: source.kind,
    content: source.content,
    sourceRef: source.sourceRef,
    active: source.active,
    agentsCount: agentIds.length,
    agentIds,
    correctedMessageId: source.correctedMessageId ?? null,
    correctedConversationId: source.correctedMessage?.conversationId ?? null,
    createdBy: source.createdBy ? { id: source.createdBy.id, name: source.createdBy.name } : null,
    updatedAt: source.updatedAt.toISOString(),
  };
}

export function serializeAiAutomation(
  automation: AiAutomation & { agent: { name: string; status: string }; _count?: { sessions: number } },
  viewer: { canEdit: boolean },
): AiAutomationDto {
  return {
    id: automation.id,
    name: automation.name,
    active: automation.active,
    agentId: automation.agentId,
    agentName: automation.agent.name,
    agentStatus: automation.agent.status as AiAgentStatus,
    whatsappInstanceId: automation.whatsappInstanceId,
    departmentId: automation.departmentId,
    onlyWithoutDepartment: automation.onlyWithoutDepartment,
    onlyUnassigned: automation.onlyUnassigned,
    onlyNewConversations: automation.onlyNewConversations,
    resolvedTagId: automation.resolvedTagId,
    priority: automation.priority,
    sessionsCount: automation._count?.sessions ?? 0,
    canEdit: viewer.canEdit,
    createdAt: automation.createdAt.toISOString(),
  };
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

export function serializeAiUsageLog(
  log: AiUsageLog & { conversation?: { title: string; customTitle: string | null } | null },
): AiUsageLogDto {
  return {
    id: log.id,
    createdAt: log.createdAt.toISOString(),
    kind: log.kind,
    outcome: log.outcome,
    agentId: log.agentId,
    agentName: log.agentName,
    conversationId: log.conversationId,
    conversationTitle: log.conversation ? (log.conversation.customTitle || log.conversation.title) : null,
    sessionId: log.sessionId,
    provider: isAiProviderKind(log.provider) ? log.provider : "openai",
    model: log.model,
    inputTokens: log.inputTokens,
    outputTokens: log.outputTokens,
    costMicros: log.costMicros,
    durationMs: log.durationMs,
    toolsRequested: stringList(log.toolsRequested),
    toolsExecuted: stringList(log.toolsExecuted),
    toolsBlocked: stringList(log.toolsBlocked),
    handoffReason: log.handoffReason,
    errorCode: log.errorCode,
  };
}
