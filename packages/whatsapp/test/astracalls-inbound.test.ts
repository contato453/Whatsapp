import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { AstraCallsProvider } from "../src/astracalls/astracalls-provider.js";
import {
  messageTimestampMs,
  pickAstraSession,
  readWebhookCircuit,
  recoveredMessageIsHistorical,
  selectChatsByRecentActivity,
  sessionNameForInstance,
} from "../src/astracalls/inbound-sync.js";

const NOW = new Date("2026-12-14T15:00:00.000Z");
const LIVE_WINDOW_MS = 15 * 60 * 1000;
const INSTANCE = "30251367-1111-4111-8111-111111111111";

describe("escolha da sessão AstraCalls", () => {
  it("mantém o sid atual quando ele está pareado e aberto", () => {
    const picked = pickAstraSession(
      [
        { id: "velho", name: sessionNameForInstance(INSTANCE), state: "close", paired: false },
        { id: "atual", name: sessionNameForInstance(INSTANCE), state: "open", paired: true },
      ],
      { instanceId: INSTANCE, currentSid: "atual" },
    );
    expect(picked).toEqual({ id: "atual", remapped: false });
  });

  it("depois do Novo QR Code, troca o sid apagado pelo que está pareado com o mesmo nome", () => {
    const picked = pickAstraSession(
      [
        { id: "apagado-nao-listado", name: "outra", state: "close", paired: false },
        { id: "nova", name: sessionNameForInstance(INSTANCE), state: "open", paired: true },
      ],
      { instanceId: INSTANCE, currentSid: "sumiu" },
    );
    expect(picked).toEqual({ id: "nova", remapped: true });
  });

  it("lista vazia não apaga o sid — a consulta pode ter falhado", () => {
    const picked = pickAstraSession([], { instanceId: INSTANCE, currentSid: "sid-bom" });
    expect(picked).toEqual({ id: "sid-bom", remapped: false });
  });
});

describe("histórico x ao vivo", () => {
  it("mensagem dentro da janela não é histórica; a mais velha é", () => {
    const recente = NOW.getTime() - 2 * 60 * 1000;
    const antiga = NOW.getTime() - 2 * 24 * 60 * 60 * 1000;
    expect(recoveredMessageIsHistorical(recente, NOW.getTime(), LIVE_WINDOW_MS)).toBe(false);
    expect(recoveredMessageIsHistorical(antiga, NOW.getTime(), LIVE_WINDOW_MS)).toBe(true);
  });
});

