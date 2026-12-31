import { beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import pino from "pino";
import type { AuthTokenPayload } from "../src/lib/auth.js";
import { registerErrorHandler } from "../src/lib/errors.js";
import { complaintRoutes } from "../src/modules/complaints/routes.js";
import type { AppDeps } from "../src/types.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * QUEM VÊ O QUÊ:
 *   1. quem não está na lista recebe 404, como se o módulo não existisse;
 *   2. quem vê só a CS não alcança o Financeiro por lista, id nem mudança de área;
 *   3. configurar e testar é só do administrador;
 *   4. ligar o envio é recusado se alguém que só vê a CS leria o Financeiro
 *      pela Inbox, inclusive pela cópia do grupo em outro número.
 */

const ORG = "org-1";
const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const CAROL = id(1);
const KAMILLE = id(2);
const CHIP = id(3);
const OUTRO_CHIP = id(4);
const QUALITY = id(5);
const RELATORIO = id(6);
const DA_CS = id(7);
const DO_FINANCEIRO = id(8);

const person = (sub: string, role: AuthTokenPayload["role"]): AuthTokenPayload => ({
  sub,
  organizationId: ORG,
  role,
  name: sub,
  email: `${sub}@x`,
});
const ADMIN = person("admin-1", "admin");
const GERENTE_CS = person(CAROL, "manager");
const DIRETORA = person(KAMILLE, "manager");

let db: MemoryPrisma;
let app: FastifyInstance;

const call = (user: AuthTokenPayload, method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${app.jwt.sign(user)}` } });

const list = (area: string) => `/complaints?area=${area}&from=2026-12-01&to=2026-12-31`;

const body = (over: object = {}) => ({
  enabled: true,
  sendEnabled: true,
  sendTime: "19:00",
  model: null,
  instanceIds: [CHIP],
  excludedConversationIds: [],
  csConversationId: QUALITY,
  financeiroConversationId: RELATORIO,
  viewers: [
    { userId: CAROL, areas: ["cs"], reviewAreas: ["cs"] },
    { userId: KAMILLE, areas: ["cs", "financeiro"], reviewAreas: ["financeiro"] },
  ],
  ...over,
});

beforeEach(async () => {
  db = new MemoryPrisma();
  db.seed("organization", { id: ORG, name: "Escritório" });
  for (const userId of [CAROL, KAMILLE]) {
    db.seed("user", { id: userId, organizationId: ORG, name: userId, role: "manager", status: "active" });
  }
  for (const chip of [CHIP, OUTRO_CHIP]) db.seed("whatsAppInstance", { id: chip, organizationId: ORG, name: chip });
  const group = (conversationId: string, chip: string, externalChatId: string) =>
    db.seed("conversation", {
      id: conversationId,
      organizationId: ORG,
      type: "group",
      externalChatId,
      whatsappInstanceId: chip,
      departmentId: null,
      title: externalChatId,
      customTitle: null,
    });
  group(QUALITY, CHIP, "quality@g.us");
  group(RELATORIO, CHIP, "relatorio@g.us");
  const settings = db.seed("complaintSettings", { organizationId: ORG, enabled: false, sendEnabled: false });
  db.seed("complaintViewer", { settingsId: settings.id, userId: CAROL, areas: ["cs"], reviewAreas: ["cs"] });
  db.seed("complaintViewer", {
    settingsId: settings.id,
    userId: KAMILLE,
    areas: ["cs", "financeiro"],
    reviewAreas: ["financeiro"],
  });
  for (const [complaintId, area] of [
    [DA_CS, "cs"],
    [DO_FINANCEIRO, "financeiro"],
  ]) {
    db.seed("complaint", {
      id: complaintId,
      organizationId: ORG,
      isTest: false,
      dedupeKey: area,
      chatKey: "c",
      area,
      areaUncertain: false,
      severity: "leve",
      impact: "incomodo",
      situation: "aberta",
      companyKey: "c",
      companyName: "Padaria Aurora",
      complainantName: null,
      reason: "Demora",
      excerpt: "cadê?",
      handledByName: null,
      fromAudio: false,
      occurredAt: new Date("2026-12-10T15:00:00Z"),
      conversationId: null,
    });
  }
  app = Fastify();
  await app.register(jwt, { secret: "segredo-de-teste-com-tamanho-suficiente" });
  app.decorate("verifySession", async (payload: AuthTokenPayload) => payload);
  registerErrorHandler(app);
  await complaintRoutes(app, {
    prisma: db.client(),
    logger: pino({ level: "silent" }),
    audit: { record: () => undefined },
    storage: {},
    aiCipher: {},
    azevedoOs: { enabled: false },
  } as unknown as AppDeps);
  await app.ready();
});

describe("reclamações: acesso", { timeout: 20_000 }, () => {
  it("fora da lista, ou atendente mesmo na lista, é 404", async () => {
    expect((await call(person(id(9), "supervisor"), "GET", "/complaints/access")).statusCode).toBe(404);
    expect((await call(person(CAROL, "agent"), "GET", "/complaints/access")).statusCode).toBe(404);
  });

  it("quem vê só a CS não alcança o Financeiro", async () => {
    const cs = await call(GERENTE_CS, "GET", list("cs"));
    expect(cs.json().complaints.map((item: { id: string }) => item.id)).toEqual([DA_CS]);
    expect((await call(GERENTE_CS, "GET", list("financeiro"))).statusCode).toBe(404);
    const review = { reviewStatus: "confirmed" };
    expect((await call(GERENTE_CS, "POST", `/complaints/${DO_FINANCEIRO}/review`, review)).statusCode).toBe(404);
    expect((await call(GERENTE_CS, "POST", `/complaints/${DA_CS}/review`, { area: "financeiro" })).statusCode).toBe(403);
    expect((await call(GERENTE_CS, "POST", `/complaints/${DA_CS}/review`, review)).json().complaint.reviewStatus).toBe(
      "confirmed",
    );
  });

  it("ver não é conferir", async () => {
    const response = await call(DIRETORA, "POST", `/complaints/${DA_CS}/review`, { reviewStatus: "discarded" });
    expect(response.statusCode).toBe(403);
  });

  it("configurar e testar é só do administrador", async () => {
    expect((await call(DIRETORA, "GET", "/complaints/settings")).statusCode).toBe(403);
    expect((await call(DIRETORA, "PUT", "/complaints/settings", body())).statusCode).toBe(403);
    expect((await call(DIRETORA, "POST", "/complaints/runs", { from: "2026-12-01", to: "2026-12-02" })).statusCode).toBe(403);
    expect((await call(DIRETORA, "GET", `${list("cs")}&test=true`)).statusCode).toBe(404);
  });
});

describe("reclamações: configuração", { timeout: 20_000 }, () => {
  it("salva, e ligar não dispara leitura no mesmo dia", async () => {
    const response = await call(ADMIN, "PUT", "/complaints/settings", body());
    expect(response.statusCode).toBe(200);
    expect(response.json().settings).toMatchObject({ enabled: true, instanceIds: [CHIP], sendTime: "19:00" });
    expect(db.rows("complaintSettings")[0]?.lastNightlyDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(db.rows("complaintViewer")).toHaveLength(2);
  });

  it("recusa o envio quando quem vê só a CS lê a CÓPIA do grupo do Financeiro", async () => {
    db.seed("conversation", {
      id: id(9),
      organizationId: ORG,
      type: "group",
      externalChatId: "relatorio@g.us",
      whatsappInstanceId: OUTRO_CHIP,
      departmentId: null,
    });
    db.seed("userWhatsAppInstance", { userId: CAROL, whatsappInstanceId: OUTRO_CHIP });
    const refused = await call(ADMIN, "PUT", "/complaints/settings", body());
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toBe("report_exposed");
    expect((await call(ADMIN, "PUT", "/complaints/settings", body({ sendEnabled: false }))).statusCode).toBe(200);
  });

  it("a prévia mostra o texto do dia, só para o administrador, e não manda nada", async () => {
    const day = { area: "cs", date: "2026-12-10" };
    expect((await call(DIRETORA, "POST", "/complaints/report-preview", day)).statusCode).toBe(403);
    const response = await call(ADMIN, "POST", "/complaints/report-preview", day);
    expect(response.json().text).toContain("*Leves, em aberto:*\n\n1. Padaria Aurora: Demora.");
    expect(db.rows("complaintDelivery")).toHaveLength(0);
  });

  it("recusa atendente na lista e teste longo demais", async () => {
    db.seed("user", { id: id(9), organizationId: ORG, name: "Ana", role: "agent", status: "active" });
    const viewers = [{ userId: id(9), areas: ["cs"], reviewAreas: [] }];
    expect((await call(ADMIN, "PUT", "/complaints/settings", body({ viewers }))).statusCode).toBe(422);
    await call(ADMIN, "PUT", "/complaints/settings", body({ sendEnabled: false }));
    expect((await call(ADMIN, "POST", "/complaints/runs", { from: "2026-10-01", to: "2026-12-02" })).statusCode).toBe(422);
  });
});
