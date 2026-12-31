import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  COMPLAINT_AREAS,
  COMPLAINT_DEFAULTS,
  COMPLAINT_LIMITS,
  COMPLAINT_REVIEW_STATUSES,
  COMPLAINT_SEVERITIES,
  COMPLAINT_SITUATIONS,
  summarizeComplaints,
  type ComplaintAccessDto,
  type ComplaintArea,
  type ComplaintSettingsDto,
  type ComplaintSettingsOptionsDto,
} from "@azvchat/shared";
import type { ComplaintSettings, ComplaintMonitoredInstance, ComplaintViewer } from "@azvchat/database";
import { z } from "zod";
import { loadAttendanceSettings } from "../../lib/attendance-settings.js";
import { authenticate, requireRole } from "../../lib/auth.js";
import { asAreas, canViewComplaints, loadComplaintAccess, reportExposure } from "../../lib/complaints/access.js";
import { civilKey } from "../../lib/complaints/report.js";
import { complaintInclude, serializeComplaint, serializeComplaintRun } from "../../lib/complaints/serialize.js";
import { AppError, NotFoundError } from "../../lib/errors.js";
import { composeDailyReport } from "../../services/complaints/daily-report.js";
import { ComplaintReviewer } from "../../services/complaints/reviewer.js";
import type { AppDeps } from "../../types.js";
import { addCivilDays, civilDateIn, safeTimeZone, zonedTimeToUtc, type CivilDate } from "../dashboard/metrics.js";

/**
 * RECLAMAÇÕES — rotas do agente revisor.
 *
 * Quem não está na lista recebe 404, e não 403, pelo mesmo motivo do Quality:
 * a resposta não pode contar a um atendente que as conversas dele são lidas à
 * procura de reclamação. Configurar e testar é fixo em administrador.
 *
 * Não há chave de permissão: a pergunta é "QUAL ÁREA esta PESSOA vê", e papel
 * não responde isso (a gerente da CS e a do Financeiro têm o mesmo papel).
 */

const DAY_MS = 86_400_000;
const civilDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .transform((value): CivilDate => {
    const [year, month, day] = value.split("-").map(Number);
    return { year: year ?? 0, month: month ?? 0, day: day ?? 0 };
  })
  .refine((date) => {
    const real = new Date(Date.UTC(date.year, date.month - 1, date.day));
    return real.getUTCMonth() + 1 === date.month && real.getUTCDate() === date.day;
  }, "Data inválida");

const uuid = z.string().uuid();
const areas = z.array(z.enum(COMPLAINT_AREAS)).max(COMPLAINT_AREAS.length);

const settingsSchema = z.object({
  enabled: z.boolean(),
  sendEnabled: z.boolean(),
  // Até 21:59: com a tolerância de atraso, o relatório ainda sai no mesmo dia.
  sendTime: z.string().regex(/^(0[6-9]|1\d|2[01]):[0-5]\d$/, "Horário entre 06:00 e 21:59"),
  model: z.string().trim().min(1).max(120).nullable(),
  instanceIds: z.array(uuid).max(50),
  excludedConversationIds: z.array(uuid).max(200),
  csConversationId: uuid.nullable(),
  financeiroConversationId: uuid.nullable(),
  viewers: z.array(z.object({ userId: uuid, areas: areas.min(1), reviewAreas: areas })).max(50),
});

type SettingsRow = ComplaintSettings & { instances: ComplaintMonitoredInstance[]; viewers: ComplaintViewer[] };

function serializeSettings(row: SettingsRow | null): ComplaintSettingsDto {
  return {
    enabled: row?.enabled ?? false,
    sendEnabled: row?.sendEnabled ?? false,
    sendTime: row?.sendTime ?? COMPLAINT_DEFAULTS.sendTime,
    model: row?.model ?? null,
    instanceIds: row?.instances.map((item) => item.instanceId) ?? [],
    excludedConversationIds: row?.excludedConversationIds ?? [],
    csConversationId: row?.csConversationId ?? null,
    financeiroConversationId: row?.financeiroConversationId ?? null,
    viewers:
      row?.viewers.map((item) => ({
        userId: item.userId,
        areas: asAreas(item.areas),
        reviewAreas: asAreas(item.reviewAreas),
      })) ?? [],
  };
}

