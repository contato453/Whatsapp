import type { PrismaClient } from "@azvchat/database";
import { AUDIO_MP3_METADATA_KEY, withMediaPurged, type MediaPurgeReason } from "@azvchat/shared";
import type { Logger } from "pino";
import type { MediaStorage } from "../lib/media-storage.js";
import type { AuditService } from "../modules/audit/service.js";

/** De quanto em quanto a rotina procura mídia vencida. */
const TICK_MS = 60 * 60_000;
/**
 * Espera depois do boot antes da primeira volta: o deploy reinicia a API com
 * o escritório trabalhando, e as sessões de WhatsApp sendo retomadas, a
 * releitura do AstraCalls e as migrations já disputam o disco nesse minuto.
 */
const FIRST_RUN_DELAY_MS = 5 * 60_000;
/** Mensagens por consulta. */
const BATCH = 200;
/**
 * Teto por volta. A primeira volta depois de ligar a rotina encontra meses de
 * mídia acumulada; apagar tudo de uma vez seria uma rajada de escrita no disco
 * no meio do expediente. Em pedaços, o acumulado sai ao longo de algumas
 * horas, e daí em diante cada volta só pega o que venceu desde a anterior.
 */
const MAX_PER_RUN = 5_000;

export interface MediaRetentionResult {
  /** Mensagens cujo arquivo saiu e que ganharam a marca. */
  purged: number;
  /** Mensagens que ficaram como estavam porque o arquivo é usado por outra. */
  keptShared: number;
  /** Bytes liberados no disco. */
  bytesFreed: number;
}

/**
 * GUARDA DE MÍDIA: apaga do servidor o ARQUIVO das mensagens que venceram uma
 * das regras (`MediaRetentionRule`: toda mídia dos chips de backup, e vídeo de
 * qualquer número). A mensagem fica no histórico (texto, legenda, autor, data),
 * com a marca `mediaPurgedAt` e o motivo, para a bolha dizer por que o arquivo
 * foi removido.
 *
 * Por que existe: em 17/12/2026 o disco da VPS lotou (136 MB livres) e as
 * mensagens passaram a demorar para carregar. A mídia era quase tudo o que
 * ocupava (58 GB), e nada no sistema apagava mídia. O escritório decidiu
 * começar pelos chips de backup (12,6 GB naquele dia): eles recebem cópia do
 * que chega nos outros números, as conversas deles nascem arquivadas, e a
 * mídia velha deles é a que menos faz falta. No mesmo dia veio o vídeo de todos
 * os números (ver `MediaRetentionRule`). É irreversível, por decisão: não há
 * cópia em outro lugar.
 *
 * Regras que não são opcionais:
 * - na regra de backup, a marca `isBackup` decide tudo: quem marcar um chip de
 *   atendimento como backup apaga TODA a mídia velha dele na próxima volta;
 * - SÓ arquivos da PASTA DO PRÓPRIO NÚMERO. A mensagem pode apontar para a
 *   mídia de uma resposta rápida ou de um disparo, que é compartilhada com
 *   outras conversas; essas ficam sempre;
 * - arquivo que OUTRA mensagem também usa (encaminhar reaproveita a chave do
 *   storage) não sai, e a mensagem fica como está: apagar levaria junto a
 *   mídia de outra conversa, que a regra não alcançou;
 * - o banco é atualizado ANTES de o arquivo sair. Na ordem inversa, uma falha
 *   no meio deixaria mensagem apontando para arquivo que não existe, e a
 *   conversa daria erro ao abrir. Nesta ordem, o pior caso é um arquivo órfão
 *   ocupando espaço, que é o problema que já tínhamos;
 * - sem evento de tempo real: só sai o que tem meses, que ninguém está olhando
 *   agora; quem abrir a conversa depois recebe o estado novo.
 */
/**
 * UMA REGRA DE GUARDA: quais números, quais tipos e depois de quantos dias.
 *
 * - `backup`: TODA mídia dos chips de backup (decisão de 17/12/2026);
 * - `video`: só VÍDEO, de QUALQUER número, inclusive os de atendimento. Veio
 *   depois, no mesmo dia: vídeo é o tipo que mais pesa e o que a equipe menos
 *   reabre meses depois, e com ele fotos, áudios e PDFs dos números de
 *   atendimento ficam — são os que viram comprovante.
 *
 * As garantias do topo da classe valem para as duas: a regra só escolhe o QUE
 * vence, nunca relaxa o COMO se apaga.
 */
export interface MediaRetentionRule {
  reason: MediaPurgeReason;
  days: number;
  /** Só números com `isBackup`. Falso = todos os números. */
  backupOnly: boolean;
  /** Só estes tipos de mensagem. Nulo = qualquer tipo com arquivo. */
  types: Array<"video"> | null;
}

export function mediaRetentionRules(config: { backupDays: number; videoDays: number }): MediaRetentionRule[] {
  const rules: MediaRetentionRule[] = [];
  if (config.backupDays > 0) {
    rules.push({ reason: "backup", days: config.backupDays, backupOnly: true, types: null });
  }
  if (config.videoDays > 0) {
    rules.push({ reason: "video", days: config.videoDays, backupOnly: false, types: ["video"] });
  }
  return rules;
}

