import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { AstraCallsProvider } from "../src/astracalls/astracalls-provider.js";
import {
  pickAstraSession,
  recoveredMessageIsHistorical,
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