export async function complaintRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const { prisma } = deps;
  const reviewer = new ComplaintReviewer({
    prisma,
    logger: deps.logger.child({ module: "complaints" }),
    // `deps.io` nasce depois de buildApp: a função adia a leitura.
    io: () => deps.io,
    storage: deps.storage,
    aiCipher: deps.aiCipher,
  });
  const admin = { preHandler: requireRole("admin") };

  async function access(request: FastifyRequest): Promise<ComplaintAccessDto> {
    const result = await loadComplaintAccess(prisma, request.user);
    if (result.areas.length === 0) throw new NotFoundError("Recurso");
    return result;
  }

  async function officeTimeZone(organizationId: string): Promise<string> {
    return safeTimeZone((await loadAttendanceSettings(prisma, organizationId)).timezone);
  }

  /** Dias do escritório, as duas pontas inteiras. */
  async function period(organizationId: string, from: CivilDate, to: CivilDate, maxDays: number) {
    const timeZone = await officeTimeZone(organizationId);
    const start = zonedTimeToUtc(timeZone, from, 0, 0);
    const end = zonedTimeToUtc(timeZone, addCivilDays(to, 1), 0, 0);
    if (end <= start) throw new AppError("O fim do período é anterior ao início.", 422, "invalid_period");
    // Folga de um dia para horário de verão.
    if (end.getTime() - start.getTime() > (maxDays + 1) * DAY_MS) {
      throw new AppError(`Escolha um período de até ${maxDays} dias.`, 422, "period_too_long");
    }
    return { start, end };
  }

  const loadSettings = (organizationId: string) =>
    prisma.complaintSettings.findUnique({ where: { organizationId }, include: { instances: true, viewers: true } });

  async function exposures(organizationId: string, settings: ComplaintSettingsDto) {
    const targets: Record<ComplaintArea, string | null> = {
      cs: settings.csConversationId,
      financeiro: settings.financeiroConversationId,
    };
    const found = [];
    for (const area of COMPLAINT_AREAS) {
      const conversationId = targets[area];
      if (conversationId) found.push(await reportExposure(prisma, organizationId, area, conversationId, settings.viewers));
    }
    return found;
  }

  app.get("/complaints/access", { preHandler: authenticate }, async (request) => ({ access: await access(request) }));

  app.get("/complaints", { preHandler: authenticate }, async (request) => {
    const allowed = await access(request);
    const query = z
      .object({
        area: z.enum(COMPLAINT_AREAS),
        from: civilDate,
        to: civilDate,
        test: z.enum(["true", "false"]).default("false"),
      })
      .parse(request.query);
    // Área alheia responde como se não existisse, igual ao módulo.
    if (!allowed.areas.includes(query.area)) throw new NotFoundError("Recurso");
    const isTest = query.test === "true";
    if (isTest && !allowed.canConfigure) throw new NotFoundError("Recurso");
    const { start, end } = await period(request.user.organizationId, query.from, query.to, 366);
    const rows = await prisma.complaint.findMany({
      where: {
        organizationId: request.user.organizationId,
        isTest,
        area: query.area,
        occurredAt: { gte: start, lt: end },
      },
      include: complaintInclude,
      orderBy: { occurredAt: "desc" },
      take: 2_000,
    });
    const items = rows.map(serializeComplaint);
    return { complaints: items, summary: summarizeComplaints(items) };
  });

  app.post("/complaints/:id/review", { preHandler: authenticate }, async (request) => {
    const allowed = await access(request);
    const { id } = z.object({ id: uuid }).parse(request.params);
    const body = z
      .object({
        reviewStatus: z.enum(COMPLAINT_REVIEW_STATUSES).optional(),
        reviewNote: z.string().trim().max(500).nullable().optional(),
        severity: z.enum(COMPLAINT_SEVERITIES).optional(),
        situation: z.enum(COMPLAINT_SITUATIONS).optional(),
        area: z.enum(COMPLAINT_AREAS).optional(),
      })
      .refine((value) => Object.keys(value).length > 0, "Nada para alterar")
      .parse(request.body);
    const row = await prisma.complaint.findFirst({
      where: { id, organizationId: request.user.organizationId, area: { in: allowed.areas } },
    });
    if (!row) throw new NotFoundError("Reclamação");
    const from = row.area as ComplaintArea;
    if (!allowed.reviewAreas.includes(from)) {
      throw new AppError("Você pode ver esta área, mas não conferir.", 403, "complaint_review_denied");
    }
    // Mover para uma área que a pessoa não vê faria a reclamação sumir da tela
    // dela sem volta; quem pode mover é quem confere as duas.
    if (body.area && body.area !== from && !allowed.reviewAreas.includes(body.area)) {
      throw new AppError("Só quem confere as duas áreas pode mudar a área.", 403, "complaint_area_denied");
    }
    const saved = await prisma.complaint.update({
      where: { id: row.id },
      data: {
        ...body,
        ...(body.area ? { areaUncertain: false } : {}),
        ...(body.reviewStatus
          ? {
              reviewedByUserId: body.reviewStatus === "pending" ? null : request.user.sub,
              reviewedAt: body.reviewStatus === "pending" ? null : new Date(),
            }
          : {}),
      },
      include: complaintInclude,
    });
    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "complaints.reviewed",
      entityType: "complaint",
      entityId: row.id,
      // Sem a observação: ela pode repetir o que o cliente escreveu.
      metadata: {
        reviewStatus: body.reviewStatus,
        severity: body.severity,
        situation: body.situation,
        area: body.area,
        previousArea: from,
      },
      ip: request.ip,
    });
    return { complaint: serializeComplaint(saved) };
  });

  app.get("/complaints/settings", admin, async (request) => {
    const { organizationId } = request.user;
    const settings = serializeSettings(await loadSettings(organizationId));
    const conversationOption = {
      select: { id: true, title: true, customTitle: true, instance: { select: { name: true } } },
      orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } },
      take: 2_000,
    } as const;
    const [instances, users, groups, individuals] = await Promise.all([
      prisma.whatsAppInstance.findMany({
        where: { organizationId },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      prisma.user.findMany({
        where: { organizationId, status: "active" },
        select: { id: true, name: true, role: true },
        orderBy: { name: "asc" },
      }),
      prisma.conversation.findMany({
        where: { organizationId, type: "group" },
        ...conversationOption,
      }),
      prisma.conversation.findMany({
        where: { organizationId, type: "individual", whatsappInstanceId: { in: settings.instanceIds } },
        ...conversationOption,
      }),
    ]);
    const asOption = (row: (typeof groups)[number]) => ({
      id: row.id,
      title: row.customTitle ?? row.title ?? "Conversa sem nome",
      instanceName: row.instance?.name ?? null,
    });
    const options: ComplaintSettingsOptionsDto = {
      instances,
      users: users
        .filter((user) => canViewComplaints(user.role))
        .map((user) => ({ id: user.id, name: user.name, isAdmin: user.role === "admin" })),
      groups: groups.map(asOption),
      individuals: individuals.map(asOption),
    };
    return {
      settings,
      options,
      exposure: await exposures(organizationId, settings),
    };
  });

  app.put("/complaints/settings", admin, async (request) => {
    const { organizationId, sub } = request.user;
    const body = settingsSchema.parse(request.body);
    const instanceIds = [...new Set(body.instanceIds)];
    const viewers = [...new Map(body.viewers.map((viewer) => [viewer.userId, viewer])).values()].map((viewer) => ({
      ...viewer,
      reviewAreas: viewer.reviewAreas.filter((area) => viewer.areas.includes(area)),
    }));

    const targets = [body.csConversationId, body.financeiroConversationId].filter((id): id is string => id !== null);
    const [instances, users, groups] = await Promise.all([
      prisma.whatsAppInstance.count({ where: { organizationId, id: { in: instanceIds } } }),
      prisma.user.findMany({
        where: { organizationId, id: { in: viewers.map((viewer) => viewer.userId) } },
        select: { role: true },
      }),
      prisma.conversation.count({ where: { organizationId, type: "group", id: { in: targets } } }),
    ]);
    if (instances !== instanceIds.length) throw new AppError("Número não encontrado.", 422, "invalid_instance");
    if (users.length !== viewers.length || users.some((user) => !canViewComplaints(user.role))) {
      throw new AppError("Só supervisor, gerente ou administrador pode ver as reclamações.", 422, "invalid_viewer");
    }
    if (groups !== new Set(targets).size) throw new AppError("Grupo não encontrado.", 422, "invalid_group");
    if (body.enabled && instanceIds.length === 0) {
      throw new AppError("Escolha ao menos um número para ler.", 422, "no_instances");
    }
    if (body.sendEnabled && targets.length === 0) {
      throw new AppError("Escolha ao menos um grupo para receber o relatório.", 422, "no_target");
    }
    if (body.sendEnabled) {
      const blocked = (await exposures(organizationId, { ...body, viewers })).find((item) => item.blocked.length > 0);
      if (blocked) {
        throw new AppError(
          `${blocked.blocked.join(", ")} lê este grupo no AZVCHAT e não pode ver esta área. Escolha outro grupo ou tire o acesso ao número.`, 422, "report_exposed",
        );
      }
    }

    const previous = await prisma.complaintSettings.findUnique({ where: { organizationId } });
    const data = {
      enabled: body.enabled,
      sendEnabled: body.sendEnabled,
      sendTime: body.sendTime,
      model: body.model,
      excludedConversationIds: body.excludedConversationIds,
      csConversationId: body.csConversationId,
      financeiroConversationId: body.financeiroConversationId,
      updatedById: sub,
      // Ligar de dia não dispara a leitura na hora: a primeira é a da madrugada
      // seguinte ou, com o envio ligado, a que vem antes do relatório.
      ...(body.enabled && !previous?.enabled
        ? { lastNightlyDate: civilKey(civilDateIn(await officeTimeZone(organizationId), new Date())) }
        : {}),
      ...(body.sendEnabled && !previous?.sendEnabled ? { sendEnabledAt: new Date() } : {}),
    };
    const children = {
      instances: { create: instanceIds.map((instanceId) => ({ instanceId })) },
      viewers: { create: viewers },
    };
    const saved = await prisma.complaintSettings.upsert({
      where: { organizationId },
      create: { ...data, organizationId, ...children },
      update: {
        ...data,
        instances: { deleteMany: {}, ...children.instances },
        viewers: { deleteMany: {}, ...children.viewers },
      },
      include: { instances: true, viewers: true },
    });
    deps.audit.record({
      organizationId,
      userId: sub,
      action: "complaints.settings_updated",
      entityType: "complaint_settings",
      entityId: saved.id,
      metadata: { enabled: body.enabled, sendEnabled: body.sendEnabled, instanceIds, viewers },
      ip: request.ip,
    });
    return { settings: serializeSettings(saved) };
  });

  // PRÉVIA: o texto que iria para o grupo com o que foi lido naquele dia. Sai do
  // mesmo caminho do envio, e nada é mandado.
  app.post("/complaints/report-preview", admin, async (request) => {
    const { organizationId } = request.user;
    const body = z
      .object({ area: z.enum(COMPLAINT_AREAS), date: civilDate, test: z.boolean().default(false) })
      .parse(request.body);
    const { start, end } = await period(organizationId, body.date, body.date, 1);
    const text = await composeDailyReport(
      { prisma, logger: deps.logger.child({ module: "complaints" }), aiCipher: deps.aiCipher, azevedoOs: deps.azevedoOs },
      {
        organizationId,
        area: body.area,
        day: body.date,
        since: null,
        period: [{ occurredAt: { gte: start, lt: end } }, { repeatedAt: { gte: start, lt: end } }],
        from: start,
        incomplete: false,
        isTest: body.test,
      },
    );
    return { text };
  });

  app.get("/complaints/runs", admin, async (request) => {
    const runs = await prisma.complaintRun.findMany({
      where: { organizationId: request.user.organizationId },
      orderBy: { startedAt: "desc" },
      take: 30,
    });
    return { runs: runs.map(serializeComplaintRun) };
  });

  // TESTE: lê um período passado e grava à parte. Nada vai ao WhatsApp nem ao
  // relatório, e as marcas da leitura da noite não se mexem.
  app.post("/complaints/runs", admin, async (request, reply) => {
    const { organizationId, sub } = request.user;
    const body = z.object({ from: civilDate, to: civilDate }).parse(request.body);
    const { start, end } = await period(organizationId, body.from, body.to, COMPLAINT_LIMITS.testMaxDays);
    const settings = await loadSettings(organizationId);
    if (!settings || settings.instances.length === 0) {
      throw new AppError("Escolha e salve os números antes de testar.", 422, "no_instances");
    }
    const active = await prisma.complaintRun.findFirst({ where: { organizationId, status: "running" } });
    if (active) throw new AppError("Já existe uma leitura em andamento.", 409, "complaint_run_active");
    const runId = await reviewer.start({ organizationId, kind: "test", from: start, to: end, requestedById: sub });
    deps.audit.record({
      organizationId,
      userId: sub,
      action: "complaints.test_requested",
      entityType: "complaint_run",
      entityId: runId,
      metadata: { from: civilKey(body.from), to: civilKey(body.to) },
      ip: request.ip,
    });
    void reviewer.execute(runId);
    const run = await prisma.complaintRun.findUniqueOrThrow({ where: { id: runId } });
    return reply.status(202).send({ run: serializeComplaintRun(run) });
  });
}