describe("pullStoredMessages — webhook não entregou", () => {
  it("recupera o que falta, marca o antigo como histórico, trata fromMe como saída e ignora canal", async () => {
    const provider = new AstraCallsProvider({
      apiUrl: "http://astra.invalid",
      apiKey: "k",
      webhookUrl: "https://api.exemplo.com/integrations/astracalls/webhook?secret=nao-logar",
      sessionDir: mkdtempSync(path.join(tmpdir(), "astra-in-")),
      logger: pino({ level: "silent" }),
    });
    const internals = provider as unknown as {
      mapping: { set(instanceId: string, sid: string): Promise<void> };
      client: {
        getChats(sid: string): Promise<unknown>;
        getChatMessages(sid: string, chatId: string, query: unknown): Promise<unknown>;
      };
    };
    await internals.mapping.set(INSTANCE, "sid-zv7");

    const recente = NOW.getTime() - 60_000;
    const antiga = NOW.getTime() - 3 * 24 * 60 * 60 * 1000;
    internals.client.getChats = async () => [
      { chat: "5511999990000@s.whatsapp.net", timestamp: recente, type: "individual" },
      { chat: "120363000000000000@g.us", timestamp: antiga, type: "group" },
      { chat: "123@newsletter", timestamp: recente, type: "channel" },
    ];
    internals.client.getChatMessages = async (_sid, chatId) => {
      if (String(chatId).includes("@g.us")) {
        return [
          {
            chat: chatId,
            id: "MSG-GRUPO",
            fromMe: false,
            timestamp: antiga,
            type: "text",
            body: "mensagem no grupo",
          },
        ];
      }
      return [
        {
          chat: chatId,
          id: "MSG-CLIENTE",
          fromMe: false,
          timestamp: recente,
          type: "text",
          body: "oi, preciso de ajuda",
        },
        {
          chat: chatId,
          id: "MSG-NOSSA",
          fromMe: "true",
          timestamp: recente - 1000,
          type: "text",
          body: "já respondo",
        },
        {
          chat: chatId,
          id: "MSG-ANTIGA",
          fromMe: 0,
          timestamp: antiga,
          type: "text",
          body: "de três dias atrás",
        },
      ];
    };

    const pulled = await provider.pullStoredMessages(INSTANCE, {
      since: new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000),
      now: NOW,
      liveWindowMs: LIVE_WINDOW_MS,
      maxChats: 50,
      maxPages: 2,
    });

    const byId = new Map(pulled.messages.map((message) => [message.externalMessageId, message]));
    expect(byId.has("MSG-CANAL")).toBe(false);
    expect([...byId.keys()].sort()).toEqual(["MSG-ANTIGA", "MSG-CLIENTE", "MSG-GRUPO", "MSG-NOSSA"]);

    const cliente = byId.get("MSG-CLIENTE");
    expect(cliente?.direction).toBe("inbound");
    expect(cliente?.historical).toBe(false);
    expect(cliente?.content).toBe("oi, preciso de ajuda");

    const nossa = byId.get("MSG-NOSSA");
    expect(nossa?.direction).toBe("outbound");
    expect(nossa?.historical).toBe(false);

    const antigaMsg = byId.get("MSG-ANTIGA");
    expect(antigaMsg?.direction).toBe("inbound");
    expect(antigaMsg?.historical).toBe(true);
    expect(antigaMsg?.media).toBeNull();

    expect(byId.get("MSG-GRUPO")?.chatType).toBe("group");
    expect(byId.get("MSG-GRUPO")?.historical).toBe(true);
  });
});

describe("pullStoredMessages — edição guardada", () => {
  it("devolve a edição como edição da ORIGINAL, da mais velha para a mais nova, e não como mensagem nova", async () => {
    const provider = new AstraCallsProvider({
      apiUrl: "http://astra.invalid",
      apiKey: "k",
      sessionDir: mkdtempSync(path.join(tmpdir(), "astra-edit-")),
      logger: pino({ level: "silent" }),
    });
    const internals = provider as unknown as {
      mapping: { set(instanceId: string, sid: string): Promise<void> };
      client: {
        getChats(sid: string): Promise<unknown>;
        getChatMessages(sid: string, chatId: string, query: unknown): Promise<unknown>;
      };
    };
    await internals.mapping.set(INSTANCE, "sid-ed1");

    const enviada = NOW.getTime() - 10 * 60_000;
    internals.client.getChats = async () => [
      { chat: "5511999990000@s.whatsapp.net", timestamp: NOW.getTime() - 60_000, type: "individual" },
    ];
    // O AstraCalls lista da mais nova para a mais velha, e guarda a ORIGINAL
    // com o texto de antes da edição.
    internals.client.getChatMessages = async (_sid, chatId) => [
      {
        chat: chatId,
        id: "EDIT-2",
        fromMe: false,
        timestamp: NOW.getTime() - 60_000,
        type: "text",
        text: "",
        edited: true,
        editedId: "MSG-ORIGINAL",
        raw: { protocolMessage: { editedMessage: { conversation: "Teste editado de novo" } } },
      },
      {
        chat: chatId,
        id: "EDIT-1",
        fromMe: false,
        timestamp: NOW.getTime() - 5 * 60_000,
        type: "text",
        text: "",
        edited: true,
        editedId: "MSG-ORIGINAL",
        raw: { protocolMessage: { editedMessage: { conversation: "Teste editado" } } },
      },
      { chat: chatId, id: "MSG-ORIGINAL", fromMe: false, timestamp: enviada, type: "text", body: "Teste" },
    ];

    const pulled = await provider.pullStoredMessages(INSTANCE, {
      since: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
      now: NOW,
      liveWindowMs: LIVE_WINDOW_MS,
      maxChats: 10,
      maxPages: 1,
    });

    expect(pulled.messages.map((message) => message.externalMessageId)).toEqual(["MSG-ORIGINAL"]);
    expect(pulled.edits.map((edit) => [edit.targetExternalMessageId, edit.newText])).toEqual([
      ["MSG-ORIGINAL", "Teste editado"],
      ["MSG-ORIGINAL", "Teste editado de novo"],
    ]);
    expect(pulled.edits[0]?.externalChatId).toBe("5511999990000@s.whatsapp.net");
  });
});

