import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma, type Message } from "@azvchat/database";
import {
  AI_CORRECTION_ANSWER_MAX_CHARS,
  AI_CORRECTION_QUESTION_MAX_CHARS,
  RealtimeEvents,
  aiCorrectionContent,
  aiCorrectionTitle,
  isAiMessage,
  parseAiCorrectionContent,
  readAiAttachmentInsight,
  readAiCorrection,
  withAiCorrection,
  type AiCorrectionContextDto,
  type AiCorrectionDto,
  type AiCorrectionMarker,
} from "@azvchat/shared";
import { findAccessibleConversation } from "../../lib/conversation-access.js";
import { AppError, NotFoundError } from "../../lib/errors.js";
import { requireAnyPermission } from "../../lib/permissions.js";
import { serializeMessage } from "../../lib/serialize.js";
import { conversationAudience } from "../../realtime/socket.js";
import type { AppDeps } from "../../types.js";

/**
 * "Corrigir resposta": a equipe treina a IA de dentro da conversa.
 *
 * A bolha de uma mensagem enviada pela IA ganha o item "Corrigir resposta".
 * Quem corrige escreve a resposta certa, e ela vira uma pergunta e resposta
 * (fonte `faq`) na base do AGENTE QUE RESPONDEU — o mesmo caminho de busca de
 * qualquer outra fonte, sem tratamento especial no motor. Três decisões:
 *
 *   1. a correção nunca toca no que o cliente recebeu: nada sai pelo WhatsApp,
 *      a mensagem continua com o texto original, e só muda o que a IA
 *      responde da próxima vez;
 *   2. uma resposta corrigida tem UMA correção (`correctedMessageId` único):
 *      corrigir de novo edita a mesma fonte, em vez de deixar duas versões
 *      brigando na busca;
 *   3. a chave é `ai.knowledge.manage` (ou `ai.agent.manage`), e a conversa
 *      precisa estar no alcance de quem corrige, pela régua de sempre de
 *      `access.ts` — a chave dá a AÇÃO, nunca abre conversa de fora.
 *
 * A marca "corrigida por Fulano em tal dia" mora no `metadata` da mensagem e
 * viaja pelo `message:updated`, sem evento novo; a verdade é a fonte.
 */

const idParams = z.object({ id: z.string().uuid() });

const correctionSchema = z.object({
  question: z.string().trim().min(3).max(AI_CORRECTION_QUESTION_MAX_CHARS),
  answer: z.string().trim().min(2).max(AI_CORRECTION_ANSWER_MAX_CHARS),
  active: z.boolean().default(true),
});

/** Quantas mensagens antes da resposta procurar a pergunta do cliente. */
const SUGGESTION_LOOKBACK = 12;
/** Teto de mensagens do cliente juntadas na pergunta sugerida. */
const SUGGESTION_MAX_INBOUND = 4;

/** O texto de uma mensagem do cliente: o digitado, ou o que a IA leu do anexo. */
function messageText(message: Pick<Message, "content" | "metadata">): string {
  const typed = message.content?.trim();
  if (typed) return typed;
  return readAiAttachmentInsight(message.metadata)?.text?.trim() ?? "";
}

/**
 * A pergunta a que a IA estava respondendo: as mensagens do cliente logo
 * antes da resposta, na ordem em que chegaram. Pula as outras mensagens da IA
 * do mesmo turno (texto + arquivo) e para na primeira mensagem nossa que não
 * é da IA, que já é outra conversa. É só sugestão: quem corrige edita.
 */
export function suggestCorrectionQuestion(
  previous: Array<Pick<Message, "direction" | "content" | "metadata" | "deletedAt">>,
): string {
  const collected: string[] = [];
  for (const message of previous) {
    if (message.deletedAt) continue;
    if (message.direction === "outbound") {
      if (collected.length === 0 && isAiMessage(message.metadata)) continue;
      break;
    }
    const text = messageText(message);
    if (text) collected.push(text);
    if (collected.length >= SUGGESTION_MAX_INBOUND) break;
  }
  return collected.reverse().join("\n").slice(0, AI_CORRECTION_QUESTION_MAX_CHARS);
}

