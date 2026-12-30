import { beforeEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import pino from "pino";
import type { PrismaClient } from "@azvchat/database";
import { NoProviderSessionError } from "@azvchat/whatsapp";
import { registerErrorHandler } from "../src/lib/errors.js";
import { hashIntegrationToken } from "../src/lib/integration-token.js";
import { GROUP_DOCUMENT_MAX_SIZE, registerGroupDocumentRoute } from "../src/modules/integrations/group-document.js";
import { registerIntegrationSendRoute } from "../src/modules/integrations/message-api.js";
import type { AppDeps } from "../src/types.js";

/**
 * POST /integrations/group-documents — PDF de sistema externo num grupo.
 *
 * O que estes casos trancam: (1) o PDF só sai no grupo do token, e o token de
 * grupo não serve para telefone nenhum; (2) a mesma chave nunca manda duas
 * vezes; (3) o que com certeza não saiu pode ser repetido, e o incerto não;
 * (4) número fora do ar não gasta a chave do dia.
 */

const TOKEN = "azv_token-de-grupo-com-entropia-suficiente";
const GROUP_ID = "11111111-1111-4111-8111-111111111111";
const PDF = Buffer.from("%PDF-1.7\nconteudo");
const KEY = "minhas-pendencias-2026-12-31";

interface Row {
  conversationId: string;
  key: string;
  status: string;
  filename: string;
  messageId: string | null;
  updatedAt: Date;
}

let rows: Row[];
let sent: Array<{ instanceId: string; chatId: string; media: Record<string, unknown> }>;
let messages: Array<Record<string, unknown>>;
let removed: string[];
let audits: Array<Record<string, unknown>>;
let sendError: unknown;
/** Segura o envio no meio, para outra chamada chegar enquanto isso. */
let gate: Promise<void> | null;
let persistError: unknown;
let connection: string;
let tokenRow: Record<string, unknown>;
let groupExists: boolean;

beforeEach(() => {
  rows = [];
  sent = [];
  messages = [];
  removed = [];
  audits = [];
  sendError = null;
  gate = null;
  persistError = null;
  connection = "connected";
  groupExists = true;
  tokenRow = {
    id: "tok-1",
    organizationId: "org-1",
    name: "PDFs do dia",
    tokenHash: hashIntegrationToken(TOKEN),
    whatsappInstanceId: "chip-ia",
    active: true,
    documentConversationId: GROUP_ID,
  };
});

async function app() {
  const find = (key: string) => rows.find((row) => row.key === key) ?? null;
  const prisma = {
    integrationToken: {
      findFirst: async ({ where }: { where: { tokenHash: string } }) =>
        where.tokenHash === tokenRow.tokenHash ? tokenRow : null,
      update: async () => tokenRow,
    },
    conversation: {
      findFirst: async ({ where }: { where: { id: string; organizationId: string; type: string } }) =>
        groupExists && where.id === GROUP_ID && where.organizationId === "org-1" && where.type === "group"
          ? { id: GROUP_ID, whatsappInstanceId: "chip-ia", externalChatId: "123@g.us" }
          : null,
      update: async () => ({}),
      // Sem a conversa completa o aviso pula o tempo real, que tem teste próprio.
      findUnique: async () => null,
    },
    message: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (persistError) throw persistError;
        messages.push(data);
        return { id: `msg-${messages.length}`, ...data };
      },
    },
    groupDocumentDelivery: {
      findUnique: async ({ where }: { where: { conversationId_key: { key: string } } }) =>
        find(where.conversationId_key.key),
      create: async ({ data }: { data: { conversationId: string; key: string; filename: string } }) => {
        if (find(data.key)) throw Object.assign(new Error("duplicada"), { code: "P2002" });
        const row = { ...data, status: "sending", messageId: null, updatedAt: new Date() };
        rows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: { key: string; status: string }; data: Partial<Row> }) => {
        const row = find(where.key);
        if (!row || row.status !== where.status) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      },
      update: async ({
        where,
        data,
      }: {
        where: { conversationId_key: { key: string } };
        data: Partial<Row>;
      }) => Object.assign(find(where.conversationId_key.key)!, data, { updatedAt: new Date() }),
    },
  } as unknown as PrismaClient;
  const deps = {
    prisma,
    logger: pino({ level: "silent" }),
    config: { INTEGRATION_TOKEN_RATE_LIMIT_PER_MINUTE: 60 },
    audit: { record: (entry: Record<string, unknown>) => audits.push(entry) },
    storage: {
      save: async () => "chip-ia/arquivo.pdf",
      read: async () => PDF,
      remove: async (key: string) => {
        removed.push(key);
        return 1;
      },
    },
    provider: {
      getConnectionStatus: async () => connection,
      sendMedia: async (instanceId: string, chatId: string, media: Record<string, unknown>) => {
        if (gate) await gate;
        if (sendError) throw sendError;
        sent.push({ instanceId, chatId, media });
        return { externalMessageId: `wa-${sent.length}`, timestamp: new Date() };
      },
      sendText: async () => {
        throw new Error("texto não deveria sair");
      },
    },
  } as unknown as AppDeps;
  const instance = Fastify();
  await instance.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
  registerErrorHandler(instance);
  registerGroupDocumentRoute(instance, deps);
  registerIntegrationSendRoute(instance, deps);
  await instance.ready();
  return instance;
}

interface Form {
  fields?: Record<string, string>;
  data?: Buffer | null;
  filename?: string;
  token?: string;
}