describe("messageTimestampMs", () => {
  it("aceita milissegundos, segundos e data ISO", () => {
    expect(messageTimestampMs(1_788_183_258_000)).toBe(1_788_183_258_000);
    expect(messageTimestampMs(1_788_183_258)).toBe(1_788_183_258_000);
    expect(messageTimestampMs("2026-12-17T18:30:00.000Z")).toBe(Date.parse("2026-12-17T18:30:00.000Z"));
    expect(messageTimestampMs("")).toBeNull();
    expect(messageTimestampMs("nao-e-data")).toBeNull();
  });
});

describe("selectChatsByRecentActivity", () => {
  it("corta pelos mais recentes, não pela ordem em que a lista chegou", () => {
    const picked = selectChatsByRecentActivity(
      [
        { jid: "antigo@s.whatsapp.net", timestampMs: 100 },
        { jid: "sem-hora@s.whatsapp.net", timestampMs: null },
        { jid: "recente@g.us", timestampMs: 300 },
        { jid: "meio@s.whatsapp.net", timestampMs: 200 },
      ],
      2,
    );
    expect(picked).toEqual({
      jids: ["recente@g.us", "meio@s.whatsapp.net"],
      truncated: true,
    });
  });
});

describe("readWebhookCircuit — formato da API real", () => {
  it("disabled no topo e no webhook default pede reenable", () => {
    expect(
      readWebhookCircuit({
        state: "disabled",
        consecutiveFailures: 158,
        disabledReason: "too many consecutive failures",
        dlqSize: 12,
        webhooks: [{ id: "default", state: "disabled", consecutiveFailures: 158 }],
      }),
    ).toEqual({
      needsReset: true,
      state: "disabled",
      disabledReason: "too many consecutive failures",
      consecutiveFailures: 158,
    });
  });

  it("closed não pede reenable; open pede; item disabled vence o topo closed", () => {
    expect(readWebhookCircuit({ state: "closed", consecutiveFailures: 0, webhooks: [] }).needsReset).toBe(false);
    expect(readWebhookCircuit({ state: "open", consecutiveFailures: 30 }).needsReset).toBe(true);
    expect(
      readWebhookCircuit({
        state: "closed",
        consecutiveFailures: 0,
        webhooks: [{ id: "default", state: "disabled", consecutiveFailures: 100, disabledReason: "too many consecutive failures" }],
      }).state,
    ).toBe("disabled");
  });
});

const WEBHOOK_URL = "https://api.exemplo.com/integrations/astracalls/webhook?secret=nao-logar";

interface FetchCall {
  url: string;
  method: string;
  body: string | undefined;
}

