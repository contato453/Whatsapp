import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";
import type { Conversation } from "@azvchat/database";
import { AI_LOCAL_TRANSCRIPTION_PROMPT, readAiAttachmentInsight } from "@azvchat/shared";
import type { AiProvider } from "../src/services/ai/provider.js";
import { ensureAttachmentInsights, type ReadableMessage } from "../src/services/ai/attachments.js";
import {
  LocalTranscriptionError,
  createLocalTranscriber,
  localTranscriptionTimeoutMs,
  setLocalTranscriber,
  type LocalTranscriber,
} from "../src/services/ai/local-transcriber.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * O WHISPER DO SERVIDOR no lugar da OpenAI — a escolha do escritório.
 *
 * O que estes casos trancam:
 *   1. escolhido "local" e com o serviço declarado, o áudio NÃO vai à OpenAI,
 *      e o consumo entra com custo ZERO (preço conhecido, não "sem preço");
 *   2. servidor fora do ar ou ocupado: o áudio vai para a OpenAI, sem o
 *      cliente ficar sem resposta;
 *   3. escolhido "local" mas sem o serviço declarado: segue na OpenAI;
 *   4. sem escolha nenhuma (o padrão), nada muda: OpenAI de sempre;
 *   5. o cliente HTTP manda o áudio cru e o vocabulário do escritório.
 */

const ORG = "org-1";
const CONVERSATION = {
  id: "conv-1",
  organizationId: ORG,
  whatsappInstanceId: "inst-1",
  departmentId: null,
  assignedUserId: null,
  assignedToAll: false,
} as unknown as Conversation;

afterEach(() => setLocalTranscriber(null));

function setup(engine: "openai" | "local" | null) {
  const db = new MemoryPrisma();
  if (engine) db.seed("aiSettings", { organizationId: ORG, transcriptionEngine: engine });
  const files = new Map<string, Buffer>([["inst-1/audio.ogg", Buffer.alloc(2048, 1)]]);
  let openaiCalls = 0;
  const provider = {
    kind: "openai" as const,
    transcribeAudio: async () => {
      openaiCalls += 1;
      return { text: "texto da OpenAI", seconds: null, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  } as unknown as AiProvider;
  const deps = {
    prisma: db.client(),
    io: { to: () => ({ emit: () => undefined }) } as never,
    logger: pino({ level: "silent" }),
    media: {
      save: async () => "nao-usado",
      remove: async () => 0,
      read: async (key: string) => {
        const data = files.get(key);
        if (!data) throw new Error("arquivo inexistente");
        return data;
      },
    },
  };
  const ctx = {
    organizationId: ORG,
    conversation: CONVERSATION,
    credentials: { provider, kind: "openai" as const, apiKey: "sk-teste", defaultModel: "gpt-4.1-mini" },
    timeoutMs: 30_000,
    sessionId: null,
    agent: null,
    pricingOverrides: {},
    audio: { enabled: true, model: "gpt-4o-mini-transcribe" },
    image: { enabled: true, model: "gpt-4.1-mini" },
    document: { enabled: true },
  };
  const row = db.seed("message", {
    organizationId: ORG,
    conversationId: CONVERSATION.id,
    direction: "inbound",
    type: "audio",
    content: null,
    mediaUrl: "inst-1/audio.ogg",
    mimeType: "audio/ogg; codecs=opus",
    timestamp: new Date(),
    deletedAt: null,
    metadata: { durationSeconds: 30 },
  });
  const message: ReadableMessage = {
    id: row.id as string,
    type: "audio",
    content: null,
    mediaUrl: "inst-1/audio.ogg",
    mimeType: "audio/ogg; codecs=opus",
    filename: null,
    metadata: row.metadata,
  };
  return { db, deps, ctx, message, openaiCalls: () => openaiCalls };
}

function fakeLocal(behavior: "ok" | "down"): LocalTranscriber & { calls: number } {
  const local = {
    baseUrl: "http://azvwhisper:9000",
    calls: 0,
    async transcribe() {
      local.calls += 1;
      if (behavior === "down") throw new LocalTranscriptionError("unreachable", "fora do ar");
      return { text: "texto do servidor", seconds: 30, model: "whisper-medium (servidor)" };
    },
    async health() {
      return { reachable: behavior === "ok", loaded: true, model: "medium" };
    },
  };
  return local;
}

describe("transcrição pelo Whisper do servidor", () => {
  it("escolhido 'local': transcreve no servidor, não chama a OpenAI e custa zero", async () => {
    const s = setup("local");
    const local = fakeLocal("ok");
    setLocalTranscriber(local);

    const [read] = await ensureAttachmentInsights(s.deps, s.ctx, [s.message]);

    expect(readAiAttachmentInsight(read?.metadata)).toMatchObject({
      status: "ok",
      text: "texto do servidor",
      model: "whisper-medium (servidor)",
    });
    expect(local.calls).toBe(1);
    expect(s.openaiCalls()).toBe(0);
    const usage = s.db.rows("aiUsageLog");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ kind: "transcription", costMicros: 0, model: "whisper-medium (servidor)" });
  });

  it("servidor fora do ar: o áudio vai para a OpenAI", async () => {
    const s = setup("local");
    const local = fakeLocal("down");
    setLocalTranscriber(local);

    const [read] = await ensureAttachmentInsights(s.deps, s.ctx, [s.message]);

    expect(local.calls).toBe(1);
    expect(s.openaiCalls()).toBe(1);
    expect(readAiAttachmentInsight(read?.metadata)).toMatchObject({
      status: "ok",
      text: "texto da OpenAI",
      model: "gpt-4o-mini-transcribe",
    });
  });

  it("escolhido 'local' sem o serviço declarado na VPS: segue na OpenAI", async () => {
    const s = setup("local");
    const [read] = await ensureAttachmentInsights(s.deps, s.ctx, [s.message]);
    expect(s.openaiCalls()).toBe(1);
    expect(readAiAttachmentInsight(read?.metadata)?.text).toBe("texto da OpenAI");
  });

  it("sem escolha (o padrão) nada muda, mesmo com o serviço declarado", async () => {
    for (const engine of [null, "openai"] as const) {
      const s = setup(engine);
      const local = fakeLocal("ok");
      setLocalTranscriber(local);
      await ensureAttachmentInsights(s.deps, s.ctx, [s.message]);
      expect(local.calls).toBe(0);
      expect(s.openaiCalls()).toBe(1);
    }
  });
});

