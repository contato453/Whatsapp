import { complaintInclude, serializeComplaint } from "../../lib/complaints/serialize.js";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Prisma, ReadApiKey } from "@azvchat/database";
import { readAiAttachmentInsightOf, readQuotedSnapshot } from "@azvchat/shared";
import { NotFoundError, UnauthorizedError } from "../../lib/errors.js";
import { resolveConversationPersonNames } from "../../lib/person-profile.js";
import type { AppDeps } from "../../types.js";
import { loadAiBalance } from "../../services/ai/balance.js";

/**
 * API de LEITURA por chave de máquina (`ReadApiKey`).
 *
 * Existe para um sistema de fora estudar o atendimento (o canal do Claude que
 * monta o perfil de uma atendente, e depois o supervisor de relacionamento)
 * sem abrir a porta do Postgres para a internet e sem usar o login de uma
 * pessoa. Três regras que não podem cair:
 *
 * 1. **Nada aqui escreve em dado de atendimento.** Só GET, e o único UPDATE é
 *    o contador de uso da própria chave. Ler não marca conversa como lida,
 *    não dispara automação e não pede transcrição (transcrever é chamada
 *    PAGA; áudio sem transcrição sai como tal). Quem transcreve é outra rota,
 *    em `transcription-api.ts`, atrás de uma marca própria na chave.
 * 2. **A chave é separada do `IntegrationToken`.** Aquele ENVIA, amarrado a um
 *    número; este LÊ a organização inteira. Uma tabela só deixaria um erro de
 *    configuração transformar leitura em envio, ou o contrário.
 * 3. **Cada acesso vai para o `AuditLog`** (`read_api.accessed`), com a rota e
 *    os filtros, nunca com conteúdo de mensagem.
 *
 * O alcance é a ORGANIZAÇÃO da chave, sem `access.ts`: não há pessoa logada,
 * então não há recorte de número ou departamento a aplicar. Quem tem a chave
 * enxerga o que o admin enxerga — por isso ela é criada só por migration e
 * revogada só por `active = false` no banco.
 */

declare module "fastify" {
  interface FastifyRequest {
    readApiKey?: ReadApiKey;
  }
}

const KEY_PREFIX = "azvr_";

export function hashReadApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

/**
 * Sem chave, chave desconhecida e chave revogada respondem 401, sem dizer qual.
 * A busca é pelo índice do hash; a comparação final é em tempo constante, para
 * a resposta não variar com quantos caracteres do hash bateram.
 */
export function authenticateReadApiKey(deps: AppDeps) {
  return async (request: FastifyRequest): Promise<void> => {
    const provided = bearer(request);
    if (!provided.startsWith(KEY_PREFIX)) throw new UnauthorizedError();
    const computed = hashReadApiKey(provided);
    const key = await deps.prisma.readApiKey.findUnique({ where: { tokenHash: computed } });
    if (!key || !key.active) throw new UnauthorizedError();
    const expected = Buffer.from(key.tokenHash, "hex");
    const actual = Buffer.from(computed, "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new UnauthorizedError();
    }
    request.readApiKey = key;
  };
}

/** Teto de requisições por minuto, por chave. */
const READ_API_RATE_LIMIT_PER_MINUTE = 120;

export const dateParam = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "Data inválida (use ISO 8601)")
  .transform((value) => new Date(value));

