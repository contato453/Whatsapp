import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Conversation, Prisma, User } from "@azvchat/database";
import { z } from "zod";
import { normalizeBrazilPhone, phoneFromChatId } from "@azvchat/shared";
import { NumberCheckUnavailableError, type WhatsAppNumberCheck } from "@azvchat/whatsapp";
import {
  accessibleDepartmentIds,
  accessibleInstanceIds,
  conversationAssigneeWhere,
  conversationScope,
  loadConversationAccess,
} from "../../lib/access.js";
import { authenticate, type AuthTokenPayload } from "../../lib/auth.js";
import { findPhoneTwins, pickConversationWithLatestReply } from "../../lib/conversation-twin.js";
import { AppError, NotFoundError } from "../../lib/errors.js";
import { loadPermissions } from "../../lib/permissions.js";
import { serializeUserDirectory } from "../../lib/serialize.js";
import type { AppDeps } from "../../types.js";

/**
 * Iniciar conversa com um número que ainda não escreveu.
 *
 * A primeira mensagem NÃO sai por aqui. Quem envia é a rota que a Inbox já
 * usa (`POST /conversations/:id/messages`): assinatura, auditoria da
 * mensagem, tempo real e a parada da IA ficam num lugar só. Esta rota cria
 * (ou acha) a conversa, confere o WhatsApp e segura o volume.
 *
 * Conversa que já existe é devolvida sem mudar responsável nem departamento.
 * Se quem chamou não a enxerga, a resposta só diz quem está atendendo — sem
 * id e sem histórico, e sem assumir.
 */

const HOUR_MS = 60 * 60 * 1000;
/** Conversa criada neste intervalo é a que esta chamada acabou de gravar. */
const FRESH_MS = 5_000;

const numberChecks = new Map<string, number[]>();

/** Os testes não podem herdar a janela do caso anterior. */
export function resetConversationNumberChecks(): void {
  numberChecks.clear();
}

function reserveNumberCheck(userId: string, limit: number, now = Date.now()): boolean {
  const recent = (numberChecks.get(userId) ?? []).filter((at) => now - at < HOUR_MS);
  if (recent.length >= limit) {
    numberChecks.set(userId, recent);
    return false;
  }
  recent.push(now);
  numberChecks.set(userId, recent);
  return true;
}

const phoneSchema = z.object({
  phone: z.string().trim().min(1).max(32),
  instanceId: z.string().uuid(),
});

const startSchema = phoneSchema.extend({
  name: z.string().trim().max(120).optional(),
  saveName: z.boolean().optional(),
  departmentId: z.string().uuid().nullable().optional(),
  assigneeId: z.string().uuid().optional(),
});

function wasJustCreated(createdAt: Date, startedAt: number): boolean {
  return Math.abs(createdAt.getTime() - startedAt) < FRESH_MS;
}

function sanitize(err: unknown): string {
  return String(err).replace(/\d{4,}/g, "#").slice(0, 200);
}

