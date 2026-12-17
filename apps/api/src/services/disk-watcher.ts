import { statfs } from "node:fs/promises";
import type { PrismaClient } from "@azvchat/database";
import { DISK_ALERT_PERCENT, RealtimeEvents, diskUsedPercent, type DiskStatusDto } from "@azvchat/shared";
import type { Logger } from "pino";
import type { Server } from "socket.io";
import { orgRoom } from "../realtime/socket.js";

/** De quanto em quanto o disco é medido. `statfs` é uma chamada de sistema, não varre arquivo. */
const TICK_MS = 5 * 60_000;
/** Enquanto o disco segue acima do limite, o log repete o aviso nesta cadência. */
const LOG_REPEAT_MS = 60 * 60_000;

/**
 * Mede o disco onde as MÍDIAS são gravadas. É o mesmo disco do banco na VPS (os
 * dois volumes estão em /var/lib/docker), e é a pasta que de fato cresce: medir
 * ali, e não na raiz do container, mede o que vai lotar.
 */
export async function readDiskStatus(path: string, now: Date = new Date()): Promise<DiskStatusDto> {
  const stats = await statfs(path);
  const usedPercent = diskUsedPercent(stats.blocks, stats.bfree, stats.bavail);
  return {
    usedPercent,
    availableBytes: stats.bavail * stats.bsize,
    totalBytes: stats.blocks * stats.bsize,
    alert: usedPercent >= DISK_ALERT_PERCENT,
    checkedAt: now.toISOString(),
  };
}

/**
 * VIGIA DO DISCO: a cada 5 minutos mede e, acima de `DISK_ALERT_PERCENT`, avisa
 * os administradores pela sala da organização (`system:disk`). Quando volta para
 * baixo, manda a leitura com `alert: false`, e é ela que apaga a faixa da tela.
 *
 * Nasceu do disco lotado de 17/12/2026, que ninguém viu chegar (ver o shared,
 * `system-disk.ts`). A tela também pergunta na carga (`GET /system/disk`), então
 * quem entra com o disco já cheio vê o aviso sem esperar a próxima medição.
 *
 * O disco é do SERVIDOR, não de uma organização: o aviso vai para a sala de
 * todas, porque quem administra qualquer uma delas está no mesmo servidor e é
 * afetado igual. Falhar ao medir só vira log: aviso é acessório, nunca derruba
 * a API.
 */
export class DiskWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private wasAlert = false;
  private lastLogAt = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly io: () => Server | undefined,
    private readonly logger: Logger,
    private readonly path: string,
    /** Injetável só para o teste simular disco cheio sem encher disco nenhum. */
    private readonly read: (path: string, now: Date) => Promise<DiskStatusDto> = readDiskStatus,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Uma medição. Pública para o teste chamar sem relógio. */
  async tick(now: Date = new Date()): Promise<DiskStatusDto | null> {
    let status: DiskStatusDto;
    try {
      status = await this.read(this.path, now);
    } catch (err) {
      this.logger.warn({ event: "disk_status_failed", error: String(err) });
      return null;
    }

    if (status.alert && (!this.wasAlert || now.getTime() - this.lastLogAt >= LOG_REPEAT_MS)) {
      this.logger.warn({
        event: "disk_space_low",
        usedPercent: status.usedPercent,
        availableBytes: status.availableBytes,
      });
      this.lastLogAt = now.getTime();
    } else if (!status.alert && this.wasAlert) {
      this.logger.info({ event: "disk_space_recovered", usedPercent: status.usedPercent });
    }

    // Emite enquanto está acima (a faixa atualiza o número sozinha) e UMA vez
    // ao voltar para baixo (a faixa some). Abaixo do limite, sem novidade,
    // não há o que dizer a ninguém.
    if (status.alert || this.wasAlert) await this.emit(status);
    this.wasAlert = status.alert;
    return status;
  }

  private async emit(status: DiskStatusDto): Promise<void> {
    const io = this.io();
    if (!io) return;
    try {
      const organizations = await this.prisma.organization.findMany({ select: { id: true } });
      for (const organization of organizations) {
        io.to(orgRoom(organization.id)).emit(RealtimeEvents.SystemDisk, status);
      }
    } catch (err) {
      this.logger.warn({ event: "disk_status_emit_failed", error: String(err) });
    }
  }
}
