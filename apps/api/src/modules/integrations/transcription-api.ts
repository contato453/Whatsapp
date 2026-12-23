import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Prisma } from "@azvchat/database";
import {
  AI_TRANSCRIPTION_LIMITS,
  aiAttachmentCanRetry,
  estimateTranscriptionCostMicros,
  readAiAttachmentInsightOf,
} from "@azvchat/shared";
import { AppError, ForbiddenError } from "../../lib/errors.js";
import type { AppDeps } from "../../types.js";
import {
  ensureAttachmentInsights,
  readDurationSeconds,
  resolveTranscriptionModel,
} from "../../services/ai/attachments.js";
import { loadAiBalance } from "../../services/ai/balance.js";
import { loadAiSettings, loadBudgetState } from "../../services/ai/budget.js";
import { resolveCredentials } from "../../services/ai/credentials.js";
import { dateParam, periodWhere, readApiRouteOptions, recordAccess } from "./read-api.js";

/**
 * Transcrição de áudios ANTIGOS, pedida por chave de máquina.
 *
 * O sistema só transcreve o áudio que uma IA vai ler (atendimento, Maya,
 * Quality). Quem estuda o atendimento por fora precisava do resto: mais da
 * metade do que o cliente reclama por voz não aparecia em relatório nenhum.
 *
 * Mora fora de `read-api.ts` de propósito: lá nada gasta e nada escreve. Aqui
 * se gasta o crédito da IA, então são três travas, todas do lado do servidor:
 * 1. a chave precisa da marca `canTranscribe`, que nasce desligada;
 * 2. o saldo estimado tem PISO. O mesmo crédito atende o cliente pela IA, e
 *    um estudo não pode deixar o atendimento sem saldo;
 * 3. o orçamento mensal bloqueado recusa, como em todo uso de IA da casa.
 *
 * Quem transcreve é `ensureAttachmentInsights`, a mesma do atendimento: o
 * texto fica em `Message.metadata.audioTranscript`, a segunda leitura não paga
 * de novo e o consumo entra como `transcription`. O interruptor
 * `AiSettings.transcribeAudio` é da IA de ATENDIMENTO e não vale aqui, pelo
 * mesmo motivo do Quality e da Maya.
 */

/** Saldo que a transcrição em lote nunca invade, em dólar. */
export const TRANSCRIPTION_BALANCE_FLOOR_USD = 0.5;
/** Áudios por chamada: cabe em um pedido HTTP sem estourar tempo de proxy. */
const MAX_MESSAGES_PER_CALL = 10;
const MICROS_PER_USD = 1_000_000;

const listQuerySchema = z.object({
  from: dateParam.optional(),
  to: dateParam.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(500),
});

const bodySchema = z.object({
  messageIds: z.array(z.string().uuid()).min(1).max(MAX_MESSAGES_PER_CALL),
  /** Piso MAIOR que o do servidor, se quem chama quiser mais folga. */
  minBalanceUsd: z.number().min(0).max(1000).optional(),
});

