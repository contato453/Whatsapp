import type { PrismaClient } from "@azvchat/database";
import type { AstraCallsProvider } from "@azvchat/whatsapp";
import type { Logger } from "pino";
import type { InstanceManager } from "./instance-manager.js";

const WATCH_OVERLAP_MS = 5 * 60 * 1000;
const HISTORY_MAX_CHATS = 400;
const HISTORY_MAX_PAGES = 20;
const WATCH_MAX_CHATS = 80;
const WATCH_MAX_PAGES = 3;
/** Não repete a importação de 30 dias a cada reconexão rápida. O botão força. */
const HISTORY_COOLDOWN_MS = 60 * 60 * 1000;

export interface AstraCallsInboundSyncOptions {
  historyDays: number;
  intervalMs: number;
  liveWindowMs: number;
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
  private readonly running = new Set<string>();
  private readonly historyImportedAt = new Map<string, number>();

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

  /** Ao conectar: traz a janela de histórico uma vez por hora. */
  onConnected(instanceId: string, attempt = 0): void {
    const last = this.historyImportedAt.get(instanceId) ?? 0;
    if (Date.now() - last < HISTORY_COOLDOWN_MS) return;
    const result = this.importHistory(instanceId);
    if (!result.started && attempt < 5) {
      const timer = setTimeout(() => this.onConnected(instanceId, attempt + 1), 5_000);
      if (typeof timer.unref === "function") timer.unref();
    }
  }

  /**
   * Importa as mensagens guardadas no AstraCalls. Responde na hora e trabalha
   * em segundo plano: 30 dias não cabem num request HTTP.
   */
  importHistory(
    instanceId: string,
    options?: { days?: number; force?: boolean },
  ): { started: boolean; reason?: "em_andamento" } {
    if (this.running.has(instanceId)) return { started: false, reason: "em_andamento" };
    if (!options?.force) {
      const last = this.historyImportedAt.get(instanceId) ?? 0;
      if (Date.now() - last < HISTORY_COOLDOWN_MS) return { started: false, reason: "em_andamento" };
    }
    const days = clampDays(options?.days ?? this.options.historyDays);
    this.running.add(instanceId);
    void this.run(instanceId, {
      since: new Date(Date.now() - days * 24 * 60 * 60 * 1000),
      maxChats: HISTORY_MAX_CHATS,
      maxPages: HISTORY_MAX_PAGES,
      origem: "historico",
    })
      .then((ok) => {
        if (ok) this.historyImportedAt.set(instanceId, Date.now());
      })
      .finally(() => this.running.delete(instanceId));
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
        select: { id: true },
      });
      for (const instance of instances) {
        if (this.running.has(instance.id)) continue;
        await this.watchOne(instance.id);
      }
    } catch (err) {
      this.logger.warn({ event: "astracalls_inbound_sync_falhou", error: String(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async watchOne(instanceId: string): Promise<void> {
    this.running.add(instanceId);
    try {
      const since = new Date(Date.now() - this.options.liveWindowMs - WATCH_OVERLAP_MS);
      await this.run(instanceId, {
        since,
        maxChats: WATCH_MAX_CHATS,
        maxPages: WATCH_MAX_PAGES,
        origem: "verificador",
      });
    } finally {
      this.running.delete(instanceId);
    }
  }

  private async run(
    instanceId: string,
    opts: { since: Date; maxChats: number; maxPages: number; origem: "historico" | "verificador" },
  ): Promise<boolean> {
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
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return 30;
  return Math.min(90, Math.max(1, Math.trunc(days)));
}
