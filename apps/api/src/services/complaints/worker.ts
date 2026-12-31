import type { ComplaintSettings } from "@azvchat/database";
import {
  COMPLAINT_AREAS,
  COMPLAINT_AREA_LABELS,
  COMPLAINT_LIMITS,
  type ComplaintArea,
} from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import { loadAttendanceSettings } from "../../lib/attendance-settings.js";
import { reportExposure } from "../../lib/complaints/access.js";
import { civilKey } from "../../lib/complaints/report.js";
import { GroupNoticeNotSentError, postGroupNotice } from "../../lib/group-notice.js";
import type { AuditService } from "../../modules/audit/service.js";
import {
  addCivilDays,
  civilDateIn,
  safeTimeZone,
  weekdayOf,
  zonedTimeToUtc,
  type CivilDate,
} from "../../modules/dashboard/metrics.js";
import { composeDailyReport, type DailyReportDeps } from "./daily-report.js";
import { ComplaintReviewer, type ComplaintReviewerDeps } from "./reviewer.js";

/**
 * O RELÓGIO DO AGENTE REVISOR: lê as conversas uma vez por dia e, com o envio
 * ligado, manda o relatório de segunda a sexta na hora configurada.
 *
 * Com o envio ligado a leitura roda MINUTOS ANTES do relatório, e não de
 * madrugada: às 19h a equipe quer o dia de hoje. O que chega depois disso, e o
 * fim de semana, entra no relatório do próximo dia útil, porque ele cobre tudo
 * que foi encontrado desde o último que saiu.
 *
 * Todo o estado está no banco (dia da última leitura, marca por conversa e uma
 * linha por envio), então deploy e reinício não repetem nem pulam nada. A API
 * roda em instância única, como o resto dos workers daqui.
 */
/** Um minuto: "às 19h" não pode virar 19h05. */
const TICK_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_BACKLOG_MS = 7 * DAY_MS;
/** Servidor fora do ar na hora ainda manda até aqui; depois, vai no seguinte. */
const REPORT_GRACE_MS = 2 * HOUR_MS;
/** Leitura que falhou antes do relatório é tentada de novo; as marcas pulam o que já foi lido. */
const MAX_READS_PER_REPORT = 3;
const MAX_ATTEMPTS = 3;

