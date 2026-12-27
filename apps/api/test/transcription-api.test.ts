import { beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { PrismaClient } from "@azvchat/database";
import { estimateTranscriptionCostMicros } from "@azvchat/shared";
import { registerErrorHandler } from "../src/lib/errors.js";
import { hashReadApiKey } from "../src/modules/integrations/read-api.js";
import { registerTranscriptionApiRoutes } from "../src/modules/integrations/transcription-api.js";
import { resolveTranscriptionModel } from "../src/services/ai/attachments.js";
import type { AppDeps } from "../src/types.js";

/**
 * Transcrição de áudio antigo por chave de máquina. O que se tranca aqui é o
 * DINHEIRO: chave sem a marca não gasta, o piso do saldo não é invadido, áudio
 * já transcrito não é pago de novo e mensagem de outra organização não entra.
 */

// O modelo padrão troca sozinho quando a OpenAI desligar o de hoje; o preço vai junto.
const MINUTE_MICROS = estimateTranscriptionCostMicros(resolveTranscriptionModel(null), 60)!;

const transcribeAudio = vi.fn(async () => ({
  text: "O boleto veio errado de novo",
  seconds: null,
  usage: { inputTokens: 0, outputTokens: 0 },
}));
const credentials = vi.fn();
vi.mock("../src/services/ai/credentials.js", () => ({ resolveCredentials: () => credentials() }));

const KEY = "azvr_uma-chave-de-leitura-com-entropia-suficiente";
const ORG = "org-1";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const auth = { authorization: `Bearer ${KEY}` };

interface Row {
  id: string;
  organizationId: string;
  metadata: Record<string, unknown> | null;
}
let rows: Row[];
let usage: Array<{ kind: string; costMicros: number | null }>;
let audits: Array<{ metadata?: Record<string, unknown> }>;

function buildApp(opts: { canTranscribe?: boolean; balanceCents?: number | null } = {}): FastifyInstance {
  const balanceCents = opts.balanceCents === undefined ? 1000 : opts.balanceCents;
  const full = (row: Row) => ({
    ...row,
    conversationId: "c1",
    type: "audio",
    content: "",
    mediaUrl: `x/${row.id}.ogg`,
    mimeType: "audio/ogg",
    filename: null,
    direction: "inbound",
    timestamp: new Date("2026-12-10T10:00:00Z"),
    conversation: {
      id: "c1",
      organizationId: row.organizationId,
      whatsappInstanceId: "i1",
      departmentId: null,
      assignedUserId: null,
    },
  });
  const prisma = {
    readApiKey: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) =>
        where.tokenHash === hashReadApiKey(KEY)
          ? {
              id: "rak-1",
              organizationId: ORG,
              tokenHash: hashReadApiKey(KEY),
              active: true,
              canTranscribe: opts.canTranscribe ?? true,
            }
          : null,
      update: async () => ({}),
    },
    aiSettings: { findUnique: async () => null },
    aiCreditEntry: {
      findMany: async () =>
        balanceCents == null
          ? []
          : [
              {
                id: "ce",
                kind: "balance",
                amountCents: balanceCents,
                effectiveAt: new Date("2026-12-01T00:00:00Z"),
                createdAt: new Date("2026-12-01T00:00:00Z"),
                note: null,
                createdBy: null,
              },
            ],
    },
    aiUsageLog: {
      findFirst: async () => null,
      groupBy: async () => [],
      aggregate: async () => ({ _count: { _all: 0 }, _sum: { costMicros: 0 } }),
      count: async () => 0,
      create: async ({ data }: { data: { kind: string; costMicros: number | null } }) => {
        usage.push(data);
        return data;
      },
    },
    message: {
      count: async () => rows.length,
      findMany: async ({ where }: { where: { id?: { in: string[] }; conversation: { is: { organizationId: string } } } }) =>
        rows
          .filter((r) => r.organizationId === where.conversation.is.organizationId)
          .filter((r) => !where.id || where.id.in.includes(r.id))
          .map(full),
      update: async ({ where, data }: { where: { id: string }; data: { metadata: Record<string, unknown> } }) => {
        const row = rows.find((r) => r.id === where.id)!;
        row.metadata = data.metadata;
        return full(row);
      },
    },
  } as unknown as PrismaClient;
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  const deps = {
    prisma,
    logger,
    storage: { read: async () => Buffer.from("audio") },
    audit: { record: (entry: { metadata?: Record<string, unknown> }) => audits.push(entry) },
  } as unknown as AppDeps;
  const app = Fastify();
  registerErrorHandler(app);
  registerTranscriptionApiRoutes(app, deps);
  // Como no boot: o socket só existe depois do registro das rotas.
  deps.io = { to: () => ({ emit: () => true }) } as unknown as AppDeps["io"];
  return app;
}