function serializeCorrection(source: {
  id: string;
  content: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
  createdBy: { id: string; name: string } | null;
}): AiCorrectionDto {
  const { question, answer } = parseAiCorrectionContent(source.content);
  return {
    sourceId: source.id,
    question,
    answer,
    active: source.active,
    createdBy: source.createdBy ? { id: source.createdBy.id, name: source.createdBy.name } : null,
    createdAt: source.createdAt.toISOString(),
    updatedAt: source.updatedAt.toISOString(),
  };
}

/** Grava (ou tira) a marca na mensagem e avisa quem está com a conversa aberta. */
async function writeMarker(
  deps: AppDeps,
  message: Message,
  marker: AiCorrectionMarker | null,
): Promise<void> {
  const conversation = await deps.prisma.conversation.findFirst({
    where: { id: message.conversationId },
    select: { organizationId: true, whatsappInstanceId: true, departmentId: true, assignedUserId: true },
  });
  const updated = await deps.prisma.message.update({
    where: { id: message.id },
    data: { metadata: withAiCorrection(message.metadata, marker) as Prisma.InputJsonValue },
    include: { reactions: true },
  });
  if (!conversation) return;
  try {
    deps.io
      .to(conversationAudience(conversation.organizationId, conversation))
      .emit(RealtimeEvents.MessageUpdated, serializeMessage(updated));
  } catch (err) {
    // Aviso de tela não desfaz a correção gravada.
    deps.logger.warn({ event: "ai_correction_emit_failed", messageId: message.id, err }, "ai_correction_emit_failed");
  }
}

/** Fonte que era correção foi excluída pela base: a bolha deixa de dizer "corrigida". */
export async function clearCorrectionMarker(deps: AppDeps, messageId: string): Promise<void> {
  const message = await deps.prisma.message.findFirst({ where: { id: messageId } });
  if (!message || !readAiCorrection(message.metadata)) return;
  await writeMarker(deps, message, null);
}

