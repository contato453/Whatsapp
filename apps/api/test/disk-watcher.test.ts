import { tmpdir } from "node:os";
import type { PrismaClient } from "@azvchat/database";
import { DISK_ALERT_PERCENT, RealtimeEvents, diskUsedPercent, type DiskStatusDto } from "@azvchat/shared";
import pino from "pino";
import type { Server } from "socket.io";
import { describe, expect, it } from "vitest";
import { DiskWatcher, readDiskStatus } from "../src/services/disk-watcher.js";

describe("diskUsedPercent", () => {
  it("conta como o df: a reserva do root não é espaço livre", () => {
    // 100 blocos, 6 livres no total, mas só 1 disponível para processo comum:
    // o painel diria 94%, o df diz 99% — e é o df que vale para o banco.
    expect(diskUsedPercent(100, 6, 1)).toBe(99);
  });
  it("arredonda para cima, como o df", () => {
    expect(diskUsedPercent(1000, 109, 109)).toBe(90); // 89,1%
  });
  it("disco vazio ou leitura sem blocos não divide por zero", () => {
    expect(diskUsedPercent(0, 0, 0)).toBe(0);
  });
});

describe("readDiskStatus", () => {
  it("lê o disco de verdade e decide o alerta pelo limite", async () => {
    const status = await readDiskStatus(tmpdir());
    expect(status.totalBytes).toBeGreaterThan(0);
    expect(status.alert).toBe(status.usedPercent >= DISK_ALERT_PERCENT);
  });
});

describe("DiskWatcher", () => {
  function setup(readings: number[]) {
    const emitted: Array<{ room: string; event: string; payload: DiskStatusDto }> = [];
    const io = {
      to: (room: string) => ({
        emit: (event: string, payload: DiskStatusDto) => emitted.push({ room, event, payload }),
      }),
    } as unknown as Server;
    const prisma = {
      organization: { findMany: async () => [{ id: "org-1" }] },
    } as unknown as PrismaClient;
    let call = 0;
    const read = async (_path: string, now: Date): Promise<DiskStatusDto> => {
      const usedPercent = readings[call++] ?? 0;
      return {
        usedPercent,
        availableBytes: 1,
        totalBytes: 100,
        alert: usedPercent >= DISK_ALERT_PERCENT,
        checkedAt: now.toISOString(),
      };
    };
    const watcher = new DiskWatcher(prisma, () => io, pino({ level: "silent" }), "/x", read);
    return { watcher, emitted };
  }

  it("abaixo do limite não avisa ninguém", async () => {
    const { watcher, emitted } = setup([50, 89]);
    await watcher.tick();
    await watcher.tick();
    expect(emitted).toHaveLength(0);
  });

  it("acima do limite avisa a sala de administrador, e avisa de novo ao voltar para baixo", async () => {
    const { watcher, emitted } = setup([91, 95, 80, 70]);
    for (let i = 0; i < 4; i++) await watcher.tick();
    expect(emitted.map((item) => item.payload.usedPercent)).toEqual([91, 95, 80]);
    expect(emitted.every((item) => item.room === "org:org-1")).toBe(true);
    expect(emitted.every((item) => item.event === RealtimeEvents.SystemDisk)).toBe(true);
    // A leitura de volta para baixo é a que apaga a faixa.
    expect(emitted[2]?.payload.alert).toBe(false);
  });

  it("falha ao medir não derruba nada", async () => {
    const emitted: unknown[] = [];
    const watcher = new DiskWatcher(
      {} as PrismaClient,
      () => ({ to: () => ({ emit: () => emitted.push(1) }) }) as unknown as Server,
      pino({ level: "silent" }),
      "/x",
      async () => {
        throw new Error("EACCES");
      },
    );
    await expect(watcher.tick()).resolves.toBeNull();
    expect(emitted).toHaveLength(0);
  });
});
