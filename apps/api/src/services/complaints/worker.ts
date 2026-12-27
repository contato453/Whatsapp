import type { ComplaintSettings } from "@azvchat/database";
import {
  COMPLAINT_AREAS,
  COMPLAINT_AREA_LABELS,
  COMPLAINT_LIMITS,
  compareComplaints,
  summarizeComplaints,
  type ComplaintArea,
} from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import { loadAttendanceSettings } from "../../lib/attendance-settings.js";
import { reportExposure } from "../../lib/complaints/access.js";
import {
  buildHeavyAlert,
  buildWeeklyReport,
  civilKey,
  complaintsLink,
  lastReportWeek,
  type ReportWeek,
} from "../../lib/complaints/report.js";
import { complaintInclude, serializeComplaint } from "../../lib/complaints/serialize.js";
import { GroupNoticeNotSentError, postGroupNotice } from "../../lib/group-notice.js";
import type { AuditService } from "../../modules/audit/service.js";
import { civilDateIn, safeTimeZone, zonedTimeToUtc } from "../../modules/dashboard/metrics.js";
import { conversationLink } from "../ai/supervision-notice.js";
import { ComplaintReviewer, type ComplaintReviewerDeps } from "./reviewer.js";

/**
 * O RELÓGIO DO AGENTE REVISOR: lê de madrugada e, com o envio ligado, manda o
 * aviso das pesadas de manhã e o relatório no dia configurado.
 *
 * Todo o estado está no banco (dia da última leitura, marca por conversa e uma
 * linha por envio), então deploy e reinício não repetem nem pulam nada. A API
 * roda em instância única, como o resto dos workers daqui.
 */
const TICK_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_BACKLOG_MS = 7 * DAY_MS;
/** Relatório atrasado ainda sai até este prazo; depois, só na tela. */
const REPORT_GRACE_MS = 2 * DAY_MS;
const ALERT_MAX_AGE_MS = 2 * DAY_MS;
/** Servidor que voltou de noite espera a manhã seguinte. */
const SEND_UNTIL_HOUR = 20;
const MAX_ATTEMPTS = 3;

export interface ComplaintWorkerDeps extends ComplaintReviewerDeps {
  provider: WhatsAppProvider;
  audit: AuditService;
  webOrigin: string | null;
}

interface Target {
  id: string;
  whatsappInstanceId: string;
  externalChatId: string;
}

