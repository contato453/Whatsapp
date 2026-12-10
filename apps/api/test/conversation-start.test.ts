import { beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import type { PrismaClient } from "@azvchat/database";
import { maskBrazilNationalPhone } from "@azvchat/shared";
import { NumberCheckUnavailableError } from "@azvchat/whatsapp";
import { registerErrorHandler } from "../src/lib/errors.js";
import type { AuthTokenPayload } from "../src/lib/auth.js";
import { clearPermissionCache } from "../src/lib/permissions.js";
import {
  registerConversationStartRoutes,
  resetConversationNumberChecks,
} from "../src/modules/conversations/start.js";
import type { AppDeps } from "../src/types.js";

/**
 * Iniciar conversa com um número digitado.
 *
 * O que estes testes trancam: telefone inválido não chega no WhatsApp;
 * número sem conta é recusado antes de criar conversa; conversa que já
 * existe é aberta sem trocar o dono; conversa de outro atendente que a
 * pessoa não vê só devolve o nome de quem atende; o teto de conversas
 * novas é por usuário e não conta a que já existia.
 */

const INSTANCE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_INSTANCE_ID = "22222222-2222-4222-8222-222222222222";
const DEPT_ID = "33333333-3333-4333-8333-333333333333";
const CONV_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_USER_ID = "55555555-5555-4555-8555-555555555555";

interface World {
  role: AuthTokenPayload["role"];
  existing: Record<string, unknown> | null;
  visible: boolean;
  backup: boolean;
  connection: string;
  check: { exists: boolean; jid: string | null } | "throw" | "unavailable";
  startedCount: number;
  startLimit: number;
  checkLimit: number;
  instanceDepartmentId: string | null;
  departmentFound: boolean;
  departmentIds: string[];
  instanceIds: string[];
  permissionRows: Array<{ role: string; action: string; allowed: boolean }>;
  ensuredCreatedAt: Date;
  attendantName: string;
}

let world: World;
let ensured: Array<Record<string, unknown>>;
let updates: Array<Record<string, unknown>>;
let history: Array<Record<string, unknown>>;
let audits: Array<{ action: string; metadata?: Record<string, unknown> }>;
let checks: string[];

function resetWorld(): World {
  return {
    role: "admin",
    existing: null,
    visible: true,
    backup: false,
    connection: "connected",
    check: { exists: true, jid: "5521999990000@s.whatsapp.net" },
    startedCount: 0,
    startLimit: 20,
    checkLimit: 60,
    instanceDepartmentId: null,
    departmentFound: true,
    departmentIds: [DEPT_ID],
    instanceIds: [INSTANCE_ID],
    permissionRows: [],
    ensuredCreatedAt: new Date(),
    attendantName: "Camila Exemplo",
  };
}

function selfId(): string {
  return `user-${world.role}`;
}

async function buildApp(): Promise<FastifyInstance> {
  const instance = {
    id: INSTANCE_ID,
    organizationId: "org-1",
    name: "Comercial 01",
    phoneNumber: "5521988887777",
    status: "connected",
    isBackup: world.backup,
    departmentId: world.instanceDepartmentId,
  };
  const prisma = {
    rolePermission: {
      findMany: async () => world.permissionRows,
    },
    userWhatsAppInstance: {
      findMany: async () => world.instanceIds.map((whatsappInstanceId) => ({ whatsappInstanceId })),
    },
    userDepartment: {
      findMany: async () => world.departmentIds.map((departmentId) => ({ departmentId })),
    },
    whatsAppInstance: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === INSTANCE_ID ? instance : null,
      findMany: async () => [instance],
    },
    department: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        world.departmentFound && where.id === DEPT_ID ? { id: DEPT_ID } : null,
      findMany: async () => [{ id: DEPT_ID, name: "Comercial" }],
    },
    contact: { findMany: async () => [] },
    message: { findFirst: async () => null },
    auditLog: { count: async () => world.startedCount },
    conversationAssignmentHistory: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        history.push(data);
        return data;
      },
    },
    user: {
      findFirst: async ({ where }: { where: { id?: string; OR?: unknown } }) => {
        if (where.OR) {
          if (where.id !== selfId() && where.id !== OTHER_USER_ID) return null;
          if (where.id === OTHER_USER_ID && world.permissionRows.some((row) => row.allowed === false)) {
            return null;
          }
          return { id: where.id };
        }
        return { name: world.attendantName };
      },
      findMany: async () => [],
    },
    conversation: {
      findUnique: async () => world.existing,
      findMany: async () => [],
      findFirst: async () => (world.visible ? { id: CONV_ID } : null),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        return world.existing;
      },
    },
  } as unknown as PrismaClient;

  const deps = {
    config: {
      CONVERSATION_START_LIMIT_PER_HOUR: world.startLimit,
      CONVERSATION_NUMBER_CHECK_LIMIT_PER_HOUR: world.checkLimit,
    },
    prisma,
    logger: { info() {}, warn() {}, error() {} },
    audit: {
      record: (entry: { action: string; metadata?: Record<string, unknown> }) => {
        audits.push(entry);
      },
    },
    provider: {
      getConnectionStatus: async () => world.connection,
      checkNumber: async (_instanceId: string, jid: string) => {
        checks.push(jid);
        if (world.check === "throw") throw new Error("socket down 5521999990000");
        if (world.check === "unavailable") throw new NumberCheckUnavailableError(405);
        return world.check;
      },
    },
    ingest: {
      ensureConversation: async (input: Record<string, unknown>) => {
        ensured.push(input);
        return {
          id: CONV_ID,
          organizationId: "org-1",
          whatsappInstanceId: INSTANCE_ID,
          externalChatId: input.externalChatId,
          type: "individual",
          departmentId: world.instanceDepartmentId,
          assignedUserId: null,
          assignedToAll: false,
          customTitle: null,
          archivedAt: null,
          createdAt: world.ensuredCreatedAt,
        };
      },
    },
  } as unknown as AppDeps;

  const app = Fastify();
  await app.register(jwt, { secret: "segredo-de-teste" });
  app.decorate("verifySession", async (payload: AuthTokenPayload) => payload);
  registerErrorHandler(app);
  registerConversationStartRoutes(app, deps);
  await app.ready();
  return app;
}