/** Os campos vão DEPOIS do arquivo: a rota não pode depender da ordem. */
async function post({ fields = {}, data = PDF, filename = "a.pdf", token = TOKEN }: Form = {}) {
  const boundary = "----azvchat-teste";
  const all = { chave: KEY, nome: "Minhas pendências 31-12-2026.pdf", legenda: "Pendências de hoje", ...fields };
  const payload = Buffer.concat([
    ...(data
      ? [
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="arquivo"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
          ),
          data,
          Buffer.from("\r\n"),
        ]
      : []),
    ...Object.entries(all).map(([name, value]) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    ),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  const instance = await app();
  const res = await instance.inject({
    method: "POST",
    url: "/integrations/group-documents",
    headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

describe("POST /integrations/group-documents", () => {
  it("manda como documento no grupo do token, com nome e legenda, e grava na conversa", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "sent",
      key: KEY,
      messageId: "msg-1",
      conversationId: GROUP_ID,
      idempotent: false,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      instanceId: "chip-ia",
      chatId: "123@g.us",
      media: {
        type: "document",
        mimeType: "application/pdf",
        filename: "Minhas pendências 31-12-2026.pdf",
        caption: "Pendências de hoje",
      },
    });
    expect((sent[0]!.media.data as Buffer).equals(PDF)).toBe(true);
    expect(messages[0]).toMatchObject({
      type: "document",
      direction: "outbound",
      mediaUrl: "chip-ia/arquivo.pdf",
      content: "Pendências de hoje",
    });
    expect(JSON.stringify(audits)).not.toContain("Pendências de hoje");
  });

  it("a mesma chave não manda de novo, nem com o número fora do ar", async () => {
    await post();
    connection = "disconnected";
    const res = await post();
    expect(res).toMatchObject({ status: 200, body: { idempotent: true, messageId: "msg-1" } });
    expect(sent).toHaveLength(1);
  });

  it("duas chamadas ao mesmo tempo mandam um PDF só", async () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    const calls = [post(), post()];
    // Quem reservou a chave está preso no envio; só a outra pode responder.
    expect(await Promise.race(calls)).toMatchObject({ status: 409, body: { error: "envio_em_andamento" } });
    release();
    expect((await Promise.all(calls)).map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(1);
  });

  it("número desconectado responde 409 e não gasta a chave", async () => {
    connection = "disconnected";
    expect(await post()).toMatchObject({ status: 409, body: { error: "instance_offline" } });
    expect(rows).toHaveLength(0);
    connection = "connected";
    expect((await post()).status).toBe(200);
  });

  it("recusa certa libera a mesma chave; o arquivo guardado sai do disco", async () => {
    sendError = new NoProviderSessionError("sem sessão");
    expect(await post()).toMatchObject({ status: 502, body: { error: "falha_envio" } });
    expect(removed).toEqual(["chip-ia/arquivo.pdf"]);
    sendError = null;
    expect(await post()).toMatchObject({ status: 200, body: { idempotent: false } });
    expect(sent).toHaveLength(1);
  });

  it("queda no meio do envio é incerta e nunca é repetida sozinha", async () => {
    sendError = new Error("The operation was aborted due to timeout");
    expect(await post()).toMatchObject({ status: 502, body: { error: "envio_incerto" } });
    sendError = null;
    expect(await post()).toMatchObject({ status: 409, body: { error: "envio_incerto" } });
    expect(sent).toHaveLength(0);
  });

  it("processo que morreu no meio vira incerto, não reenvio", async () => {
    rows.push({
      conversationId: GROUP_ID,
      key: KEY,
      status: "sending",
      filename: "a.pdf",
      messageId: null,
      updatedAt: new Date(Date.now() - 6 * 60_000),
    });
    expect(await post()).toMatchObject({ status: 409, body: { error: "envio_incerto" } });
    expect(sent).toHaveLength(0);
  });

  it("saiu no WhatsApp e falhou ao gravar: conta como enviado", async () => {
    persistError = new Error("banco fora");
    expect(await post()).toMatchObject({ status: 200, body: { status: "sent", messageId: null } });
    persistError = null;
    expect(await post()).toMatchObject({ status: 200, body: { idempotent: true } });
    expect(sent).toHaveLength(1);
  });

  it("recusa o que não é PDF, arquivo grande, sem arquivo, nome e chave ruins", async () => {
    expect((await post({ data: Buffer.from("<html>") })).body.error).toBe("arquivo_nao_pdf");
    expect((await post({ data: null })).body.error).toBe("arquivo_ausente");
    expect((await post({ fields: { nome: "relatorio.exe" } })).body.error).toBe("nome_invalido");
    expect((await post({ fields: { chave: "com espaço" } })).status).toBe(400);
    const big = Buffer.concat([PDF, Buffer.alloc(GROUP_DOCUMENT_MAX_SIZE)]);
    expect(await post({ data: big })).toMatchObject({ status: 413, body: { error: "arquivo_grande" } });
    expect(sent).toHaveLength(0);
    expect(rows).toHaveLength(0);
  });

  it("sem token válido é 401; token comum não manda PDF; grupo apagado é 409", async () => {
    expect((await post({ token: "azv_outro" })).status).toBe(401);
    groupExists = false;
    expect((await post()).body.error).toBe("grupo_indisponivel");
    tokenRow.documentConversationId = null;
    expect(await post()).toMatchObject({ status: 403, body: { error: "token_sem_grupo" } });
    tokenRow.active = false;
    expect((await post()).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("o token de grupo não escreve para telefone", async () => {
    const instance = await app();
    const res = await instance.inject({
      method: "POST",
      url: "/integrations/messages",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { telefone: "21999998888", mensagem: "oi" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("token_so_de_grupo");
  });
});
