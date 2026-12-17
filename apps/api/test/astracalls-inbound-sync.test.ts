import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@azvchat/database";
import type { AstraCallsProvider } from "@azvchat/whatsapp";
import type { NormalizedMessage } from "@azvchat/shared";
import type { Logger } from "pino";
import { AstraCallsInboundSync } from "../src/services/astracalls-inbound-sync.js";
import type { InstanceManager } from "../src/services/instance-manager.js";

/**
 * As mensagens demoravam a chegar (relato de 16/12/2026) porque, com o
 * webhook falhando, a única via era a releitura de 2 minutos, e ela parava
 * enquanto a importação de 30 dias rodava, importação que voltava a cada
 * deploy porque a marca dela ficava em memória.
 */

const INSTANCE_ID = "30251367-2222-4222-8222-222222222222";
const MINUTO = 60_000;

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as Logger;

interface Pull {
  since: Date;
  maxChats: number;
}

function montar(opts: { syncedAt: Date | null; watchMaxChats?: number }) {
  const pulls: Pull[] = [];
  let soltarImportacao: (() => void) | null = null;
  let segurarProxima = false;
  const linha = { id: INSTANCE_ID, astracallsSyncedAt: opts.syncedAt };
  const updates: Array<{ where: Record<string, unknown>; data: { astracallsSyncedAt: Date } }> = [];

  const provider = {
    reconcileSid: async () => ({ sid: "sid", remapped: false }),
    ensureWebhook: async () => undefined,
    noteWebhookDlq: async () => undefined,
    lastWebhookAt: () => null,
    pullStoredMessages: async (_id: string, pull: Pull) => {
      pulls.push({ since: pull.since, maxChats: pull.maxChats });
      if (segurarProxima) {
        segurarProxima = false;
        await new Promise<void>((resolve) => {
          soltarImportacao = resolve;
        });
      }
      return { messages: [] as NormalizedMessage[], edits: [], truncated: false };
    },
  } as unknown as AstraCallsProvider;

  const prisma = {
    whatsAppInstance: {
      findMany: async () => [linha],
      findUnique: async () => ({ astracallsSyncedAt: linha.astracallsSyncedAt }),
      updateMany: async (args: { where: Record<string, unknown>; data: { astracallsSyncedAt: Date } }) => {
        updates.push(args);
        const where = args.where as {
          astracallsSyncedAt?: { gte: Date };
          OR?: Array<{ astracallsSyncedAt: null | { gte: Date } }>;
        };
        const cobre = (cond: { gte: Date } | null | undefined) =>
          cond === null
            ? linha.astracallsSyncedAt === null
            : cond != null && linha.astracallsSyncedAt != null && linha.astracallsSyncedAt >= cond.gte;
        const ok = where.OR
          ? where.OR.some((alt) => cobre(alt.astracallsSyncedAt))
          : cobre(where.astracallsSyncedAt);
        if (ok) linha.astracallsSyncedAt = args.data.astracallsSyncedAt;
        return { count: ok ? 1 : 0 };
      },
    },
  } as unknown as PrismaClient;

  const instances = {
    acceptProviderMessage: async () => false,
    acceptProviderEdit: async () => undefined,
  } as unknown as InstanceManager;

  const sync = new AstraCallsInboundSync(provider, prisma, instances, silentLogger, {
    historyDays: 30,
    intervalMs: 120_000,
    liveWindowMs: 15 * MINUTO,
    watchMaxChats: opts.watchMaxChats,
  });
  return {
    sync,
    pulls,
    linha,
    updates,
    segurarImportacao: () => {
      segurarProxima = true;
    },
    soltarImportacao: () => soltarImportacao?.(),
  };
}

async function esperar(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("releitura do AstraCalls", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T17:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("depois do deploy, o connect retoma da marca gravada, não de 30 dias atrás", async () => {
    const marca = new Date(Date.now() - 10 * MINUTO);
    const t = montar({ syncedAt: marca });
    t.sync.onConnected(INSTANCE_ID);
    await esperar();
    expect(t.pulls).toHaveLength(1);
    // Marca menos a folga de 5 minutos.
    expect(t.pulls[0]!.since.getTime()).toBe(marca.getTime() - 5 * MINUTO);
  });

  it("número nunca lido ganha a importação completa", async () => {
    const t = montar({ syncedAt: null });
    t.sync.onConnected(INSTANCE_ID);
    await esperar();
    expect(t.pulls).toHaveLength(1);
    expect(Date.now() - t.pulls[0]!.since.getTime()).toBe(30 * 24 * 60 * MINUTO);
    // A importação completa grava a marca.
    expect(t.linha.astracallsSyncedAt).not.toBeNull();
  });

  it("a releitura de 2 minutos não para enquanto a importação roda", async () => {
    const t = montar({ syncedAt: null });
    t.segurarImportacao();
    t.sync.onConnected(INSTANCE_ID);
    await esperar();
    expect(t.pulls).toHaveLength(1);
    // A volta da releitura acontece com a importação ainda pendurada.
    await (t.sync as unknown as { tick(): Promise<void> }).tick();
    expect(t.pulls).toHaveLength(2);
    t.soltarImportacao();
    await esperar();
  });

  it("a releitura não grava marca em número que nunca foi importado", async () => {
    const t = montar({ syncedAt: null });
    await (t.sync as unknown as { tick(): Promise<void> }).tick();
    expect(t.linha.astracallsSyncedAt).toBeNull();
  });

  it("depois de um buraco, a própria releitura volta até a marca", async () => {
    const marca = new Date(Date.now() - 3 * 60 * MINUTO);
    const t = montar({ syncedAt: marca });
    await (t.sync as unknown as { tick(): Promise<void> }).tick();
    expect(t.pulls[0]!.since.getTime()).toBe(marca.getTime() - 5 * MINUTO);
    // Cobriu o buraco: a marca avança.
    expect(t.linha.astracallsSyncedAt!.getTime()).toBe(Date.now());
  });

  it("releitura comum lê só a janela ao vivo e mantém a marca em dia", async () => {
    const marca = new Date(Date.now() - 2 * MINUTO);
    const t = montar({ syncedAt: marca });
    await (t.sync as unknown as { tick(): Promise<void> }).tick();
    expect(Date.now() - t.pulls[0]!.since.getTime()).toBe(20 * MINUTO);
    expect(t.linha.astracallsSyncedAt!.getTime()).toBe(Date.now());
    expect(t.pulls[0]!.maxChats).toBe(200);
  });

  it("o teto da releitura é configurável e não passa de 400", async () => {
    const marca = new Date(Date.now() - 2 * MINUTO);
    const configurado = montar({ syncedAt: marca, watchMaxChats: 150 });
    await (configurado.sync as unknown as { tick(): Promise<void> }).tick();
    expect(configurado.pulls[0]!.maxChats).toBe(150);

    const estourado = montar({ syncedAt: marca, watchMaxChats: 900 });
    await (estourado.sync as unknown as { tick(): Promise<void> }).tick();
    expect(estourado.pulls[0]!.maxChats).toBe(400);
  });
});
