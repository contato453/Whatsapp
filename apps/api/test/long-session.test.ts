import { beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import bcrypt from "bcryptjs";
import type { PrismaClient, User } from "@azvchat/database";
import { LONG_SESSION_DAYS } from "@azvchat/shared";
import { createSessionVerifier, type AuthTokenPayload } from "../src/lib/auth.js";
import { registerErrorHandler } from "../src/lib/errors.js";
import { clearPermissionCache } from "../src/lib/permissions.js";
import { serializeUserDirectory } from "../src/lib/serialize.js";
import { isLongSessionValid } from "../src/lib/session-token.js";
import { authRoutes } from "../src/modules/auth/routes.js";
import { userRoutes } from "../src/modules/users/routes.js";
import type { AppDeps } from "../src/types.js";

/**
 * Sessão longa: 30 dias SÓ para quem o administrador marcou, com o resto da
 * equipe no prazo de sempre, e cortada na hora quando ele desmarca, redefine
 * a senha ou desativa. Um token de um mês que ninguém consegue derrubar seria
 * pior do que o login caindo toda hora.
 *
 * As rotas rodam com o verificador de sessão DE VERDADE: é ele que faz o
 * corte, e trocá-lo por um dublê provaria só metade da regra.
 */

const ORG = "org-1";
const ADMIN = "00000000-0000-4000-8000-000000000001";
const GERENTE = "00000000-0000-4000-8000-000000000002";
const ROBO = "00000000-0000-4000-8000-000000000003";
const SENHA = "senha-de-teste";
const HASH = bcrypt.hashSync(SENHA, 4);
const HORA = 60 * 60;

type Row = Record<string, unknown> & { id: string; role: string; longSessionSince: Date | null };

let users: Map<string, Row>;
let audits: Array<{ action: string; metadata?: Record<string, unknown> }>;
let overrides: Array<{ role: string; action: string; allowed: boolean }>;
let disconnected: ReturnType<typeof vi.fn>;
let app: FastifyInstance;

function row(id: string, role: string, longSessionSince: Date | null = null): Row {
  return {
    id,
    organizationId: ORG,
    name: `Pessoa ${role}`,
    email: `${id}@example.com`,
    passwordHash: HASH,
    role,
    status: "active",
    avatarUrl: null,
    signMessages: false,
    whatsappPhone: null,
    longSessionSince,
    notificationSound: "sound_1",
    notificationVolume: "medium",
    lastLoginAt: null,
    createdAt: new Date("2026-01-01T09:00:00Z"),
    updatedAt: new Date("2026-01-01T09:00:00Z"),
    // Parâmetros ausentes = restrição de horário desligada.
    organization: { attendanceSettings: null },
    whatsappAccess: [],
    departmentAccess: [],
  };
}

function fakePrisma(): PrismaClient {
  const user = {
    findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
      [...users.values()].find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
    // Trava do último administrador: aqui sempre existe outro ativo.
    count: async () => 1,
    findFirst: async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null,
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      const next = { ...users.get(where.id)!, ...data } as Row;
      users.set(where.id, next);
      return next;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const base = row("00000000-0000-4000-8000-000000000009", data.role as string);
      const created = { ...base, ...data, whatsappAccess: [], departmentAccess: [] } as Row;
      users.set(created.id, created);
      return created;
    },
  };
  const prisma = {
    user,
    rolePermission: { findMany: async () => overrides },
    organization: { findUnique: async () => ({ id: ORG, crmEnabled: true }) },
    attendanceSettings: { findUnique: async () => null, upsert: async () => null },
    $queryRaw: async () => [],
    $transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(prisma),
  };
  return prisma as unknown as PrismaClient;
}

async function buildTestApp(): Promise<FastifyInstance> {
  const prisma = fakePrisma();
  const deps = {
    prisma,
    config: { JWT_EXPIRES_IN: "12h" },
    audit: { record: (entry: (typeof audits)[number]) => void audits.push(entry) },
    // Uma aba aberta do usuário do assistente: é ela que precisa cair no corte.
    io: {
      sockets: { sockets: new Map([["s1", { data: { user: { sub: ROBO } }, disconnect: disconnected }]]) },
    },
  } as unknown as AppDeps;
  const instance = Fastify();
  await instance.register(jwt, { secret: "segredo-de-teste" });
  instance.decorate("verifySession", createSessionVerifier(prisma));
  registerErrorHandler(instance);
  await authRoutes(instance, deps);
  await userRoutes(instance, deps);
  await instance.ready();
  return instance;
}

async function login(id: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email: `${id}@example.com`, password: SENHA },
  });
  expect(response.statusCode).toBe(200);
  return response.json().token as string;
}

function lifetime(token: string): number {
  const { iat, exp } = app.jwt.decode<{ iat: number; exp: number }>(token)!;
  return exp - iat;
}

async function me(token: string): Promise<number> {
  const response = await app.inject({
    method: "GET",
    url: "/auth/me",
    headers: { authorization: `Bearer ${token}` },
  });
  return response.statusCode;
}