export class MediaRetentionWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstRun: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: MediaStorage,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    private readonly rules: MediaRetentionRule[],
  ) {}

  start(): void {
    if (this.rules.length === 0) {
      this.logger.info({ event: "media_retention_disabled" });
      return;
    }
    if (this.timer) return;
    this.firstRun = setTimeout(() => void this.tick(), FIRST_RUN_DELAY_MS);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.logger.info({
      event: "media_retention_started",
      rules: this.rules.map((rule) => ({ reason: rule.reason, days: rule.days })),
      intervalMs: TICK_MS,
    });
  }

  stop(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.logger.error({ event: "media_retention_failed", error: String(err) });
    } finally {
      this.running = false;
    }
  }

  /** Uma volta completa. Pública para o teste chamar sem relógio. */
  async runOnce(now: Date = new Date()): Promise<MediaRetentionResult> {
    const total: MediaRetentionResult = { purged: 0, keptShared: 0, bytesFreed: 0 };
    for (const rule of this.rules) {
      if (total.purged >= MAX_PER_RUN) break;
      const cutoff = new Date(now.getTime() - rule.days * 24 * 60 * 60_000);
      const instances = await this.prisma.whatsAppInstance.findMany({
        where: rule.backupOnly ? { isBackup: true } : {},
        select: { id: true, organizationId: true },
      });

      for (const instance of instances) {
        const result = await this.purgeInstance(instance.id, rule, cutoff, now, MAX_PER_RUN - total.purged);
        total.purged += result.purged;
        total.keptShared += result.keptShared;
        total.bytesFreed += result.bytesFreed;
        if (result.purged > 0) {
          this.audit.record({
            organizationId: instance.organizationId,
            action: "media.retention_purged",
            entityType: "whatsapp_instance",
            entityId: instance.id,
            metadata: {
              reason: rule.reason,
              days: rule.days,
              messages: result.purged,
              bytesFreed: result.bytesFreed,
            },
          });
        }
        if (total.purged >= MAX_PER_RUN) break;
      }
    }

    if (total.purged > 0 || total.keptShared > 0) {
      this.logger.info({ event: "media_retention_run", ...total });
    }
    return total;
  }

  private async purgeInstance(
    instanceId: string,
    rule: MediaRetentionRule,
    cutoff: Date,
    now: Date,
    budget: number,
  ): Promise<MediaRetentionResult> {
    const result: MediaRetentionResult = { purged: 0, keptShared: 0, bytesFreed: 0 };
    const ownFolder = `${instanceId}/`;
    // Mensagem que ficou de pé por arquivo compartilhado continua casando
    // com a consulta; sem pular por id, o laço a reencontraria para sempre.
    const kept: string[] = [];

    while (result.purged < budget) {
      const batch = await this.prisma.message.findMany({
        where: {
          conversation: { whatsappInstanceId: instanceId },
          mediaUrl: { startsWith: ownFolder },
          timestamp: { lt: cutoff },
          ...(rule.types ? { type: { in: rule.types } } : {}),
          ...(kept.length > 0 ? { id: { notIn: kept } } : {}),
        },
        orderBy: { timestamp: "asc" },
        take: Math.min(BATCH, budget - result.purged),
        select: { id: true, mediaUrl: true, metadata: true },
      });
      if (batch.length === 0) break;

      // UMA consulta para o lote inteiro: quais destes arquivos alguma
      // mensagem de FORA do lote também usa (o encaminhamento reaproveita a
      // chave). Esses ficam, e a mensagem junto.
      const keys = batch.map((message) => message.mediaUrl as string);
      const shared = await this.prisma.message.findMany({
        where: { mediaUrl: { in: keys }, id: { notIn: batch.map((message) => message.id) } },
        select: { mediaUrl: true },
      });
      const sharedKeys = new Set(shared.map((row) => row.mediaUrl as string));

      for (const message of batch) {
        const key = message.mediaUrl as string;
        if (sharedKeys.has(key)) {
          kept.push(message.id);
          result.keptShared += 1;
          continue;
        }
        const files = [key, ...extraKeys(message.metadata)].filter((file) => file.startsWith(ownFolder));
        // Banco primeiro, arquivo depois (ver o topo da classe).
        await this.prisma.message.update({
          where: { id: message.id },
          data: { mediaUrl: null, metadata: withMediaPurged(message.metadata, now, rule.reason) as object },
        });
        result.purged += 1;
        for (const file of files) {
          try {
            result.bytesFreed += await this.storage.remove(file);
          } catch (err) {
            // A mensagem já está marcada; o arquivo vira órfão, e só ocupa
            // espaço. Sem chave nem conteúdo no log: só o id e o motivo.
            this.logger.warn({
              event: "media_retention_remove_failed",
              messageId: message.id,
              error: String(err),
            });
          }
        }
      }
    }
    return result;
  }
}

/** As outras chaves de storage que a mensagem guarda no `metadata`. */
function extraKeys(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object") return [];
  const value = metadata as Record<string, unknown>;
  return [value[AUDIO_MP3_METADATA_KEY], value.originalMediaUrl].filter(
    (key): key is string => typeof key === "string" && key.length > 0,
  );
}