export interface ComplaintWorkerDeps extends ComplaintReviewerDeps {
  provider: WhatsAppProvider;
  audit: AuditService;
  azevedoOs: DailyReportDeps["azevedoOs"];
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
        await this.read(settings, timeZone, now);
        // Só depois da leitura: relatório com ela pela metade sairia errado.
        if (settings.sendEnabled) await this.deliver(settings, timeZone, now);
      }
    } catch (err) {
      this.deps.logger.error({ event: "complaint_tick_failed", error: String(err) });
    } finally {
      this.running = false;
    }
  }

  /** Hora do relatório de hoje, e a da leitura que vem antes dele. */
  private reportTimes(settings: ComplaintSettings, timeZone: string, today: CivilDate) {
    const [hour, minute] = settings.sendTime.split(":").map(Number);
    const sendAt = zonedTimeToUtc(timeZone, today, hour ?? 19, minute ?? 0);
    return { sendAt, readAt: new Date(sendAt.getTime() - COMPLAINT_LIMITS.readLeadMinutes * 60_000) };
  }

  private async read(settings: ComplaintSettings, timeZone: string, now: Date): Promise<void> {
    const { prisma } = this.deps;
    const { organizationId } = settings;
    const today = civilDateIn(timeZone, now);
    const { readAt } = this.reportTimes(settings, timeZone, today);
    // A trava leva a hora quando a leitura é a do relatório: ligar o envio num
    // dia já lido de madrugada precisa ler de novo, senão ele sairia sem o dia.
    const key = settings.sendEnabled ? `${civilKey(today)} ${settings.sendTime}` : civilKey(today);
    if (settings.lastNightlyDate === key) return;
    if (!settings.sendEnabled && settings.lastNightlyDate?.startsWith(key)) return;
    if (now < (settings.sendEnabled ? readAt : zonedTimeToUtc(timeZone, today, COMPLAINT_LIMITS.nightlyHour, 0))) return;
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
    if (settings.sendEnabled) await this.retryFailedRead(settings, runId, readAt);
  }

  /** IA fora do ar às 18h50 não pode custar o relatório das 19h. */
  private async retryFailedRead(settings: ComplaintSettings, runId: string, readAt: Date): Promise<void> {
    const { prisma } = this.deps;
    const run = await prisma.complaintRun.findUnique({
      where: { id: runId },
      select: { status: true, failureReason: true },
    });
    // Teto de custo não é queda: repetir só gastaria mais.
    if (!run || run.status === "completed" || run.failureReason === "cost_cap") return;
    const tries = await prisma.complaintRun.count({
      where: { organizationId: settings.organizationId, kind: "nightly", periodTo: { gte: readAt } },
    });
    if (tries < MAX_READS_PER_REPORT) {
      await prisma.complaintSettings.update({ where: { id: settings.id }, data: { lastNightlyDate: null } });
    }
  }

  private async deliver(settings: ComplaintSettings, timeZone: string, now: Date): Promise<void> {
    const today = civilDateIn(timeZone, now);
    const weekday = weekdayOf(today);
    if (weekday === 0 || weekday === 6) return;
    const { sendAt, readAt } = this.reportTimes(settings, timeZone, today);
    if (now < sendAt || now.getTime() - sendAt.getTime() > REPORT_GRACE_MS) return;
    // Ligar o envio depois da hora não dispara o relatório que já passou.
    if (!settings.sendEnabledAt || settings.sendEnabledAt > sendAt) return;

    const targets: Record<ComplaintArea, string | null> = {
      cs: settings.csConversationId,
      financeiro: settings.financeiroConversationId,
    };
    for (const area of COMPLAINT_AREAS) {
      if (!targets[area] || !(await this.stillDue(settings.organizationId, area, civilKey(today)))) continue;
      const target = await this.readyTarget(settings, area, targets[area]);
      if (target) await this.sendDaily(settings, area, target, today, readAt, timeZone);
    }
  }

  /** Antes de montar o texto, que chama a IA: a volta de cada minuto repetiria. */
  private async stillDue(organizationId: string, area: ComplaintArea, key: string): Promise<boolean> {
    const row = await this.deps.prisma.complaintDelivery.findUnique({
      where: { organizationId_area_kind_key: { organizationId, area, kind: "daily", key } },
    });
    return !row || (row.status === "failed" && row.attempts < MAX_ATTEMPTS);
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

  private async sendDaily(
    settings: ComplaintSettings,
    area: ComplaintArea,
    target: Target,
    today: CivilDate,
    readAt: Date,
    timeZone: string,
  ): Promise<void> {
    const { prisma } = this.deps;
    const { organizationId } = settings;
    // Só o que SAIU: relatório que falhou deixa o dia dele para o seguinte.
    const last = await prisma.complaintDelivery.findFirst({
      where: { organizationId, area, kind: "daily", status: "sent" },
      orderBy: { createdAt: "desc" },
    });
    const dayStart = zonedTimeToUtc(timeZone, today, 0, 0);
    const from = last?.createdAt ?? dayStart;
    const lastDay = last ? civilDateIn(timeZone, last.createdAt) : null;
    const lastRun = await prisma.complaintRun.findFirst({
      where: { organizationId, kind: "nightly" },
      orderBy: { startedAt: "desc" },
      select: { status: true, periodTo: true },
    });
    const text = await composeDailyReport(this.deps, {
      organizationId,
      area,
      day: today,
      since: lastDay && civilKey(lastDay) !== civilKey(addCivilDays(today, -1)) ? lastDay : null,
      // Pela hora em que foi ENCONTRADA: mensagem que chegou atrasada ao
      // AZVCHAT teria ficado entre um relatório e outro. No primeiro não há
      // "desde o último", e a leitura da madrugada já trouxe o dia anterior.
      period: last
        ? [{ createdAt: { gt: from } }, { repeatedAt: { gt: from } }]
        : [{ occurredAt: { gte: from } }, { repeatedAt: { gte: from } }],
      from,
      incomplete: !lastRun || lastRun.status !== "completed" || lastRun.periodTo < readAt,
    });
    await this.sendOnce(settings, area, civilKey(today), target, text);
  }

  /**
   * Cada envio tem UMA linha, gravada ANTES de mandar. Processo que morre no
   * meio deixa a linha em "sending", que nunca é repetida: um relatório a menos
   * é melhor que o mesmo relatório duas vezes no grupo.
   */
  private async sendOnce(
    settings: ComplaintSettings,
    area: ComplaintArea,
    key: string,
    target: Target,
    text: string,
  ): Promise<void> {
    const { prisma, logger, audit } = this.deps;
    const { organizationId } = settings;
    const kind = "daily";
    const where = { organizationId_area_kind_key: { organizationId, area, kind, key } };
    try {
      await prisma.complaintDelivery.create({ data: { organizationId, area, kind, key } });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
      const retried = await prisma.complaintDelivery.updateMany({
        where: { organizationId, area, kind, key, status: "failed", attempts: { lt: MAX_ATTEMPTS } },
        data: { status: "sending", attempts: { increment: 1 } },
      });
      if (retried.count === 0) return;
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
        return;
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
  }
}