function tokenFor(app: FastifyInstance): string {
  return app.jwt.sign({
    sub: selfId(),
    organizationId: "org-1",
    role: world.role,
    name: "Fulano de Tal",
    email: `${world.role}@example.com`,
  });
}

function start(app: FastifyInstance, body: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/conversations/start",
    headers: { authorization: `Bearer ${tokenFor(app)}` },
    payload: body,
  });
}

const baseBody = {
  phone: "(21) 99999-0000",
  instanceId: INSTANCE_ID,
  name: "Contato de exemplo",
  saveName: true,
};

beforeEach(() => {
  world = resetWorld();
  ensured = [];
  updates = [];
  history = [];
  audits = [];
  checks = [];
  clearPermissionCache();
  resetConversationNumberChecks();
});

describe("máscara do telefone nacional", () => {
  it("formata fixo e celular e não come o DDD 55", () => {
    expect(maskBrazilNationalPhone("21")).toBe("(21");
    expect(maskBrazilNationalPhone("219999")).toBe("(21) 9999");
    expect(maskBrazilNationalPhone("2133334444")).toBe("(21) 3333-4444");
    expect(maskBrazilNationalPhone("21999990000")).toBe("(21) 99999-0000");
    expect(maskBrazilNationalPhone("5599998888")).toBe("(55) 9999-8888");
  });
});

