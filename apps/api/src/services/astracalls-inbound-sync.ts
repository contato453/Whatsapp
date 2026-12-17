import type { PrismaClient } from "@azvchat/database";
import type { AstraCallsProvider } from "@azvchat/whatsapp";
import type { Logger } from "pino";
import type { InstanceManager } from "./instance-manager.js";

const WATCH_OVERLAP_MS = 5 * 60 * 1000;
const HISTORY_MAX_CHATS = 400;
const HISTORY_MAX_PAGES = 20;
/**
 * Teto da releitura de 2 minutos quando ninguém configurou outro.
 * 80 deixava conversa ativa de fora: o CS passou de 125 num dia, e o corte
 * era nos primeiros da lista, sem olhar a atividade. 200 cobre esse volume
 * com folga; o teto absoluto é o da importação (400), para uma volta não
 * virar varredura de tudo.
 */
const DEFAULT_WATCH_MAX_CHATS = 200;
const WATCH_MAX_CHATS_CAP = HISTORY_MAX_CHATS;
const WATCH_MAX_PAGES = 3;
/**
 * Folga da retomada ao conectar: começa um pouco antes da última releitura
 * gravada, porque o relógio do AstraCalls e o nosso nunca batem ao segundo.
 */
const CATCH_UP_OVERLAP_MS = 5 * 60 * 1000;
/** Até onde a releitura de 2 minutos volta sozinha para cobrir um buraco. */
const GAP_MAX_MS = 24 * 60 * 60 * 1000;
/** Recuperação ao vivo recente: a tela de Conexões avisa que o webhook falhou. */
const RECOVERY_ALERT_MS = 30 * 60 * 1000;

export interface AstraCallsInboundSyncOptions {
  historyDays: number;
  intervalMs: number;
  liveWindowMs: number;
  /** Chats por volta da releitura, já ordenados pela atividade mais recente. */
  watchMaxChats?: number;
}

/** O que a tela de Conexões mostra sobre o recebimento de um número. */
export interface AstraCallsInboundHealth {
  /** Último evento que o webhook entregou (memória do processo). */
  lastWebhookAt: Date | null;
  /**
   * Última vez que a releitura achou mensagem RECENTE que o webhook não tinha
   * entregue, só quando foi há menos de 30 minutos. É o sinal de que o
   * webhook está falhando e as mensagens estão chegando com atraso.
   */
  recoveredLiveAt: Date | null;
  recoveredLiveCount: number;
}

/**
 * Segunda via do recebimento quando o webhook do AstraCalls não entrega.
 *
 * A cada volta: confere o sid, regrava o webhook se precisar e lê as
 * mensagens recentes guardadas no AstraCalls. O que já está no banco é
 * duplicata (o ingest ignora). O que é novo e recente segue o caminho ao
 * vivo (automação uma vez). O resto entra como histórico.
 */
export class AstraCallsInboundSync {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /**
   * Importação e releitura em conjuntos SEPARADOS, de propósito. Antes era um
   * só, e a importação de 30 dias (minutos, depois de cada deploy) fazia a
   * releitura pular aquele número durante todo o tempo: com o webhook falhando,
   * a mensagem do cliente esperava a importação acabar e, passados 15 minutos,
   * entrava como histórica (sem som, sem aparecer no chat aberto). As duas
   * podem ler a mesma mensagem ao mesmo tempo: a ingestão é idempotente.
   */
  private readonly importing = new Set<string>();
  private readonly watching = new Set<string>();
  private readonly recovered = new Map<string, { at: number; count: number }>();