export function registerTranscriptionApiRoutes(app: FastifyInstance, deps: AppDeps): void {
  const routeOptions = readApiRouteOptions(deps);

  // Inventário: quais áudios existem, quanto duram e quais já têm texto. É
  // leitura pura, e é o que permite dizer o preço ANTES de gastar.
  app.get("/integrations/read/audios", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const query = listQuerySchema.parse(request.query);
    const period = periodWhere(query.from, query.to);
    const where: Prisma.MessageWhereInput = {
      type: "audio",
      deletedAt: null,
      conversation: { is: { organizationId: key.organizationId } },
      ...(period ? { timestamp: period } : {}),
    };
    const [total, rows, settings] = await Promise.all([
      deps.prisma.message.count({ where }),
      deps.prisma.message.findMany({
        where,
        orderBy: [{ timestamp: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          conversationId: true,
          timestamp: true,
          direction: true,
          mediaUrl: true,
          metadata: true,
        },
      }),
      loadAiSettings(deps.prisma, key.organizationId),
    ]);
    const model = resolveTranscriptionModel(settings.transcriptionModel);
    const perMinuteMicros = estimateTranscriptionCostMicros(model, 60);
    recordAccess(deps, request, "audios", {
      from: query.from?.toISOString() ?? null,
      to: query.to?.toISOString() ?? null,
      page: query.page,
      returned: rows.length,
    });
    return {
      total,
      page: query.page,
      limit: query.limit,
      model,
      usdPerMinute: perMinuteMicros == null ? null : perMinuteMicros / MICROS_PER_USD,
      maxSeconds: AI_TRANSCRIPTION_LIMITS.maxSeconds,
      audios: rows.map((row) => ({
        messageId: row.id,
        conversationId: row.conversationId,
        timestamp: row.timestamp,
        direction: row.direction,
        durationSeconds: readDurationSeconds(row.metadata),
        hasFile: row.mediaUrl != null,
        status: readAiAttachmentInsightOf("audio", row.metadata)?.status ?? "none",
      })),
    };
  });

  app.post("/integrations/transcriptions", routeOptions, async (request) => {
    const key = request.readApiKey!;
    if (!key.canTranscribe) throw new ForbiddenError("Esta chave não pode pedir transcrição");
    const body = bodySchema.parse(request.body);
    const organizationId = key.organizationId;

    const credentials = await resolveCredentials(deps.prisma, deps.aiCipher, deps.logger, organizationId);
    if (!credentials) throw new AppError("A IA não está configurada", 409, "ai_not_configured");
    const settings = await loadAiSettings(deps.prisma, organizationId);
    const budget = await loadBudgetState(deps.prisma, organizationId, settings);
    if (budget.blocked) throw new AppError("O orçamento mensal da IA está bloqueado", 409, "ai_budget_blocked");

    const model = resolveTranscriptionModel(settings.transcriptionModel);
    // Modelo sem preço cadastrado furaria o piso sem ninguém ver.
    if (estimateTranscriptionCostMicros(model, 60) == null) {
      throw new AppError("O modelo de transcrição não tem preço cadastrado", 409, "ai_model_unpriced");
    }
    const floorMicros =
      Math.max(TRANSCRIPTION_BALANCE_FLOOR_USD, body.minBalanceUsd ?? 0) * MICROS_PER_USD;
    const { balanceMicros } = await loadAiBalance(deps.prisma, organizationId);
    // Sem saldo informado não há como respeitar o piso: recusa em vez de gastar
    // no escuro.
    if (balanceMicros == null) {
      throw new AppError("Informe o saldo da IA antes de transcrever em lote", 409, "ai_balance_unknown");
    }

    // Só áudio, só desta organização: id de fora some da resposta em silêncio.
    const messages = await deps.prisma.message.findMany({
      where: {
        id: { in: [...new Set(body.messageIds)] },
        type: "audio",
        deletedAt: null,
        conversation: { is: { organizationId } },
      },
      orderBy: [{ timestamp: "asc" }, { id: "asc" }],
      include: { conversation: true },
    });

    let remainingMicros = balanceMicros;
    let spentMicros = 0;
    let stoppedByBalance = false;
    const results: Array<{
      messageId: string;
      conversationId: string;
      status: string;
      text: string | null;
      durationSeconds: number | null;
    }> = [];
    for (const message of messages) {
      const duration = readDurationSeconds(message.metadata);
      const existing = readAiAttachmentInsightOf("audio", message.metadata);
      // Sem duração conhecida reserva-se o teto: o piso vale mais que a pressa.
      const costMicros =
        estimateTranscriptionCostMicros(model, duration ?? AI_TRANSCRIPTION_LIMITS.maxSeconds) ?? 0;
      const willPay = !existing || aiAttachmentCanRetry(existing);
      if (willPay && remainingMicros - costMicros < floorMicros) {
        stoppedByBalance = true;
        break;
      }
      const { conversation, ...readable } = message;
      const [read] = await ensureAttachmentInsights(
        { prisma: deps.prisma, io: deps.io, logger: deps.logger, media: deps.storage },
        {
          organizationId,
          conversation,
          credentials,
          timeoutMs: settings.timeoutMs,
          sessionId: null,
          agent: null,
          pricingOverrides: settings.pricingOverrides,
          audio: { enabled: true, model },
          image: { enabled: false, model: credentials.defaultModel },
          document: { enabled: false },
        },
        [readable],
      );
      const insight = readAiAttachmentInsightOf("audio", read?.metadata);
      if (willPay && (insight?.status === "ok" || insight?.status === "empty")) {
        remainingMicros -= costMicros;
        spentMicros += costMicros;
      }
      results.push({
        messageId: message.id,
        conversationId: message.conversationId,
        status: insight?.status ?? "none",
        text: insight?.status === "ok" ? insight.text : null,
        durationSeconds: duration,
      });
    }

    recordAccess(deps, request, "transcriptions", {
      requested: body.messageIds.length,
      processed: results.length,
      stoppedByBalance,
    });
    return {
      results,
      stoppedByBalance,
      estimatedSpentUsd: spentMicros / MICROS_PER_USD,
      estimatedBalanceUsd: remainingMicros / MICROS_PER_USD,
    };
  });
}