function mockAstraFetch(
  handler: (url: string, init: RequestInit | undefined) => Response,
): { calls: FetchCall[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return handler(url, init);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function statusPayload(state: "disabled" | "closed" | "open", failures: number) {
  return {
    state,
    consecutiveFailures: failures,
    ...(state === "disabled" ? { disabledReason: "too many consecutive failures" } : {}),
    dlqSize: state === "disabled" ? 12 : 0,
    webhooks: [{ id: "default", state, consecutiveFailures: failures }],
  };
}

describe("ensureWebhook — autorrecuperação na API real", () => {
  const events: string[] = [];

  function provider() {
    events.length = 0;
    return new AstraCallsProvider({
      apiUrl: "http://astra.invalid",
      apiKey: "chave-teste",
      webhookUrl: WEBHOOK_URL,
      sessionDir: mkdtempSync(path.join(tmpdir(), "astra-wh-")),
      logger: {
        info(payload: unknown) {
          if (payload && typeof payload === "object" && "event" in payload) {
            events.push(String((payload as { event: unknown }).event));
          }
        },
        warn(payload: unknown) {
          if (payload && typeof payload === "object" && "event" in payload) {
            events.push(String((payload as { event: unknown }).event));
          }
        },
        error() {},
        debug() {},
        child() {
          return this;
        },
      } as unknown as import("pino").Logger,
    });
  }

  async function comSessao(): Promise<AstraCallsProvider> {
    const created = provider();
    const internals = created as unknown as {
      mapping: { set(instanceId: string, sid: string): Promise<void> };
    };
    await internals.mapping.set(INSTANCE, "sid-cs");
    return created;
  }

  it("URL igual e state disabled: POST /webhook não roda; POST /webhooks/reenable vai com {}", async () => {
    const created = await comSessao();
    const http = mockAstraFetch((url) => {
      if (url.endsWith("/webhooks/status")) {
        return Response.json(statusPayload("disabled", 158));
      }
      if (url.endsWith("/webhooks/reenable")) {
        return Response.json({ status: "ok" });
      }
      if (url.endsWith("/webhook")) {
        return Response.json({ url: WEBHOOK_URL });
      }
      return new Response("nao", { status: 404 });
    });
    try {
      await created.ensureWebhook(INSTANCE);
    } finally {
      http.restore();
    }

    const posts = http.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/sessions/sid-cs/webhooks/reenable",
    ]);
    expect(posts[0]?.body).toBe("{}");
    expect(http.calls.some((call) => call.url.endsWith("/webhooks/status") && call.method === "GET")).toBe(true);
    expect(http.calls.some((call) => call.url.includes("/logout"))).toBe(false);
    expect(events).toContain("astracalls_webhook_reativado");
  });

  it("POST /webhook 200 não basta: o status continua disabled e o reenable ainda sai", async () => {
    const created = await comSessao();
    const http = mockAstraFetch((url, init) => {
      if (url.endsWith("/webhooks/status")) return Response.json(statusPayload("disabled", 158));
      if (url.endsWith("/webhooks/reenable")) return Response.json({ status: "ok" });
      if (url.endsWith("/webhook") && init?.method === "GET") {
        return Response.json({ url: "https://url-antiga.example/webhook" });
      }
      if (url.endsWith("/webhook") && init?.method === "POST") {
        return new Response("", { status: 200 });
      }
      return new Response("nao", { status: 404 });
    });
    try {
      await created.ensureWebhook(INSTANCE);
    } finally {
      http.restore();
    }

    const paths = http.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);
    expect(paths).toContain("POST /api/sessions/sid-cs/webhook");
    expect(paths).toContain("POST /api/sessions/sid-cs/webhooks/reenable");
    const reenable = http.calls.find((call) => call.url.endsWith("/webhooks/reenable"));
    expect(reenable?.body).toBe("{}");
    expect(paths.indexOf("POST /api/sessions/sid-cs/webhook")).toBeLessThan(
      paths.indexOf("POST /api/sessions/sid-cs/webhooks/reenable"),
    );
  });

  it("state closed não chama reenable", async () => {
    const created = await comSessao();
    const http = mockAstraFetch((url) => {
      if (url.endsWith("/webhooks/status")) return Response.json(statusPayload("closed", 0));
      if (url.endsWith("/webhook")) return Response.json({ url: WEBHOOK_URL });
      return new Response("nao", { status: 404 });
    });
    try {
      await created.ensureWebhook(INSTANCE);
    } finally {
      http.restore();
    }
    expect(http.calls.some((call) => call.url.endsWith("/webhooks/reenable"))).toBe(false);
    expect(events).not.toContain("astracalls_webhook_reativado");
  });

  it("404 em /webhooks/status (imagem antiga) não derruba a volta nem chama reenable", async () => {
    const created = await comSessao();
    const http = mockAstraFetch((url) => {
      if (url.endsWith("/webhooks/status") || url.endsWith("/webhooks/reenable")) {
        return new Response("404 page not found", { status: 404 });
      }
      if (url.endsWith("/webhook")) return Response.json({ url: WEBHOOK_URL });
      return new Response("nao", { status: 404 });
    });
    try {
      await expect(created.ensureWebhook(INSTANCE)).resolves.toBeUndefined();
    } finally {
      http.restore();
    }
    expect(http.calls.some((call) => call.url.endsWith("/webhooks/reenable"))).toBe(false);
    expect(events).not.toContain("astracalls_webhook_reativado");
  });
});