const transcribe = (app: FastifyInstance, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/integrations/transcriptions", headers: auth, payload });

beforeEach(() => {
  transcribeAudio.mockClear();
  credentials.mockReset().mockResolvedValue({
    provider: { transcribeAudio },
    kind: "openai",
    apiKey: "sk-x",
    defaultModel: "gpt-6-luna",
  });
  usage = [];
  audits = [];
  rows = [
    { id: id(1), organizationId: ORG, metadata: { durationSeconds: 60 } },
    {
      id: id(2),
      organizationId: ORG,
      metadata: { durationSeconds: 60, audioTranscript: { status: "ok", text: "já lido", at: "x", attempts: 1 } },
    },
    { id: id(3), organizationId: "outra", metadata: { durationSeconds: 60 } },
  ];
});

describe("transcrição por chave de máquina", () => {
  it("sem chave não passa, e chave só de leitura não gasta", async () => {
    const anon = await buildApp().inject({
      method: "POST",
      url: "/integrations/transcriptions",
      payload: { messageIds: [id(1)] },
    });
    expect(anon.statusCode).toBe(401);
    const res = await transcribe(buildApp({ canTranscribe: false }), { messageIds: [id(1)] });
    expect(res.statusCode).toBe(403);
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("transcreve o que falta, não paga de novo o que já tem e ignora outra organização", async () => {
    const res = await transcribe(buildApp(), { messageIds: [id(1), id(2), id(3)] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results.map((r: { messageId: string; text: string }) => [r.messageId, r.text])).toEqual([
      [id(1), "O boleto veio errado de novo"],
      [id(2), "já lido"],
    ]);
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ kind: "transcription", costMicros: MINUTE_MICROS });
    expect(body.estimatedSpentUsd).toBe(MINUTE_MICROS / 1e6);
    expect(rows[0]!.metadata).toMatchObject({ durationSeconds: 60, audioTranscript: { status: "ok" } });
    expect(JSON.stringify(audits)).not.toContain("boleto");
  });

  it("para antes de invadir o piso do saldo", async () => {
    // US$ 0,50 de saldo é exatamente o piso: nada pode ser gasto.
    const res = await transcribe(buildApp({ balanceCents: 50 }), { messageIds: [id(1)] });
    expect(res.json()).toMatchObject({ results: [], stoppedByBalance: true, estimatedSpentUsd: 0 });
    // Quem chama pode pedir folga maior, nunca menor.
    const higher = await transcribe(buildApp({ balanceCents: 100 }), { messageIds: [id(1)], minBalanceUsd: 1 });
    expect(higher.json().stoppedByBalance).toBe(true);
    const lower = await transcribe(buildApp({ balanceCents: 50 }), { messageIds: [id(1)], minBalanceUsd: 0 });
    expect(lower.json().stoppedByBalance).toBe(true);
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("recusa sem saldo informado e sem IA configurada", async () => {
    const unknown = await transcribe(buildApp({ balanceCents: null }), { messageIds: [id(1)] });
    expect(unknown.statusCode).toBe(409);
    credentials.mockResolvedValue(null);
    const off = await transcribe(buildApp(), { messageIds: [id(1)] });
    expect(off.statusCode).toBe(409);
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("recusa mais de 10 áudios por chamada", async () => {
    const res = await transcribe(buildApp(), { messageIds: Array.from({ length: 11 }, () => id(1)) });
    expect(res.statusCode).toBe(400);
  });

  it("lista os áudios com duração, estado e preço, sem gastar", async () => {
    const res = await buildApp({ canTranscribe: false }).inject({
      method: "GET",
      url: "/integrations/read/audios?from=2026-11-23&to=2026-12-24",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      usdPerMinute: MINUTE_MICROS / 1e6,
      audios: [
        { messageId: id(1), durationSeconds: 60, hasFile: true, status: "none" },
        { messageId: id(2), status: "ok" },
      ],
    });
    expect(JSON.stringify(res.json())).not.toContain("já lido");
    expect(transcribeAudio).not.toHaveBeenCalled();
  });
});