export async function aiCorrectionRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const { prisma } = deps;
  const guard = requireAnyPermission(deps, ["ai.knowledge.manage", "ai.agent.manage"]);

  /** A mensagem da IA, dentro do alcance de quem pede. Fora dele, 404. */
  async function findAiMessage(id: string, user: Parameters<typeof findAccessibleConversation>[1]): Promise<Message> {
    const message = await prisma.message.findFirst({ where: { id, organizationId: user.organizationId } });
    if (!message) throw new NotFoundError("Mensagem");
    await findAccessibleConversation(prisma, user, message.conversationId).catch(() => {
      throw new NotFoundError("Mensagem");
    });
    if (message.direction !== "outbound" || !isAiMessage(message.metadata)) {
      throw new AppError("Só dá para corrigir uma resposta enviada pela IA.", 422, "ai_correction_not_ai_message");
    }
    return message;
  }

  async function loadCorrection(messageId: string, organizationId: string) {
    return prisma.aiKnowledgeSource.findFirst({
      where: { correctedMessageId: messageId, organizationId },
      include: { createdBy: { select: { id: true, name: true } } },
    });
  }

  app.get("/ai/messages/:id/correction", { preHandler: guard }, async (request) => {
    const { id } = idParams.parse(request.params);
    const message = await findAiMessage(id, request.user);
    const metadata = message.metadata as unknown as { aiAgentId?: string };
    const [agent, previous, correction] = await Promise.all([
      metadata.aiAgentId
        ? prisma.aiAgent.findFirst({
            where: { id: metadata.aiAgentId, organizationId: request.user.organizationId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      prisma.message.findMany({
        where: { conversationId: message.conversationId, timestamp: { lt: message.timestamp } },
        orderBy: { timestamp: "desc" },
        take: SUGGESTION_LOOKBACK,
        select: { direction: true, content: true, metadata: true, deletedAt: true },
      }),
      loadCorrection(id, request.user.organizationId),
    ]);
    const context: AiCorrectionContextDto = {
      messageId: id,
      agent,
      aiAnswer: message.content ?? "",
      suggestedQuestion: suggestCorrectionQuestion(previous),
      correction: correction ? serializeCorrection(correction) : null,
    };
    return { context };
  });

  app.put("/ai/messages/:id/correction", { preHandler: guard }, async (request) => {
    const { id } = idParams.parse(request.params);
    const body = correctionSchema.parse(request.body);
    const message = await findAiMessage(id, request.user);
    const organizationId = request.user.organizationId;
    const agentId = (message.metadata as unknown as { aiAgentId?: string }).aiAgentId;
    const agent = agentId
      ? await prisma.aiAgent.findFirst({ where: { id: agentId, organizationId }, select: { id: true } })
      : null;
    if (!agent) {
      // Sem o agente, a correção não teria quem a usasse: viraria fonte solta
      // que ninguém consulta, e a pessoa acharia que treinou a IA.
      throw new AppError(
        "O agente que mandou esta resposta foi excluído. Cadastre o conteúdo na base de conhecimento e escolha o agente.",
        409,
        "ai_correction_agent_missing",
      );
    }

    const data = {
      title: aiCorrectionTitle(body.question),
      content: aiCorrectionContent(body.question, body.answer),
      active: body.active,
    };
    const existing = await loadCorrection(id, organizationId);
    let sourceId: string;
    let created = false;
    if (existing) {
      await prisma.aiKnowledgeSource.update({ where: { id: existing.id }, data });
      sourceId = existing.id;
    } else {
      try {
        const source = await prisma.aiKnowledgeSource.create({
          data: { organizationId, kind: "faq", ...data, correctedMessageId: id, createdById: request.user.sub },
        });
        sourceId = source.id;
        created = true;
      } catch (err) {
        // Duas pessoas corrigindo a mesma resposta no mesmo instante: quem
        // perde a corrida grava por cima da que acabou de nascer.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
        const winner = await loadCorrection(id, organizationId);
        if (!winner) throw err;
        await prisma.aiKnowledgeSource.update({ where: { id: winner.id }, data });
        sourceId = winner.id;
      }
    }

    // O agente que respondeu passa a consultar a correção. Só ESTE vínculo é
    // criado: os demais agentes da fonte (escolhidos depois, na base) ficam.
    const linked = await prisma.aiAgentKnowledgeSource.findFirst({ where: { agentId: agent.id, sourceId } });
    if (!linked) await prisma.aiAgentKnowledgeSource.create({ data: { agentId: agent.id, sourceId } });

    await writeMarker(deps, message, {
      sourceId,
      byUserId: request.user.sub,
      byName: request.user.name,
      at: new Date().toISOString(),
    });
    deps.audit.record({
      organizationId,
      userId: request.user.sub,
      action: created ? "ai.correction_created" : "ai.correction_updated",
      entityType: "AiKnowledgeSource",
      entityId: sourceId,
      metadata: { messageId: id, conversationId: message.conversationId, agentId: agent.id },
    });
    const saved = await loadCorrection(id, organizationId);
    if (!saved) throw new NotFoundError("Correção");
    return { correction: serializeCorrection(saved) };
  });

  app.delete("/ai/messages/:id/correction", { preHandler: guard }, async (request) => {
    const { id } = idParams.parse(request.params);
    const message = await findAiMessage(id, request.user);
    const existing = await loadCorrection(id, request.user.organizationId);
    if (existing) await prisma.aiKnowledgeSource.delete({ where: { id: existing.id } });
    await writeMarker(deps, message, null);
    if (existing) {
      deps.audit.record({
        organizationId: request.user.organizationId,
        userId: request.user.sub,
        action: "ai.correction_deleted",
        entityType: "AiKnowledgeSource",
        entityId: existing.id,
        metadata: { messageId: id, conversationId: message.conversationId },
      });
    }
    return { ok: true };
  });
}
