import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import {
  AI_DEFAULT_MODEL,
  AI_MODEL_CATALOG,
  aiModelRetiresOn,
  currentAiModel,
  estimateCostMicros,
  isAiModelRetired,
} from "@azvchat/shared";
import { resolveTranscriptionModel } from "../src/services/ai/attachments.js";
import { serializeModels } from "../src/modules/ai/serialize.js";
import { OpenAiProvider } from "../src/services/ai/openai-provider.js";

const provider = new OpenAiProvider({ logger: pino({ level: "silent" }) });
const TOOL = { name: "add_tag", description: "Etiqueta", parameters: { type: "object", properties: {} } };
const ANSWER = { choices: [{ message: { content: "Olá!" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } };

function stubFetch(...responses: Array<{ status?: number; body: unknown }>) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, body: (call = 0) => JSON.parse(String(fetchMock.mock.calls[call]![1].body)) as Record<string, unknown> };
}

const chat = (model: string, temperature: number | null = 0.3) =>
  provider.chat({
    apiKey: "sk-teste",
    model,
    messages: [{ role: "user", content: "Oi" }],
    tools: [TOOL],
    temperature,
    maxOutputTokens: 700,
    timeoutMs: 1000,
  });

afterEach(() => vi.unstubAllGlobals());

describe("prazo de validade dos modelos", () => {
  const before = new Date("2027-01-13T23:59:59Z");
  const after = new Date("2027-01-14T00:00:00Z");

  it("respeita a escolha gravada até a véspera e troca sozinho no dia do desligamento", () => {
    expect(currentAiModel("gpt-4.1", before)).toBe("gpt-4.1");
    expect(currentAiModel("gpt-4.1", after)).toBe("gpt-6-luna");
    expect(currentAiModel("gpt-4.1-mini-2025-04-14", after)).toBe("gpt-6-luna");
  });

  it("sem modelo configurado vale o padrão, e modelo desconhecido passa como veio", () => {
    expect(currentAiModel(null)).toBe(AI_DEFAULT_MODEL);
    expect(currentAiModel("  ")).toBe(AI_DEFAULT_MODEL);
    expect(currentAiModel("modelo-novo", after)).toBe("modelo-novo");
  });

  it("o padrão do sistema não tem data para sair do ar e tem preço", () => {
    expect(aiModelRetiresOn(AI_DEFAULT_MODEL)).toBeNull();
    expect(estimateCostMicros(AI_DEFAULT_MODEL, 1_000_000, 1_000_000)).toBe(600_000);
    expect(AI_MODEL_CATALOG.filter((model) => model.recommended).map((model) => model.id)).toEqual([AI_DEFAULT_MODEL]);
  });

  it("transcrição: mantém o modelo de hoje até 26/02/2027 e depois passa ao sucessor", () => {
    expect(resolveTranscriptionModel(null, before)).toBe("gpt-4o-mini-transcribe");
    expect(resolveTranscriptionModel("whisper-1", new Date("2027-02-26T00:00:00Z"))).toBe("gpt-transcribe");
    expect(resolveTranscriptionModel(null, new Date("2027-02-26T00:00:00Z"))).toBe("gpt-transcribe");
    expect(isAiModelRetired("gpt-transcribe", new Date("2030-01-01T00:00:00Z"))).toBe(false);
  });

  it("a lista em cache não oferece modelo já desligado, e avisa a data dos que vão sair", () => {
    const now = vi.useFakeTimers({ now: before });
    try {
      const models = serializeModels(["gpt-5-mini", "gpt-4.1", "gpt-6-luna"]);
      expect(models.map((model) => model.id)).toEqual(["gpt-6-luna", "gpt-4.1"]);
      expect(models[1]?.retiresOn).toBe("2027-01-14");
    } finally {
      now.useRealTimers();
    }
  });
});