export function registerConversationStartRoutes(app: FastifyInstance, deps: AppDeps): void {
  async function loadInstance(user: AuthTokenPayload, instanceId: string) {
    const allowed = await accessibleInstanceIds(deps.prisma, user);
    if (allowed && !allowed.includes(instanceId)) {
      throw new AppError("Você não pode enviar por este número.", 403, "instance_forbidden");
    }
    const instance = await deps.prisma.whatsAppInstance.findFirst({
      where: { id: instanceId, organizationId: user.organizationId },
    });
    if (!instance) throw new NotFoundError("Número de WhatsApp");
    return instance;
  }

  function assertInstanceCanStart(instance: { status: string; isBackup: boolean }, liveStatus: string) {
    // O status ao vivo vence o do banco: a tela pode estar com a lista velha.
    if (liveStatus !== "connected") {
      throw new AppError(
        "O número de envio está desconectado. Conecte-o em Conexões e tente de novo.",
        409,
        "instance_offline",
      );
    }
    // Backup nasce arquivado. A mensagem sairia e a conversa não apareceria
    // na lista — a pessoa acharia que não funcionou.
    if (instance.isBackup) {
      throw new AppError(
        "Este número é só de backup. Escolha um número de atendimento para iniciar a conversa.",
        409,
        "instance_backup",
      );
    }
  }

  async function assertCheckBudget(userId: string) {
    if (!reserveNumberCheck(userId, deps.config.CONVERSATION_NUMBER_CHECK_LIMIT_PER_HOUR)) {
      throw new AppError(
        "Muitas conferências de número nesta hora. Espere um pouco antes de tentar outro.",
        429,
        "number_check_limit",
      );
    }
  }

  async function checkOnWhatsApp(
    instanceId: string,
    jid: string,
  ): Promise<WhatsAppNumberCheck & { unchecked?: boolean; httpStatus?: number }> {
    try {
      return await deps.provider.checkNumber(instanceId, jid);
    } catch (err) {
      // Rota ausente (imagem antiga, ou POST no lugar do GET) não pode
      // travar o envio. Rede, sessão e 5xx continuam sendo erro.
      if (err instanceof NumberCheckUnavailableError) {
        deps.logger.warn({
          instanceId,
          event: "number_check_unavailable",
          httpStatus: err.status,
        });
        return { exists: false, jid: null, unchecked: true, httpStatus: err.status };
      }
      deps.logger.warn({
        instanceId,
        event: "number_check_failed",
        error: sanitize(err),
      });
      throw new AppError(
        "Não foi possível conferir se este número tem WhatsApp. Tente de novo.",
        502,
        "number_check_failed",
      );
    }
  }

  function recordUnchecked(
    request: FastifyRequest,
    instanceId: string,
    phone: string,
    httpStatus: number | undefined,
  ) {
    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "conversation.number_unchecked",
      entityType: "WhatsAppInstance",
      entityId: instanceId,
      metadata: { instanceId, phone, httpStatus: httpStatus ?? null },
      ip: request.ip,
    });
  }

  function normalizeOrThrow(phone: string) {
    const normalized = normalizeBrazilPhone(phone);
    if (!normalized.ok) {
      if (normalized.reason === "group") {
        throw new AppError("Não é possível iniciar conversa com um grupo por aqui.", 422, "grupo_nao_suportado");
      }
      throw new AppError("Informe um telefone brasileiro com DDD.", 422, "telefone_invalido");
    }
    return normalized;
  }

  async function findExisting(instanceId: string, jid: string, phone: string): Promise<Conversation | null> {
    const exact = await deps.prisma.conversation.findUnique({
      where: {
        whatsappInstanceId_externalChatId: {
          whatsappInstanceId: instanceId,
          externalChatId: jid,
        },
      },
    });
    const twins = await findPhoneTwins(deps.prisma, {
      whatsappInstanceId: instanceId,
      phone,
      excludeChatId: jid,
      includeLid: true,
    });
    if (!exact && twins.length === 0) return null;
    const candidates = exact ? [exact, ...twins] : twins;
    return pickConversationWithLatestReply(deps.prisma, candidates, exact ?? twins[0]!);
  }

  async function hiddenMessage(conversation: Conversation, organizationId: string): Promise<string> {
    if (!conversation.assignedUserId) {
      return "Já existe conversa com este número, em atendimento por outra equipe.";
    }
    const attendant = await deps.prisma.user.findFirst({
      where: { id: conversation.assignedUserId, organizationId },
      select: { name: true },
    });
    if (!attendant?.name) {
      return "Já existe conversa com este número, em atendimento por outra pessoa.";
    }
    return `Já existe conversa com este número, em atendimento com ${attendant.name}.`;
  }

  /**
   * Quem não enxerga a conversa recebe 409 com o nome de quem atende, e
   * nada mais. Quem enxerga recebe o id para a tela abrir — sem trocar o
   * responsável, que seria assumir o atendimento de outra pessoa.
   */
  async function replyExisting(
    request: FastifyRequest,
    conversation: Conversation,
  ): Promise<{ conversationId: string; created: false; archived: boolean }> {
    const access = await loadConversationAccess(deps.prisma, request.user);
    const visible = await deps.prisma.conversation.findFirst({
      where: {
        id: conversation.id,
        organizationId: request.user.organizationId,
        ...conversationScope(access),
      },
      select: { id: true },
    });
    if (!visible) {
      throw new AppError(
        await hiddenMessage(conversation, request.user.organizationId),
        409,
        "conversation_taken",
      );
    }
    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "conversation.opened_existing",
      entityType: "Conversation",
      entityId: conversation.id,
      ip: request.ip,
    });
    return {
      conversationId: conversation.id,
      created: false,
      archived: conversation.archivedAt != null,
    };
  }

  async function resolveDepartment(
    user: AuthTokenPayload,
    instanceDepartmentId: string | null,
    requested: string | null | undefined,
  ): Promise<string | null> {
    const ids = await accessibleDepartmentIds(deps.prisma, user);
    const chosen = requested === undefined ? instanceDepartmentId : requested;
    if (!chosen) return null;
    const department = await deps.prisma.department.findFirst({
      where: { id: chosen, organizationId: user.organizationId },
      select: { id: true },
    });
    if (!department) throw new NotFoundError("Departamento");
    if (ids && !ids.includes(department.id)) {
      throw new AppError("Você não atua neste departamento.", 403, "department_forbidden");
    }
    return department.id;
  }

  app.post("/conversations/start/check", { preHandler: authenticate }, async (request) => {
    const body = phoneSchema.parse(request.body);
    const normalized = normalizeOrThrow(body.phone);
    const instance = await loadInstance(request.user, body.instanceId);
    const live = await deps.provider.getConnectionStatus(instance.id);
    assertInstanceCanStart(instance, live);
    await assertCheckBudget(request.user.sub);
    const checked = await checkOnWhatsApp(instance.id, normalized.jid);
    if (checked.unchecked) return { hasWhatsApp: null, unchecked: true };
    return { hasWhatsApp: checked.exists && Boolean(checked.jid), unchecked: false };
  });

  app.get("/conversations/start-options", { preHandler: authenticate }, async (request) => {
    const query = z
      .object({
        instanceId: z.string().uuid().optional(),
        departmentId: z.string().uuid().optional(),
      })
      .parse(request.query);
    const [allowedInstances, departmentIds, permissions] = await Promise.all([
      accessibleInstanceIds(deps.prisma, request.user),
      accessibleDepartmentIds(deps.prisma, request.user),
      loadPermissions(deps.prisma, request.user),
    ]);
    const [instances, departments] = await Promise.all([
      deps.prisma.whatsAppInstance.findMany({
        where: {
          organizationId: request.user.organizationId,
          ...(allowedInstances ? { id: { in: allowedInstances } } : {}),
        },
        orderBy: { name: "asc" },
      }),
      deps.prisma.department.findMany({
        where: {
          organizationId: request.user.organizationId,
          ...(departmentIds ? { id: { in: departmentIds } } : {}),
        },
        orderBy: { name: "asc" },
      }),
    ]);

    let assignees: User[] = [];
    if (query.instanceId && permissions.can("conversation.transfer_user")) {
      const instance = instances.find((item) => item.id === query.instanceId);
      if (!instance) throw new NotFoundError("Número de WhatsApp");
      const departmentId = query.departmentId ?? instance.departmentId;
      if (departmentId && departmentIds && !departmentIds.includes(departmentId)) {
        throw new AppError("Você não atua neste departamento.", 403, "department_forbidden");
      }
      assignees = await deps.prisma.user.findMany({
        where: conversationAssigneeWhere(request.user.organizationId, {
          whatsappInstanceId: instance.id,
          departmentId,
        }),
        orderBy: { name: "asc" },
      });
    }

    return {
      instances: instances.map((instance) => ({
        id: instance.id,
        name: instance.name,
        phoneNumber: instance.phoneNumber,
        status: instance.status,
        isBackup: instance.isBackup,
        departmentId: instance.departmentId,
      })),
      departments: departments.map((department) => ({
        id: department.id,
        name: department.name,
      })),
      canTransfer: permissions.can("conversation.transfer_user"),
      assignees: assignees.map((user) => serializeUserDirectory(user)),
      me: { id: request.user.sub, name: request.user.name },
    };
  });

  app.post("/conversations/start", { preHandler: authenticate }, async (request, reply) => {
    const body = startSchema.parse(request.body);
    const normalized = normalizeOrThrow(body.phone);
    const instance = await loadInstance(request.user, body.instanceId);
    const live = await deps.provider.getConnectionStatus(instance.id);
    assertInstanceCanStart(instance, live);
    await assertCheckBudget(request.user.sub);
    const checked = await checkOnWhatsApp(instance.id, normalized.jid);
    const address = checked.unchecked ? normalized.jid : checked.jid;
    if (!checked.unchecked && (!checked.exists || !address || address.includes("@g.us"))) {
      throw new AppError("Este número não tem WhatsApp.", 422, "number_not_on_whatsapp");
    }
    if (!address) {
      throw new AppError("Este número não tem WhatsApp.", 422, "number_not_on_whatsapp");
    }
    if (checked.unchecked) {
      recordUnchecked(request, instance.id, normalized.phone, checked.httpStatus);
    }

    const phone = phoneFromChatId(address) ?? normalized.phone;
    const existing = await findExisting(instance.id, address, phone);
    if (existing) {
      const opened = await replyExisting(request, existing);
      return reply.status(200).send(opened);
    }

    const departmentId = await resolveDepartment(
      request.user,
      instance.departmentId,
      body.departmentId,
    );
    const saveName = Boolean(body.saveName && body.name);
    const assigneeId = body.assigneeId ?? request.user.sub;
    if (assigneeId !== request.user.sub) {
      const permissions = await loadPermissions(deps.prisma, request.user);
      if (!permissions.can("conversation.transfer_user")) {
        throw new AppError("Você só pode iniciar a conversa no seu nome.", 403, "assignee_forbidden");
      }
    }
    const assignee = await deps.prisma.user.findFirst({
      where: {
        id: assigneeId,
        ...conversationAssigneeWhere(request.user.organizationId, {
          whatsappInstanceId: instance.id,
          departmentId,
        }),
      },
      select: { id: true },
    });
    if (!assignee) {
      throw new AppError(
        "Esta pessoa não enxerga este número ou departamento, então não pode ficar responsável.",
        422,
        "assignee_out_of_reach",
      );
    }

    const startedRecently = await deps.prisma.auditLog.count({
      where: {
        organizationId: request.user.organizationId,
        userId: request.user.sub,
        action: "conversation.started",
        createdAt: { gte: new Date(Date.now() - HOUR_MS) },
      },
    });
    const limit = deps.config.CONVERSATION_START_LIMIT_PER_HOUR;
    if (startedRecently >= limit) {
      throw new AppError(
        `Você já iniciou ${limit} conversas novas nesta hora. Espere um pouco antes de chamar outro número desconhecido — isso reduz o risco de o WhatsApp bloquear o chip.`,
        429,
        "conversation_start_limit",
      );
    }

    const startedAt = Date.now();
    const conversation = await deps.ingest.ensureConversation(
      {
        instanceId: instance.id,
        externalChatId: address,
        isGroup: false,
        callerName: saveName ? (body.name ?? null) : null,
        callerPhone: phone,
      },
      request.user.organizationId,
    );

    // O ensure também acha gêmeo (nono dígito, @lid) que a busca de cima
    // deixou passar. Conversa velha não é "nova": não conta no limite, não
    // troca o dono e não grava o nome por cima do que a equipe já definiu.
    if (!wasJustCreated(conversation.createdAt, startedAt)) {
      const opened = await replyExisting(request, conversation);
      return reply.status(200).send(opened);
    }

    const data: Prisma.ConversationUpdateInput = {
      assignedUser: { connect: { id: assignee.id } },
      assignedToAll: false,
      ...(saveName ? { customTitle: body.name } : {}),
    };
    if (departmentId) {
      data.department = { connect: { id: departmentId } };
    } else if (conversation.departmentId) {
      // O número tem departamento padrão e a pessoa pediu "sem departamento",
      // ou o padrão é de uma área que ela não atende. Tira, senão a conversa
      // nasce fora da lista de quem acabou de criar.
      data.department = { disconnect: true };
    }
    await deps.prisma.conversation.update({ where: { id: conversation.id }, data });
    await deps.prisma.conversationAssignmentHistory.create({
      data: {
        organizationId: request.user.organizationId,
        conversationId: conversation.id,
        action: "assigned",
        toUserId: assignee.id,
        toDepartmentId: departmentId,
        performedByUserId: request.user.sub,
        note: "Conversa iniciada a partir de um número",
      },
    });
    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "conversation.started",
      entityType: "Conversation",
      entityId: conversation.id,
      metadata: { instanceId: instance.id, phone },
      ip: request.ip,
    });
    deps.logger.info({
      instanceId: instance.id,
      conversationId: conversation.id,
      event: "conversation_started",
    });

    return reply.status(201).send({
      conversationId: conversation.id,
      created: true,
      archived: conversation.archivedAt != null,
    });
  });
}