export class ComplaintWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly reviewer: ComplaintReviewer;

  constructor(private readonly deps: ComplaintWorkerDeps) {
    this.reviewer = new ComplaintReviewer(deps);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.recoverInterrupted()
      .catch((err: unknown) => this.deps.logger.error({ event: "complaint_recovery_failed", error: String(err) }))
      .then(() => this.tick());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Leitura que ficou "lendo" é de um processo que já morreu. */
  async recoverInterrupted(): Promise<void> {
    const { prisma } = this.deps;
    const stale = await prisma.complaintRun.findMany({
      where: { status: "running" },
      select: { id: true, kind: true, organizationId: true },
    });
    for (const run of stale) {
      await prisma.complaintRun.update({
        where: { id: run.id },
        data: { status: "failed", failureReason: "interrupted", finishedAt: new Date() },
      });
      // Libera o dia: a próxima volta retoma, e as marcas pulam o que já foi lido.
      if (run.kind === "nightly") {
        await prisma.complaintSettings.updateMany({
          where: { organizationId: run.organizationId },
          data: { lastNightlyDate: null },
        });
      }
    }
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const all = await this.deps.prisma.complaintSettings.findMany({ where: { enabled: true } });
      for (const settings of all) {
        const attendance = await loadAttendanceSettings(this.deps.prisma, settings.organizationId);
        const timeZone = safeTimeZone(attendance.timezone);
        await this.nightly(settings, timeZone, now);
        // Só depois da leitura: relatório com a noite pela metade sairia errado.
        if (settings.sendEnabled) await this.deliver(settings, timeZone, now);
      }
    } catch (err) {
      this.deps.logger.error({ event: "complaint_tick_failed", error: String(err) });
    } finally {
      this.running = false;
    }
  }

  private async nightly(settings: ComplaintSettings, timeZone: string, now: Date): Promise<void> {
    const { prisma } = this.deps;
    const { organizationId } = settings;
    const today = civilDateIn(timeZone, now);
    const key = civilKey(today);
    if (settings.lastNightlyDate === key) return;
    if (now < zonedTimeToUtc(timeZone, today, COMPLAINT_LIMITS.nightlyHour, 0)) return;
    const reserved = await prisma.complaintSettings.updateMany({
      // `not` descarta a coluna nula em SQL; por isso o ramo explícito.
      where: { id: settings.id, enabled: true, OR: [{ lastNightlyDate: null }, { lastNightlyDate: { not: key } }] },
      data: { lastNightlyDate: key },
    });
    if (reserved.count === 0) return;

    const lastGood = await prisma.complaintRun.findFirst({
      where: { organizationId, kind: "nightly", status: { in: ["completed", "partial"] } },
      orderBy: { periodTo: "desc" },
      select: { periodTo: true },
    });
    // Nenhuma deu certo ainda: volta ao começo da primeira que falhou.
    const firstTry = lastGood
      ? null
      : await prisma.complaintRun.findFirst({
          where: { organizationId, kind: "nightly" },
          orderBy: { periodFrom: "asc" },
          select: { periodFrom: true },
        });
    const wanted =
      lastGood?.periodTo ??
      firstTry?.periodFrom ??
      new Date(now.getTime() - COMPLAINT_LIMITS.firstReadHours * HOUR_MS);
    const from = new Date(Math.max(wanted.getTime(), now.getTime() - MAX_BACKLOG_MS));
    const runId = await this.reviewer.start({ organizationId, kind: "nightly", from, to: now });
    await this.reviewer.execute(runId);
  }

  private async deliver(settings: ComplaintSettings, timeZone: string, now: Date): Promise<void> {
    const today = civilDateIn(timeZone, now);
    const [hour, minute] = settings.sendTime.split(":").map(Number);
    const opens = zonedTimeToUtc(timeZone, today, hour ?? 8, minute ?? 0);
    if (now < opens || now >= zonedTimeToUtc(timeZone, today, SEND_UNTIL_HOUR, 0)) return;

    const targets: Record<ComplaintArea, string | null> = {
      cs: settings.csConversationId,
      financeiro: settings.financeiroConversationId,
    };
    for (const area of COMPLAINT_AREAS) {
      const target = await this.readyTarget(settings, area, targets[area]);
      if (!target) continue;
      if (settings.heavyAlertEnabled) await this.sendAlerts(settings, area, target, today, timeZone, now);
      await this.sendWeekly(settings, area, target, timeZone, now, { hour: hour ?? 8, minute: minute ?? 0 });
    }
  }

  /**
   * O grupo, se dá para mandar AGORA. A exposição é reconferida a cada envio:
   * entre configurar e enviar, alguém pode ter ganhado acesso àquele número, e
   * o relatório do Financeiro não pode cair na tela de quem vê só a CS.
   */
  private async readyTarget(
    settings: ComplaintSettings,
    area: ComplaintArea,
    conversationId: string | null,
  ): Promise<Target | null> {
    if (!conversationId) return null;
    const { prisma, logger, provider } = this.deps;
    const target = await prisma.conversation.findFirst({
      where: { id: conversationId, organizationId: settings.organizationId, type: "group" },
      select: { id: true, whatsappInstanceId: true, externalChatId: true },
    });
    if (!target) return null;
    const viewers = await prisma.complaintViewer.findMany({ where: { settingsId: settings.id } });
    const exposure = await reportExposure(prisma, settings.organizationId, area, conversationId, viewers);
    if (exposure.blocked.length > 0) {
      logger.warn({ event: "complaint_report_blocked_exposure", area, people: exposure.blocked.length });
      return null;
    }
    // Número fora do ar espera a próxima volta, sem gastar tentativa.
    const status = await provider.getConnectionStatus(target.whatsappInstanceId).catch(() => null);
    if (status !== "connected") {
      logger.warn({ event: "complaint_report_instance_offline", area, instanceId: target.whatsappInstanceId });
      return null;
    }
    return target;
  }

  private async sendAlerts(
    settings: ComplaintSettings,
    area: ComplaintArea,
    target: Target,
    today: ReturnType<typeof civilDateIn>,
    timeZone: string,
    now: Date,
  ): Promise<void> {
    if (!settings.sendEnabledAt) return;
    const { prisma } = this.deps;
    const since = new Date(Math.max(settings.sendEnabledAt.getTime(), now.getTime() - ALERT_MAX_AGE_MS));
    const rows = await prisma.complaint.findMany({
      where: {
        organizationId: settings.organizationId,
        isTest: false,
        area,
        severity: "pesada",
        reviewStatus: { not: "discarded" },
        alertedAt: null,
        createdAt: { gte: since },
      },
      include: complaintInclude,
    });
    if (rows.length === 0) return;
    const usedToday = await prisma.complaintDelivery.count({
      where: {
        organizationId: settings.organizationId,
        area,
        kind: "alert",
        createdAt: { gte: zonedTimeToUtc(timeZone, today, 0, 0) },
      },
    });
    const items = rows.map(serializeComplaint).sort(compareComplaints);
    for (const item of items.slice(0, Math.max(0, COMPLAINT_LIMITS.maxAlertsPerMorning - usedToday))) {
      const link = item.conversationId ? conversationLink(this.deps.webOrigin, item.conversationId) : null;
      const sent = await this.sendOnce(settings, area, "alert", item.id, target, buildHeavyAlert(item, link));
      if (sent) await prisma.complaint.update({ where: { id: item.id }, data: { alertedAt: new Date() } });
    }
  }

  private async sendWeekly(
    settings: ComplaintSettings,
    area: ComplaintArea,
    target: Target,
    timeZone: string,
    now: Date,
    time: { hour: number; minute: number },
  ): Promise<void> {
    const { prisma } = this.deps;
    const { organizationId } = settings;
    const week = lastReportWeek(now, timeZone, settings.reportWeekday);
    const dueAt = zonedTimeToUtc(timeZone, civilDateIn(timeZone, week.to), time.hour, time.minute);
    if (now < dueAt || now.getTime() - dueAt.getTime() > REPORT_GRACE_MS) return;
    // Ligar o envio depois da hora não dispara o relatório que já passou.
    if (!settings.sendEnabledAt || settings.sendEnabledAt > dueAt) return;

    const rows = await prisma.complaint.findMany({
      where: { organizationId, isTest: false, area, occurredAt: { gte: week.from, lt: week.to } },
      include: complaintInclude,
    });
    const text = buildWeeklyReport({
      area,
      week,
      summary: summarizeComplaints(rows.map(serializeComplaint)),
      incomplete: await this.weekIncomplete(organizationId, week),
      link: complaintsLink(this.deps.webOrigin, {
        area,
        from: civilKey(civilDateIn(timeZone, week.from)),
        to: civilKey(civilDateIn(timeZone, new Date(week.to.getTime() - 1))),
      }),
    });
    await this.sendOnce(settings, area, "weekly", week.key, target, text);
  }

  /**
   * A leitura cobriu a semana? Noite que falhou no meio e foi recuperada na
   * seguinte não conta: o que vale é a última ter terminado bem depois do fim
   * da semana, e a primeira de todas ter começado antes dela.
   */
  private async weekIncomplete(organizationId: string, week: ReportWeek): Promise<boolean> {
    const { prisma } = this.deps;
    const where = { organizationId, kind: "nightly" } as const;
    const last = await prisma.complaintRun.findFirst({
      where,
      orderBy: { startedAt: "desc" },
      select: { status: true, periodTo: true },
    });
    const first = await prisma.complaintRun.findFirst({
      where,
      orderBy: { periodFrom: "asc" },
      select: { periodFrom: true },
    });
    return !last || last.status !== "completed" || last.periodTo < week.to || !first || first.periodFrom > week.from;
  }

  /**
   * Cada envio tem UMA linha, gravada ANTES de mandar. Processo que morre no
   * meio deixa a linha em "sending", que nunca é repetida: um relatório a menos
   * é melhor que o mesmo relatório duas vezes no grupo.
   */
  private async sendOnce(
    settings: ComplaintSettings,
    area: ComplaintArea,
    kind: "alert" | "weekly",
    key: string,
    target: Target,
    text: string,
  ): Promise<boolean> {
    const { prisma, logger, audit } = this.deps;
    const { organizationId } = settings;
    const where = { organizationId_area_kind_key: { organizationId, area, kind, key } };
    try {
      await prisma.complaintDelivery.create({ data: { organizationId, area, kind, key } });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
      const retried = await prisma.complaintDelivery.updateMany({
        where: { organizationId, area, kind, key, status: "failed", attempts: { lt: MAX_ATTEMPTS } },
        data: { status: "sending", attempts: { increment: 1 } },
      });
      if (retried.count === 0) return false;
    }
    try {
      await postGroupNotice(
        { prisma, io: this.deps.io(), logger, provider: this.deps.provider },
        {
          organizationId,
          target,
          text,
          senderName: `Reclamações (${COMPLAINT_AREA_LABELS[area]})`,
          metadata: { origem: "complaints", area, kind },
        },
      );
    } catch (err) {
      logger.warn({ event: "complaint_report_send_failed", area, kind, error: String(err) });
      if (err instanceof GroupNoticeNotSentError) {
        await prisma.complaintDelivery.update({ where, data: { status: "failed" } });
        return false;
      }
      // Saiu no WhatsApp e falhou ao gravar na Inbox: conta como enviado.
    }
    await prisma.complaintDelivery.update({ where, data: { status: "sent" } });
    audit.record({
      organizationId,
      action: "complaints.report_sent",
      entityType: "conversation",
      entityId: target.id,
      metadata: { area, kind, key },
    });
    logger.info({ event: "complaint_report_sent", area, kind, conversationId: target.id });
    return true;
  }
}