describe("parâmetros por família de modelo", () => {
  it("GPT-6 Luna: raciocínio desligado explicitamente, com ferramenta e temperatura", async () => {
    const http = stubFetch({ body: ANSWER });
    await chat("gpt-6-luna");
    expect(http.body()).toMatchObject({ reasoning_effort: "none", temperature: 0.3, tool_choice: "auto", max_completion_tokens: 700 });
  });

  it("raciocínio pedido por quem lê sem ferramenta: vai no pedido, e sem temperatura", async () => {
    const http = stubFetch({ body: ANSWER }, { body: ANSWER });
    const request = { apiKey: "sk", messages: [], tools: [], temperature: 0, maxOutputTokens: 700, timeoutMs: 1_000 };
    await provider.chat({ ...request, model: "gpt-6-luna", reasoning: "low" });
    expect(http.body()).toMatchObject({ reasoning_effort: "low" });
    expect(http.body()).not.toHaveProperty("temperature");
    await provider.chat({ ...request, model: "gpt-4.1", reasoning: "low" });
    expect(http.body(1)).not.toHaveProperty("reasoning_effort");
  });

  it("GPT-4.1 segue igual: recusaria o reasoning_effort, então ele não vai", async () => {
    const http = stubFetch({ body: ANSWER });
    await chat("gpt-4.1");
    expect(http.body()).not.toHaveProperty("reasoning_effort");
    expect(http.body()).toMatchObject({ temperature: 0.3 });
  });

  it("GPT-6 que não desliga o raciocínio vai sem temperatura", async () => {
    const http = stubFetch({ body: ANSWER });
    await chat("gpt-6.2-sol");
    expect(http.body()).not.toHaveProperty("temperature");
    expect(http.body()).not.toHaveProperty("reasoning_effort");
  });

  it("temperatura recusada com 400: responde assim mesmo, sem ela, e tenta uma vez só", async () => {
    const http = stubFetch({ status: 400, body: { error: { code: "unsupported_parameter" } } }, { body: ANSWER });
    await expect(chat("gpt-6-luna")).resolves.toMatchObject({ content: "Olá!" });
    expect(http.body(1)).not.toHaveProperty("temperature");
    expect(http.body(1)).toMatchObject({ reasoning_effort: "none" });

    const refused = stubFetch({ status: 400, body: { error: { code: "invalid_request_error" } } });
    await expect(chat("gpt-6-luna")).rejects.toMatchObject({ status: 400 });
    expect(refused.fetchMock).toHaveBeenCalledTimes(2);
  });

  it("imagem: raciocínio desligado, senão o teto curto de saída devolveria descrição vazia", async () => {
    const http = stubFetch({ body: ANSWER });
    await provider.describeImage({
      apiKey: "sk-teste",
      model: "gpt-6-luna",
      image: Buffer.from([1]),
      mimeType: "image/png",
      instruction: "Descreva",
      maxOutputTokens: 400,
      timeoutMs: 1000,
    });
    expect(http.body()).toMatchObject({ reasoning_effort: "none", max_completion_tokens: 400 });
  });

  it("áudio: o gpt-transcribe recebe o idioma em `languages[]`, os antigos em `language`", async () => {
    for (const [model, field, other] of [
      ["gpt-transcribe", "languages[]", "language"],
      ["gpt-4o-mini-transcribe", "language", "languages[]"],
    ] as const) {
      const http = stubFetch({ body: { text: "oi" } });
      await provider.transcribeAudio({
        apiKey: "sk-teste",
        model,
        audio: Buffer.from([1]),
        filename: "audio.ogg",
        mimeType: "audio/ogg",
        language: "pt",
        timeoutMs: 1000,
      });
      const form = http.fetchMock.mock.calls[0]![1].body as FormData;
      expect(form.get(field)).toBe("pt");
      expect(form.has(other)).toBe(false);
    }
  });

  it("a lista da conta só traz o que funciona no atendimento", async () => {
    const ids = ["gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-5-mini", "gpt-5.5-pro", "gpt-live-1.2", "gpt-transcribe", "gpt-6-cyber"];
    stubFetch({ body: { data: ids.map((id) => ({ id })) } });
    const models = await provider.listModels("sk-teste", 1000);
    expect(models.map((model) => model.id)).toEqual(["gpt-6-luna", "gpt-6-sol"]);
  });
});