  constructor(
    private readonly provider: AstraCallsProvider,
    private readonly prisma: PrismaClient,
    private readonly instances: InstanceManager,
    private readonly logger: Logger,
    private readonly options: AstraCallsInboundSyncOptions,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
    this.logger.info({
      event: "astracalls_inbound_sync_started",
      intervalMs: this.options.intervalMs,
      historyDays: this.options.historyDays,
    });
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Ao conectar: retoma de onde a última releitura parou. A marca fica no
   * BANCO (`astracallsSyncedAt`), e não em memória: em memória ela sumia a
   * cada deploy, e cada deploy reimportava 30 dias de todos os números. Só o
   * número que nunca foi lido recebe a janela inteira.
   */
  onConnected(instanceId: string, attempt = 0): void {
    void this.catchUpOnConnect(instanceId).then((started) => {
      if (!started && attempt < 5) {
        const timer = setTimeout(() => this.onConnected(instanceId, attempt + 1), 5_000);
        if (typeof timer.unref === "function") timer.unref();
      }
    });
  }

  private async catchUpOnConnect(instanceId: string): Promise<boolean> {
    if (this.importing.has(instanceId)) return true;
    let syncedAt: Date | null = null;
    try {
      const row = await this.prisma.whatsAppInstance.findUnique({
        where: { id: instanceId },
        select: { astracallsSyncedAt: true },
      });
      syncedAt = row?.astracallsSyncedAt ?? null;
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_marca_releitura_falhou", error: String(err) });
    }
    const fullWindow = Date.now() - clampDays(this.options.historyDays) * 24 * 60 * 60 * 1000;
    const since = syncedAt
      ? new Date(Math.max(fullWindow, syncedAt.getTime() - CATCH_UP_OVERLAP_MS))
      : new Date(fullWindow);
    return this.startImport(instanceId, since, syncedAt ? "retomada" : "historico").started;
  }

  /**
   * Importa as mensagens guardadas no AstraCalls (o botão de Conexões).
   * Responde na hora e trabalha em segundo plano: 30 dias não cabem num
   * request HTTP.
   */
  importHistory(
    instanceId: string,
    options?: { days?: number; force?: boolean },
  ): { started: boolean; reason?: "em_andamento" } {
    const days = clampDays(options?.days ?? this.options.historyDays);
    return this.startImport(instanceId, new Date(Date.now() - days * 24 * 60 * 60 * 1000), "historico");
  }

  /** Último webhook e última recuperação ao vivo, para a tela de Conexões. */
  health(instanceId: string): AstraCallsInboundHealth {
    const recovered = this.recovered.get(instanceId);
    const recent = recovered && Date.now() - recovered.at <= RECOVERY_ALERT_MS ? recovered : null;
    return {
      lastWebhookAt: this.provider.lastWebhookAt(instanceId),
      recoveredLiveAt: recent ? new Date(recent.at) : null,
      recoveredLiveCount: recent?.count ?? 0,
    };
  }

  private startImport(
    instanceId: string,
    since: Date,
    origem: "historico" | "retomada",
  ): { started: boolean; reason?: "em_andamento" } {
    if (this.importing.has(instanceId)) return { started: false, reason: "em_andamento" };
    this.importing.add(instanceId);
    void this.run(instanceId, {
      since,
      maxChats: HISTORY_MAX_CHATS,
      maxPages: HISTORY_MAX_PAGES,
      origem,
    }).finally(() => this.importing.delete(instanceId));
    return { started: true };
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // A coluna `provider` da instância nasce "qrcode" mesmo quando o
      // processo inteiro fala com o AstraCalls. Quem decide é o provider
      // em execução — este serviço só existe nesse caso — então a lista é
      // toda instância que não está desconectada.
      const instances = await this.prisma.whatsAppInstance.findMany({
        where: { status: { in: ["connected", "reconnecting"] } },
        select: { id: true, astracallsSyncedAt: true },
      });
      for (const instance of instances) {
        if (this.watching.has(instance.id)) continue;
        await this.watchOne(instance.id, instance.astracallsSyncedAt ?? null);
      }
    } catch (err) {
      this.logger.warn({ event: "astracalls_inbound_sync_falhou", error: String(err) });
    } finally {
      this.ticking = false;
    }
  }

  private watchLimit(): number {
    return clampWatchChats(this.options.watchMaxChats);
  }

  private async watchOne(instanceId: string, syncedAt: Date | null): Promise<void> {
    this.watching.add(instanceId);
    try {
      const nowMs = Date.now();
      const usual = nowMs - this.options.liveWindowMs - WATCH_OVERLAP_MS;
      // Buraco desde a última releitura (a API ou o AstraCalls ficaram fora e
      // o número seguiu "conectado", então ninguém chamou o connect): a
      // própria releitura volta até a marca. Só até um dia: além disso é
      // trabalho da importação, que não trava a releitura.
      const gapStart = syncedAt ? syncedAt.getTime() - CATCH_UP_OVERLAP_MS : null;
      const widened = gapStart != null && gapStart < usual && nowMs - gapStart <= GAP_MAX_MS;
      await this.run(instanceId, {
        since: new Date(widened ? gapStart : usual),
        maxChats: widened ? HISTORY_MAX_CHATS : this.watchLimit(),
        maxPages: widened ? HISTORY_MAX_PAGES : WATCH_MAX_PAGES,
        origem: "verificador",
      });
    } finally {
      this.watching.delete(instanceId);
    }
  }