describe("POST /conversations/start", () => {
  it("recusa telefone inválido antes de falar com o WhatsApp", async () => {
    const app = await buildApp();
    const response = await start(app, { ...baseBody, phone: "123" });
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("telefone_invalido");
    expect(checks).toHaveLength(0);
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("recusa grupo", async () => {
    const app = await buildApp();
    const response = await start(app, { ...baseBody, phone: "120363000@g.us" });
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("grupo_nao_suportado");
    expect(checks).toHaveLength(0);
    await app.close();
  });

  it("número desconectado não é conferido", async () => {
    world.connection = "qr_required";
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("instance_offline");
    expect(checks).toHaveLength(0);
    await app.close();
  });

  it("número de backup não inicia conversa", async () => {
    world.backup = true;
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("instance_backup");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("número sem WhatsApp não cria conversa", async () => {
    world.check = { exists: false, jid: null };
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("number_not_on_whatsapp");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("rota de checagem ausente segue com o JID digitado e audita", async () => {
    world.check = "unavailable";
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(201);
    expect(response.json().created).toBe(true);
    expect(ensured[0]).toMatchObject({ externalChatId: "5521999990000@s.whatsapp.net" });
    const skipped = audits.find((entry) => entry.action === "conversation.number_unchecked");
    expect(skipped?.metadata).toMatchObject({
      instanceId: INSTANCE_ID,
      phone: "5521999990000",
      httpStatus: 405,
    });
    await app.close();
  });

  it("falha ao conferir vira 502 sem o telefone na resposta", async () => {
    world.check = "throw";
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toBe("number_check_failed");
    expect(JSON.stringify(response.json())).not.toContain("99999");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("atendente sem o número recebe 403", async () => {
    world.role = "agent";
    world.instanceIds = [];
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("instance_forbidden");
    expect(checks).toHaveLength(0);
    await app.close();
  });

  it("cria a conversa no JID que o WhatsApp devolveu, com nome e responsável", async () => {
    // Conta antiga: o dígito 9 que a pessoa digitou não está no endereço real.
    world.check = { exists: true, jid: "552199990000@s.whatsapp.net" };
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ conversationId: CONV_ID, created: true, archived: false });
    expect(ensured[0]).toMatchObject({
      externalChatId: "552199990000@s.whatsapp.net",
      callerName: "Contato de exemplo",
      callerPhone: "552199990000",
      isGroup: false,
    });
    expect(updates[0]).toMatchObject({
      customTitle: "Contato de exemplo",
      assignedToAll: false,
      assignedUser: { connect: { id: "user-admin" } },
    });
    expect(history[0]).toMatchObject({
      action: "assigned",
      toUserId: "user-admin",
      performedByUserId: "user-admin",
    });
    expect(audits.map((entry) => entry.action)).toContain("conversation.started");
    expect(audits.find((entry) => entry.action === "conversation.started")?.metadata).toMatchObject({
      instanceId: INSTANCE_ID,
      phone: "552199990000",
    });
    await app.close();
  });

  it("não grava o nome quando a pessoa desmarcou salvar", async () => {
    const app = await buildApp();
    const response = await start(app, { ...baseBody, saveName: false });
    expect(response.statusCode).toBe(201);
    expect(ensured[0]).toMatchObject({ callerName: null });
    expect(updates[0]).not.toHaveProperty("customTitle");
    await app.close();
  });

  it("conversa que já existe e a pessoa vê é aberta sem mudar o responsável", async () => {
    world.existing = {
      id: CONV_ID,
      organizationId: "org-1",
      assignedUserId: OTHER_USER_ID,
      archivedAt: null,
      createdAt: new Date("2020-01-01"),
      departmentId: null,
    };
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ conversationId: CONV_ID, created: false });
    expect(ensured).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(audits.map((entry) => entry.action)).toEqual(["conversation.opened_existing"]);
    await app.close();
  });

  it("gêmeo achado só dentro do ensure não é tratado como conversa nova", async () => {
    world.ensuredCreatedAt = new Date("2020-01-01");
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(200);
    expect(response.json().created).toBe(false);
    expect(updates).toHaveLength(0);
    expect(audits.map((entry) => entry.action)).not.toContain("conversation.started");
    await app.close();
  });

  it("conversa de outro atendente que o usuário não vê só diz quem atende", async () => {
    world.role = "agent";
    world.visible = false;
    world.existing = {
      id: CONV_ID,
      organizationId: "org-1",
      assignedUserId: OTHER_USER_ID,
      archivedAt: null,
      createdAt: new Date("2020-01-01"),
    };
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("conversation_taken");
    expect(response.json().message).toContain("Camila Exemplo");
    expect(response.json().conversationId).toBeUndefined();
    expect(JSON.stringify(response.json())).not.toContain(CONV_ID);
    expect(updates).toHaveLength(0);
    await app.close();
  });

  it("o teto de conversas novas recusa a 21ª e não cria", async () => {
    world.startedCount = 20;
    world.startLimit = 20;
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(429);
    expect(response.json().error).toBe("conversation_start_limit");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("abrir conversa existente não esbarra no teto", async () => {
    world.startedCount = 20;
    world.existing = {
      id: CONV_ID,
      assignedUserId: null,
      archivedAt: null,
      createdAt: new Date("2020-01-01"),
    };
    const app = await buildApp();
    const response = await start(app, baseBody);
    expect(response.statusCode).toBe(200);
    expect(response.json().created).toBe(false);
    await app.close();
  });

  it("sem permissão de transferir, outro responsável é recusado", async () => {
    world.role = "agent";
    world.permissionRows = [
      { role: "agent", action: "conversation.transfer_user", allowed: false },
    ];
    const app = await buildApp();
    const response = await start(app, { ...baseBody, assigneeId: OTHER_USER_ID });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("assignee_forbidden");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("departamento fora do alcance do atendente é recusado", async () => {
    world.role = "agent";
    world.departmentIds = [];
    const app = await buildApp();
    const response = await start(app, { ...baseBody, departmentId: DEPT_ID });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("department_forbidden");
    expect(ensured).toHaveLength(0);
    await app.close();
  });

  it("número de outra instância da organização não vaza para o atendente", async () => {
    world.role = "agent";
    const app = await buildApp();
    const response = await start(app, { ...baseBody, instanceId: OTHER_INSTANCE_ID });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

describe("POST /conversations/start/check", () => {
  it("diz se o número tem WhatsApp", async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/conversations/start/check",
      headers: { authorization: `Bearer ${tokenFor(app)}` },
      payload: { phone: "21999990000", instanceId: INSTANCE_ID },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ hasWhatsApp: true, unchecked: false });
    await app.close();
  });

  it("rota ausente não bloqueia a prévia", async () => {
    world.check = "unavailable";
    const app = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/conversations/start/check",
      headers: { authorization: `Bearer ${tokenFor(app)}` },
      payload: { phone: "21999990000", instanceId: INSTANCE_ID },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ hasWhatsApp: null, unchecked: true });
    expect(audits.map((entry) => entry.action)).not.toContain("conversation.number_unchecked");
    await app.close();
  });

  it("a segunda conferência além do teto é recusada", async () => {
    world.checkLimit = 1;
    const app = await buildApp();
    const headers = { authorization: `Bearer ${tokenFor(app)}` };
    const payload = { phone: "21999990000", instanceId: INSTANCE_ID };
    const first = await app.inject({
      method: "POST",
      url: "/conversations/start/check",
      headers,
      payload,
    });
    const second = await app.inject({
      method: "POST",
      url: "/conversations/start/check",
      headers,
      payload,
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    expect(second.json().error).toBe("number_check_limit");
    await app.close();
  });
});