function patchUser(token: string, id: string, payload: Record<string, unknown>) {
  return app.inject({
    method: "PATCH",
    url: `/users/${id}`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
}

/** A marcação feita há uma hora: o corte de agora é sempre posterior ao login. */
const haUmaHora = () => new Date(Date.now() - HORA * 1000);

/** Token longo emitido há dez minutos, para o corte não empatar no mesmo segundo. */
function tokenLongoDeAntes(): string {
  return app.jwt.sign({
    sub: ROBO,
    organizationId: ORG,
    role: "admin",
    name: "Assistente",
    email: `${ROBO}@example.com`,
    long: true,
    iat: Math.floor(Date.now() / 1000) - 600,
  } as AuthTokenPayload);
}

beforeEach(async () => {
  clearPermissionCache();
  users = new Map([
    [ADMIN, row(ADMIN, "admin")],
    [GERENTE, row(GERENTE, "manager")],
    [ROBO, row(ROBO, "admin", haUmaHora())],
  ]);
  audits = [];
  overrides = [];
  disconnected = vi.fn();
  app = await buildTestApp();
});

describe("prazo do login", () => {
  it("a equipe continua com o prazo de sempre", async () => {
    expect(lifetime(await login(GERENTE))).toBe(12 * HORA);
    expect(lifetime(await login(ADMIN))).toBe(12 * HORA);
  });

  it("o usuário marcado recebe 30 dias, e o login longo fica na auditoria", async () => {
    const token = await login(ROBO);
    expect(lifetime(token)).toBe(LONG_SESSION_DAYS * 24 * HORA);
    expect(await me(token)).toBe(200);
    expect(audits.find((entry) => entry.action === "auth.login")?.metadata).toEqual({ longSession: true });
  });

  it("editar o próprio perfil devolve token com o mesmo prazo do login", async () => {
    for (const [id, esperado] of [
      [ROBO, LONG_SESSION_DAYS * 24 * HORA],
      [GERENTE, 12 * HORA],
    ] as const) {
      const response = await app.inject({
        method: "PATCH",
        url: "/auth/me",
        headers: { authorization: `Bearer ${await login(id)}` },
        payload: { name: "Nome Novo" },
      });
      expect(response.statusCode).toBe(200);
      expect(lifetime(response.json().token)).toBe(esperado);
    }
  });
});

describe("corte da sessão longa", () => {
  it("desativar o usuário derruba o token e a aba aberta", async () => {
    const token = tokenLongoDeAntes();
    expect(await me(token)).toBe(200);
    const response = await patchUser(await login(ADMIN), ROBO, { status: "inactive" });
    expect(response.statusCode).toBe(200);
    expect(await me(token)).toBe(401);
    expect(disconnected).toHaveBeenCalled();
  });

  it("desmarcar derruba na hora, e marcar de novo não ressuscita o token antigo", async () => {
    const token = tokenLongoDeAntes();
    const admin = await login(ADMIN);
    const response = await patchUser(admin, ROBO, { longSession: false });
    expect(response.json().user.longSession).toBe(false);
    expect(await me(token)).toBe(401);
    expect(disconnected).toHaveBeenCalled();

    await patchUser(admin, ROBO, { longSession: true });
    expect(await me(token)).toBe(401);
    expect(await me(await login(ROBO))).toBe(200);
  });

  it("redefinir a senha pelo cadastro derruba os tokens longos já emitidos", async () => {
    const token = tokenLongoDeAntes();
    await patchUser(await login(ADMIN), ROBO, { password: "outra-senha", longSession: true });
    expect(await me(token)).toBe(401);
    expect(disconnected).toHaveBeenCalled();
    expect(audits.find((entry) => entry.action === "user.updated")?.metadata).toEqual({
      longSessionsRevoked: true,
    });
  });

  it("salvar o cadastro por outro motivo não desloga ninguém", async () => {
    const token = tokenLongoDeAntes();
    await patchUser(await login(ADMIN), ROBO, { name: "Outro Nome", longSession: true });
    expect(await me(token)).toBe(200);
    expect(disconnected).not.toHaveBeenCalled();
  });

  it("a marca do token não vale sem a data no banco", () => {
    expect(isLongSessionValid(null, 100)).toBe(false);
    expect(isLongSessionValid(new Date(100_000), undefined)).toBe(false);
    expect(isLongSessionValid(new Date(100_900), 100)).toBe(true);
    expect(isLongSessionValid(new Date(101_000), 100)).toBe(false);
  });
});

describe("quem pode marcar", () => {
  it("administrador marca, e a auditoria registra ligar e desligar", async () => {
    const admin = await login(ADMIN);
    audits = [];
    expect((await patchUser(admin, GERENTE, { longSession: true })).statusCode).toBe(200);
    expect((await patchUser(admin, GERENTE, { longSession: false })).statusCode).toBe(200);
    expect(audits.map((entry) => entry.metadata)).toEqual([{ longSession: true }, { longSession: false }]);
  });

  it("criar já marcado também fica na auditoria", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/users",
      headers: { authorization: `Bearer ${await login(ADMIN)}` },
      payload: { name: "Assistente", email: "novo@example.com", password: SENHA, role: "admin", longSession: true },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().user.longSession).toBe(true);
    expect(audits.find((entry) => entry.action === "user.created")?.metadata).toEqual({
      role: "admin",
      longSession: true,
    });
  });

  it("quem não é administrador é recusado, mesmo com a chave de desativar usuários", async () => {
    overrides = [{ role: "manager", action: "user.deactivate", allowed: true }];
    const gerente = await login(GERENTE);
    for (const payload of [{ longSession: true }, { status: "active", longSession: true }]) {
      expect((await patchUser(gerente, GERENTE, payload)).statusCode).toBe(403);
    }
    expect(users.get(GERENTE)!.longSessionSince).toBeNull();
  });

  it("ninguém marca a si mesmo pela edição do próprio perfil", async () => {
    await app.inject({
      method: "PATCH",
      url: "/auth/me",
      headers: { authorization: `Bearer ${await login(GERENTE)}` },
      payload: { name: "Nome Novo", longSession: true },
    });
    expect(users.get(GERENTE)!.longSessionSince).toBeNull();
  });

  it("a marcação não circula no diretório de colegas", () => {
    expect(serializeUserDirectory(users.get(ROBO) as unknown as User)).not.toHaveProperty("longSession");
  });
});