describe("pullStoredMessages — ordem e timestamp ISO", () => {
  it("visita o chat mais recente antes do corte e não descarta mensagem com hora ISO", async () => {
    const created = new AstraCallsProvider({
      apiUrl: "http://astra.invalid",
      apiKey: "k",
      sessionDir: mkdtempSync(path.join(tmpdir(), "astra-ord-")),
      logger: pino({ level: "silent" }),
    });
    const internals = created as unknown as {
      mapping: { set(instanceId: string, sid: string): Promise<void> };
      client: {
        getChats(sid: string): Promise<unknown>;
        getChatMessages(sid: string, chatId: string, query: unknown): Promise<unknown>;
      };
    };
    await internals.mapping.set(INSTANCE, "sid-ord");
    const recente = new Date(NOW.getTime() - 60_000).toISOString();
    const antiga = NOW.getTime() - 10 * 60_000;
    const visitados: string[] = [];
    internals.client.getChats = async () => [
      { chat: "antigo@s.whatsapp.net", timestamp: antiga, type: "individual" },
      { chat: "meio@s.whatsapp.net", timestamp: NOW.getTime() - 5 * 60_000, type: "individual" },
      { chat: "recente@g.us", timestamp: recente, type: "group" },
    ];
    internals.client.getChatMessages = async (_sid, chatId) => {
      visitados.push(String(chatId));
      if (String(chatId).includes("recente")) {
        return [
          {
            chat: chatId,
            id: "MSG-ISO",
            fromMe: false,
            timestamp: recente,
            type: "text",
            body: "chegou com hora em texto",
          },
        ];
      }
      return [
        {
          chat: chatId,
          id: `MSG-${chatId}`,
          fromMe: false,
          timestamp: antiga,
          type: "text",
          body: "mais antiga",
        },
      ];
    };

    const pulled = await created.pullStoredMessages(INSTANCE, {
      since: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
      now: NOW,
      liveWindowMs: LIVE_WINDOW_MS,
      maxChats: 1,
      maxPages: 1,
    });

    expect(visitados).toEqual(["recente@g.us"]);
    expect(pulled.truncated).toBe(true);
    expect(pulled.messages).toHaveLength(1);
    expect(pulled.messages[0]?.externalMessageId).toBe("MSG-ISO");
    expect(pulled.messages[0]?.content).toBe("chegou com hora em texto");
    expect(pulled.messages[0]?.timestamp.toISOString()).toBe(new Date(recente).toISOString());
    expect(pulled.messages[0]?.historical).toBe(false);
  });
});