const conversationsQuerySchema = z.object({
  /** O atendente. Sem ele, todas as conversas do período. */
  userId: z.string().uuid().optional(),
  /**
   * Como o atendente se liga à conversa: `sent` = mandou mensagem no período
   * (o que serve para estudar como a pessoa escreve), `assigned` = é o
   * responsável hoje, `any` = qualquer dos dois.
   */
  match: z.enum(["sent", "assigned", "any"]).default("any"),
  from: dateParam.optional(),
  to: dateParam.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const messagesQuerySchema = z.object({
  from: dateParam.optional(),
  to: dateParam.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export function periodWhere(from?: Date, to?: Date): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  return { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
}

type AuthorKind = "atendente" | "contato" | "sistema";

export function recordAccess(
  deps: AppDeps,
  request: FastifyRequest,
  route: string,
  metadata: Record<string, unknown>,
): void {
  const key = request.readApiKey;
  if (!key) return;
  deps.audit.record({
    organizationId: key.organizationId,
    action: "read_api.accessed",
    entityType: "read_api_key",
    entityId: key.id,
    metadata: { route, ...metadata },
    ip: request.ip,
  });
  // Contador de uso da chave: o único UPDATE desta API. Falhar aqui não pode
  // derrubar a leitura.
  void deps.prisma.readApiKey
    .update({
      where: { id: key.id },
      data: { lastUsedAt: new Date(), usageCount: { increment: 1 } },
    })
    .catch((err: unknown) => {
      request.log.warn({ event: "read_api_usage_update_failed", error: String(err) });
    });
}

/** Autenticação e teto por chave, iguais em toda rota de `ReadApiKey`. */
export function readApiRouteOptions(deps: AppDeps) {
  return {
    preHandler: authenticateReadApiKey(deps),
    config: {
      rateLimit: {
        max: READ_API_RATE_LIMIT_PER_MINUTE,
        timeWindow: "1 minute",
        keyGenerator: (request: FastifyRequest) => {
          const provided = bearer(request);
          return provided ? `rak:${hashReadApiKey(provided)}` : (request.ip ?? "rak:anon");
        },
      },
    },
  };
}

export function registerReadApiRoutes(app: FastifyInstance, deps: AppDeps): void {
  const routeOptions = readApiRouteOptions(deps);

  // As reclamações que o agente revisor registrou. Existe para conferir o TESTE
  // dele contra o relatório feito à mão, sem copiar caso a caso da tela.
  app.get("/integrations/read/complaints", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const query = z
      .object({ test: z.enum(["true", "false"]).default("false"), from: dateParam.optional(), to: dateParam.optional() })
      .parse(request.query);
    const rows = await deps.prisma.complaint.findMany({
      where: {
        organizationId: key.organizationId,
        isTest: query.test === "true",
        occurredAt: periodWhere(query.from, query.to),
      },
      include: complaintInclude,
      orderBy: { occurredAt: "asc" },
      take: 2_000,
    });
    recordAccess(deps, request, "complaints", { test: query.test, returned: rows.length });
    return { complaints: rows.map((row) => ({ ...serializeComplaint(row), messageId: row.messageId })) };
  });

  // Quem é quem: sem isto não dá para achar o id da atendente pelo nome.
  // Só o diretório (nome, papel, status) — e-mail e acessos ficam de fora.
  app.get("/integrations/read/users", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const users = await deps.prisma.user.findMany({
      where: { organizationId: key.organizationId },
      select: { id: true, name: true, role: true, status: true },
      orderBy: { name: "asc" },
    });
    recordAccess(deps, request, "users", { returned: users.length });
    return { users };
  });

  // Saldo ESTIMADO do crédito da IA, para uma verificação automática avisar
  // quando ele chegar perto do fim (o escritório quer aviso em US$ 1). É a
  // mesma conta da aba Visão geral (`loadAiBalance`), sem os lançamentos: eles
  // trazem o nome de quem lançou, e para o aviso só o número importa. Nada
  // aqui escreve, e o saldo continua sendo estimativa (ver CLAUDE.md §20).
  app.get("/integrations/read/ai-balance", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const balance = await loadAiBalance(deps.prisma, key.organizationId);
    const usd = (micros: number | null) => (micros == null ? null : Math.round(micros / 10_000) / 100);
    recordAccess(deps, request, "ai-balance", {});
    return {
      configured: balance.configured,
      estimated: true,
      since: balance.since,
      balanceUsd: usd(balance.balanceMicros),
      creditedUsd: usd(balance.creditedMicros),
      spentUsd: usd(balance.spentMicros),
      dailyAverageUsd: usd(balance.dailyAverageMicros),
      estimatedDaysLeft: balance.estimatedDaysLeft,
      unpricedRequests: balance.unpricedRequests,
      lowBalanceAlertUsd: balance.lowBalanceAlertCents == null ? null : balance.lowBalanceAlertCents / 100,
      low: balance.low,
      lastQuotaErrorAt: balance.lastQuotaErrorAt,
    };
  });

  app.get("/integrations/read/conversations", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const query = conversationsQuerySchema.parse(request.query);
    const period = periodWhere(query.from, query.to);

    const sentWhere: Prisma.ConversationWhereInput | null = query.userId
      ? { messages: { some: { sentByUserId: query.userId, ...(period ? { timestamp: period } : {}) } } }
      : null;
    const assignedWhere: Prisma.ConversationWhereInput | null = query.userId
      ? {
          assignedUserId: query.userId,
          ...(period ? { messages: { some: { timestamp: period } } } : {}),
        }
      : null;

    const and: Prisma.ConversationWhereInput[] = [{ organizationId: key.organizationId }];
    if (query.userId) {
      if (query.match === "sent") and.push(sentWhere!);
      else if (query.match === "assigned") and.push(assignedWhere!);
      else and.push({ OR: [sentWhere!, assignedWhere!] });
    } else if (period) {
      and.push({ messages: { some: { timestamp: period } } });
    }
    const where: Prisma.ConversationWhereInput = { AND: and };

    const [total, rows] = await Promise.all([
      deps.prisma.conversation.count({ where }),
      deps.prisma.conversation.findMany({
        where,
        orderBy: [{ lastMessageAt: "desc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          type: true,
          title: true,
          customTitle: true,
          externalChatId: true,
          status: true,
          archivedAt: true,
          lastMessageAt: true,
          createdAt: true,
          assignedUser: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          instance: { select: { id: true, name: true } },
        },
      }),
    ]);

    const ids = rows.map((row) => row.id);
    const personNames = await resolveConversationPersonNames(deps.prisma, key.organizationId, rows);
    // Quantas mensagens a pessoa mandou em cada conversa no período: é o que
    // diz se a conversa vale a pena ser lida para estudar o jeito dela.
    const sentCounts = query.userId && ids.length > 0
      ? await deps.prisma.message.groupBy({
          by: ["conversationId"],
          where: {
            conversationId: { in: ids },
            sentByUserId: query.userId,
            ...(period ? { timestamp: period } : {}),
          },
          _count: { _all: true },
        })
      : [];
    const sentByConversation = new Map(sentCounts.map((row) => [row.conversationId, row._count._all]));

    recordAccess(deps, request, "conversations", {
      userId: query.userId ?? null,
      match: query.match,
      from: query.from?.toISOString() ?? null,
      to: query.to?.toISOString() ?? null,
      page: query.page,
      returned: rows.length,
    });

    return {
      total,
      page: query.page,
      limit: query.limit,
      conversations: rows.map((row) => ({
        id: row.id,
        type: row.type,
        title: row.customTitle ?? personNames.get(row.id) ?? row.title,
        status: row.status,
        archived: row.archivedAt != null,
        lastMessageAt: row.lastMessageAt,
        createdAt: row.createdAt,
        assignedUser: row.assignedUser,
        department: row.department,
        whatsappInstance: row.instance,
        messagesSentByUser: query.userId ? (sentByConversation.get(row.id) ?? 0) : null,
      })),
    };
  });

  app.get("/integrations/read/conversations/:id/messages", routeOptions, async (request) => {
    const key = request.readApiKey!;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const query = messagesQuerySchema.parse(request.query);
    const conversation = await deps.prisma.conversation.findFirst({
      where: { id, organizationId: key.organizationId },
      select: { id: true, type: true },
    });
    if (!conversation) throw new NotFoundError("Conversa");

    const period = periodWhere(query.from, query.to);
    const where: Prisma.MessageWhereInput = {
      conversationId: conversation.id,
      ...(period ? { timestamp: period } : {}),
    };
    const [total, rows] = await Promise.all([
      deps.prisma.message.count({ where }),
      deps.prisma.message.findMany({
        where,
        orderBy: [{ timestamp: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          timestamp: true,
          direction: true,
          type: true,
          content: true,
          filename: true,
          senderName: true,
          senderPhone: true,
          sentByUserId: true,
          deletedAt: true,
          editedAt: true,
          metadata: true,
          sentByUser: { select: { id: true, name: true } },
        },
      }),
    ]);

    recordAccess(deps, request, "messages", {
      conversationId: conversation.id,
      from: query.from?.toISOString() ?? null,
      to: query.to?.toISOString() ?? null,
      page: query.page,
      returned: rows.length,
    });

    return {
      conversationId: conversation.id,
      total,
      page: query.page,
      limit: query.limit,
      messages: rows.map((row) => {
        const kind: AuthorKind =
          row.direction === "inbound" ? "contato" : row.sentByUserId ? "atendente" : "sistema";
        const origin =
          row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
            ? (row.metadata as Record<string, unknown>).origem
            : undefined;
        const transcript = row.type === "audio" ? readAiAttachmentInsightOf("audio", row.metadata) : null;
        const quoted = readQuotedSnapshot(row.metadata);
        const deleted = row.deletedAt != null;
        return {
          id: row.id,
          timestamp: row.timestamp,
          direction: row.direction,
          author: {
            kind,
            userId: row.sentByUser?.id ?? null,
            name: row.sentByUser?.name ?? row.senderName ?? null,
            phone: kind === "contato" ? row.senderPhone : null,
            origin: kind === "sistema" && typeof origin === "string" ? origin : null,
          },
          type: row.type,
          // Apagada não devolve texto: a pessoa decidiu que aquilo não valia.
          content: deleted ? null : row.content,
          filename: row.filename,
          deleted,
          edited: row.editedAt != null,
          transcription:
            row.type === "audio"
              ? { status: transcript?.status ?? "none", text: deleted ? null : (transcript?.text ?? null) }
              : null,
          quoted: quoted ? { senderName: quoted.senderName, content: quoted.content, type: quoted.type } : null,
        };
      }),
    };
  });
}
