import { beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { PrismaClient } from "@azvchat/database";
import { registerErrorHandler } from "../src/lib/errors.js";
import { hashReadApiKey, registerReadApiRoutes } from "../src/modules/integrations/read-api.js";
import type { AppDeps } from "../src/types.js";

/**
 * API de leitura por chave de máquina. O que estes testes trancam: (1) sem
 * chave válida nada passa; (2) o alcance é a organização da chave; (3) a
 * resposta diz quem escreveu cada mensagem e traz a transcrição do áudio;
 * (4) nenhum caminho escreve em dado de atendimento — o dublê do Prisma lança
 * em qualquer escrita que não seja o contador de uso da própria chave.
 */

const KEY = "azvr_uma-chave-de-leitura-com-entropia-suficiente";
const ORG = "org-1";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CONV_ID = "33333333-3333-4333-8333-333333333333";

interface Recorded {
  audits: Array<{ action: string; metadata?: Record<string, unknown> }>;
  conversationWhere: unknown[];
  keyUpdates: number;
}
let recorded: Recorded;

function writeGuard(model: string) {
  const fail = () => {
    throw new Error(`escrita proibida em ${model}`);
  };
  return { create: fail, update: fail, updateMany: fail, delete: fail, deleteMany: fail, upsert: fail, createMany: fail };
}

function buildApp(opts: { active?: boolean } = {}): FastifyInstance {
  const key = {
    id: "rak-1",
    organizationId: ORG,
    name: "Canal",
    tokenPrefix: "azvr_umachave",
    tokenHash: hashReadApiKey(KEY),
    active: opts.active ?? true,
    lastUsedAt: null,
    usageCount: 0,
  };
  const prisma = {
    readApiKey: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) =>
        where.tokenHash === key.tokenHash ? key : null,
      update: async () => {
        recorded.keyUpdates += 1;
        return key;
      },
    },
    user: {
      ...writeGuard("user"),
      findMany: async () => [{ id: USER_ID, name: "Jacqueline", role: "agent", status: "active" }],
    },
    conversation: {
      ...writeGuard("conversation"),
      count: async (args: { where: unknown }) => {
        recorded.conversationWhere.push(args.where);
        return 1;
      },
      findMany: async () => [
        {
          id: CONV_ID,
          type: "group",
          title: "Cliente X - Geral",
          customTitle: null,
          externalChatId: "123@g.us",
          status: "open",
          archivedAt: null,
          lastMessageAt: new Date("2026-12-10T12:00:00Z"),
          createdAt: new Date("2026-11-01T12:00:00Z"),
          assignedUser: { id: USER_ID, name: "Jacqueline" },
          department: { id: "d1", name: "CS" },
          instance: { id: "i1", name: "CHIP CS" },
        },
      ],
      findFirst: async ({ where }: { where: { id: string; organizationId: string } }) =>
        where.id === CONV_ID && where.organizationId === ORG ? { id: CONV_ID, type: "group" } : null,
    },
    aiCreditEntry: {
      ...writeGuard("aiCreditEntry"),
      findMany: async ({ where }: { where: { organizationId: string } }) =>
        where.organizationId === ORG
          ? [
              {
                id: "ce-1",
                kind: "balance",
                amountCents: 1000,
                effectiveAt: new Date("2026-12-01T00:00:00Z"),
                createdAt: new Date("2026-12-01T00:00:00Z"),
                note: null,
                createdBy: { id: USER_ID, name: "Lincoln" },
              },
            ]
          : [],
    },
    aiSettings: {
      ...writeGuard("aiSettings"),
      findUnique: async () => ({ lowBalanceAlertCents: 100 }),
    },
    aiUsageLog: {
      ...writeGuard("aiUsageLog"),
      findFirst: async () => null,
      groupBy: async () => [{ kind: "chat", _count: { _all: 3 }, _sum: { costMicros: 9_500_000 } }],
      aggregate: async () => ({ _count: { _all: 0 }, _sum: { costMicros: 0 } }),
      count: async () => 0,
    },
    message: {
      ...writeGuard("message"),
      groupBy: async () => [{ conversationId: CONV_ID, _count: { _all: 7 } }],
      count: async () => 4,
      findMany: async () => [
        {
          id: "m1",
          timestamp: new Date("2026-12-10T10:00:00Z"),
          direction: "inbound",
          type: "text",
          content: "Bom dia, preciso da guia",
          filename: null,
          senderName: "Cliente",
          senderPhone: "5521999999999",
          sentByUserId: null,
          deletedAt: null,
          editedAt: null,
          metadata: null,
          sentByUser: null,
        },
        {
          id: "m2",
          timestamp: new Date("2026-12-10T10:05:00Z"),
          direction: "outbound",
          type: "audio",
          content: null,
          filename: null,
          senderName: null,
          senderPhone: null,
          sentByUserId: USER_ID,
          deletedAt: null,
          editedAt: null,
          metadata: { audioTranscript: { status: "ok", text: "Bom dia, já te mando", at: "x", attempts: 1 } },
          sentByUser: { id: USER_ID, name: "Jacqueline" },
        },
        {
          id: "m3",
          timestamp: new Date("2026-12-10T10:06:00Z"),
          direction: "outbound",
          type: "text",
          content: "texto apagado",
          filename: null,
          senderName: null,
          senderPhone: null,
          sentByUserId: USER_ID,
          deletedAt: new Date(),
          editedAt: null,
          metadata: null,
          sentByUser: { id: USER_ID, name: "Jacqueline" },
        },
        {
          id: "m4",
          timestamp: new Date("2026-12-10T10:07:00Z"),
          direction: "outbound",
          type: "text",
          content: "Mensagem automática",
          filename: null,
          senderName: "Automação",
          senderPhone: null,
          sentByUserId: null,
          deletedAt: null,
          editedAt: null,
          metadata: { origem: "automation" },
          sentByUser: null,
        },
      ],
    },
    personProfile: { findMany: async () => [] },
  } as unknown as PrismaClient;

  const deps = {
    prisma,
    audit: { record: (entry: { action: string; metadata?: Record<string, unknown> }) => recorded.audits.push(entry) },
  } as unknown as AppDeps;
  const app = Fastify();
  registerErrorHandler(app);
  registerReadApiRoutes(app, deps);
  return app;
}