  private async run(
    instanceId: string,
    opts: {
      since: Date;
      maxChats: number;
      maxPages: number;
      origem: "historico" | "retomada" | "verificador";
    },
  ): Promise<boolean> {
    // A marca gravada é o INÍCIO desta volta: o que chegar enquanto ela roda
    // fica depois da marca e entra na próxima retomada.
    const startedAt = new Date();
    try {
      await this.provider.reconcileSid(instanceId);
      await this.provider.ensureWebhook(instanceId);
      await this.provider.noteWebhookDlq(instanceId);
      const pulled = await this.provider.pullStoredMessages(instanceId, {
        since: opts.since,
        liveWindowMs: this.options.liveWindowMs,
        maxChats: opts.maxChats,
        maxPages: opts.maxPages,
      });
      let novas = 0;
      let historicas = 0;
      for (const message of pulled.messages) {
        const created = await this.instances.acceptProviderMessage(message);
        if (!created) continue;
        if (message.historical) historicas += 1;
        else novas += 1;
      }
      // Edições depois das mensagens: a original pode ter chegado nesta mesma
      // volta. Uma de cada vez, da mais velha para a mais nova, para a última
      // vencer. Edição que já está aplicada não faz nada (`applyEdit` compara).
      for (const edit of pulled.edits) {
        await this.instances.acceptProviderEdit(edit);
      }
      if (novas > 0 && opts.origem === "verificador") {
        this.recovered.set(instanceId, { at: Date.now(), count: novas });
      }
      if (!pulled.truncated) await this.markSynced(instanceId, startedAt, opts);
      if (novas > 0 || historicas > 0) {
        this.logger.warn({
          instanceId,
          event: "astracalls_mensagens_recuperadas",
          origem: opts.origem,
          aoVivo: novas,
          historicas,
          truncado: pulled.truncated,
        });
      } else if (pulled.truncated) {
        this.logger.warn({ instanceId, event: "astracalls_historico_truncado", origem: opts.origem });
      }
      return true;
    } catch (err) {
      this.logger.warn({
        instanceId,
        event: "astracalls_inbound_sync_instancia_falhou",
        origem: opts.origem,
        error: String(err),
      });
      return false;
    }
  }

  /**
   * Avança a marca só quando esta volta cobriu, SEM BURACO, o trecho desde a
   * marca anterior. A releitura de 2 minutos lê só os últimos 20 minutos: se
   * ela gravasse a marca sem conferir, depois de uma queda longa o connect
   * retomaria do "agora" e o buraco da queda nunca seria lido. Número que
   * nunca foi lido só ganha marca pela importação completa, senão a
   * releitura o marcaria antes e a importação inicial não aconteceria.
   */
  private async markSynced(
    instanceId: string,
    at: Date,
    opts: { since: Date; origem: "historico" | "retomada" | "verificador" },
  ): Promise<void> {
    const covered = { astracallsSyncedAt: { gte: opts.since } };
    try {
      await this.prisma.whatsAppInstance.updateMany({
        where: {
          id: instanceId,
          ...(opts.origem === "historico"
            ? { OR: [{ astracallsSyncedAt: null }, covered] }
            : covered),
        },
        data: { astracallsSyncedAt: at },
      });
    } catch (err) {
      // Sem a marca, o próximo connect só relê uma janela maior. Nada se perde.
      this.logger.warn({ instanceId, event: "astracalls_marca_releitura_falhou", error: String(err) });
    }
  }
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return 30;
  return Math.min(90, Math.max(1, Math.trunc(days)));
}

function clampWatchChats(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return DEFAULT_WATCH_MAX_CHATS;
  return Math.min(WATCH_MAX_CHATS_CAP, Math.max(1, Math.trunc(value)));
}