describe("cliente HTTP do Whisper do servidor", () => {
  it("manda o áudio cru e o vocabulário, e lê o texto da resposta", async () => {
    let seenUrl = "";
    let seenBody: Uint8Array | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seenUrl = url;
      seenBody = init.body as Uint8Array;
      return new Response(JSON.stringify({ text: " Bom dia ", duration: 12.5, model: "medium" }), { status: 200 });
    }) as unknown as typeof fetch;
    const local = createLocalTranscriber("http://azvwhisper:9000/", fetchImpl);
    const result = await local!.transcribe({ audio: Buffer.from([1, 2, 3]), language: "pt", timeoutMs: 5000 });

    expect(result).toEqual({ text: "Bom dia", seconds: 12.5, model: "whisper-medium (servidor)" });
    const url = new URL(seenUrl);
    expect(url.origin + url.pathname).toBe("http://azvwhisper:9000/transcribe");
    expect(url.searchParams.get("language")).toBe("pt");
    expect(url.searchParams.get("prompt")).toBe(AI_LOCAL_TRANSCRIPTION_PROMPT);
    expect(Array.from(seenBody ?? [])).toEqual([1, 2, 3]);
  });

  it("sem endereço não existe cliente, e serviço que recusa vira erro tratável", async () => {
    expect(createLocalTranscriber(undefined)).toBeNull();
    expect(createLocalTranscriber("  ")).toBeNull();
    const refusing = createLocalTranscriber(
      "http://azvwhisper:9000",
      (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch,
    );
    await expect(refusing!.transcribe({ audio: Buffer.from([1]), language: "pt", timeoutMs: 1000 })).rejects.toMatchObject({
      code: "rejected",
    });
    expect(await refusing!.health(1000)).toEqual({ reachable: false, loaded: null, model: null });
  });

  it("o tempo de espera cresce com o áudio e tem teto", () => {
    expect(localTranscriptionTimeoutMs(30)).toBe(150_000);
    expect(localTranscriptionTimeoutMs(null)).toBe(240_000);
    expect(localTranscriptionTimeoutMs(600)).toBe(15 * 60_000);
  });
});