const auth = { authorization: `Bearer ${KEY}` };

beforeEach(() => {
  recorded = { audits: [], conversationWhere: [], keyUpdates: 0 };
});

describe("API de leitura: autenticação", () => {
  it("recusa sem chave, chave desconhecida, prefixo errado e chave revogada", async () => {
    const app = buildApp();
    for (const headers of [
      {},
      { authorization: "Bearer azvr_outra-chave" },
      { authorization: "Bearer azv_token-de-envio" },
    ]) {
      const res = await app.inject({ method: "GET", url: "/integrations/read/users", headers });
      expect(res.statusCode).toBe(401);
    }
    const revoked = buildApp({ active: false });
    const res = await revoked.inject({ method: "GET", url: "/integrations/read/users", headers: auth });
    expect(res.statusCode).toBe(401);
    expect(recorded.audits).toHaveLength(0);
  });

  it("não existe rota de escrita", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "POST", url: "/integrations/read/conversations", headers: auth });
    expect(res.statusCode).toBe(404);
  });
});

describe("API de leitura: conteúdo", () => {
  it("lista o diretório de usuários e audita o acesso", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/integrations/read/users", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().users[0]).toEqual({ id: USER_ID, name: "Jacqueline", role: "agent", status: "active" });
    expect(recorded.audits[0]?.action).toBe("read_api.accessed");
    expect(recorded.keyUpdates).toBe(1);
  });

  it("filtra conversas pela organização da chave e por quem mandou mensagem no período", async () => {
    const app = buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/integrations/read/conversations?userId=${USER_ID}&match=sent&from=2026-12-01&to=2026-12-18`,
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(1);
    expect(body.conversations[0]).toMatchObject({ id: CONV_ID, messagesSentByUser: 7, whatsappInstance: { name: "CHIP CS" } });
    const where = JSON.stringify(recorded.conversationWhere[0]);
    expect(where).toContain(`"organizationId":"${ORG}"`);
    expect(where).toContain(`"sentByUserId":"${USER_ID}"`);
  });

  it("recusa data inválida", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/integrations/read/conversations?from=ontem", headers: auth });
    expect(res.statusCode).toBe(400);
  });

  it("entrega as mensagens com autor, transcrição e sem o texto das apagadas", async () => {
    const app = buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/integrations/read/conversations/${CONV_ID}/messages`,
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const [m1, m2, m3, m4] = res.json().messages;
    expect(m1.author).toMatchObject({ kind: "contato", name: "Cliente" });
    expect(m2.author).toMatchObject({ kind: "atendente", userId: USER_ID, name: "Jacqueline" });
    expect(m2.transcription).toEqual({ status: "ok", text: "Bom dia, já te mando" });
    expect(m3).toMatchObject({ deleted: true, content: null });
    expect(m4.author).toMatchObject({ kind: "sistema", origin: "automation" });
  });

  it("devolve o saldo estimado da IA sem os lançamentos e sem escrever nada", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/integrations/read/ai-balance", headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // US$ 10,00 informados menos US$ 9,50 de consumo.
    expect(body.balanceUsd).toBe(0.5);
    expect(body.estimated).toBe(true);
    expect(body.low).toBe(true);
    expect(body).not.toHaveProperty("entries");
    expect(JSON.stringify(body)).not.toContain("Lincoln");
    expect(recorded.audits.at(-1)?.metadata?.route).toBe("ai-balance");
  });

  it("o saldo também exige a chave", async () => {
    const app = buildApp();
    const res = await app.inject({ method: "GET", url: "/integrations/read/ai-balance" });
    expect(res.statusCode).toBe(401);
  });

  it("conversa de outra organização responde 404", async () => {
    const app = buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/integrations/read/conversations/${OTHER_CONV_ID}/messages`,
      headers: auth,
    });
    expect(res.statusCode).toBe(404);
  });
});
