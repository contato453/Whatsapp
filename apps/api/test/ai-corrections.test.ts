import { beforeEach, afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import pino from "pino";
import { AI_CORRECTION_METADATA_KEY, aiCorrectionContent, parseAiCorrectionContent, readAiCorrection } from "@azvchat/shared";
import { registerErrorHandler } from "../src/lib/errors.js";
import { createSecretCipher } from "../src/lib/ai-secrets.js";
import type { AuthTokenPayload } from "../src/lib/auth.js";
import { clearPermissionCache } from "../src/lib/permissions.js";
import { aiRoutes } from "../src/modules/ai/routes.js";
import { suggestCorrectionQuestion } from "../src/modules/ai/corrections.js";
import { chunkSource } from "../src/services/ai/knowledge.js";
import type { AppDeps } from "../src/types.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * "Corrigir resposta" na bolha da IA:
 *   1. a correção vira P/R na base do agente que respondeu, e não sai nada
 *      pelo WhatsApp;
 *   2. corrigir de novo edita a MESMA fonte;
 *   3. a chave `ai.knowledge.manage` abre a base e a correção, mas não os
 *      agentes nem as automações;
 *   4. sem chave, 403; conversa fora do alcance, 404;
 *   5. excluir a fonte pela base tira a marca da bolha.
 */

const ORG = "org-1";
const DEP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_DEP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INST = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CONV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const HIDDEN_CONV = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const AGENT_AI = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const AI_MSG = "11111111-1111-4111-8111-111111111111";
const HIDDEN_AI_MSG = "22222222-2222-4222-8222-222222222222";
const OURS_MSG = "33333333-3333-4333-8333-333333333333";
const CIPHER = createSecretCipher({ aiSecretsKey: "d".repeat(64), jwtSecret: "x".repeat(32) });

const TRAINER: AuthTokenPayload = { sub: "trainer-1", organizationId: ORG, role: "agent", name: "Paula", email: "p@x" };
const PLAIN: AuthTokenPayload = { sub: "agent-2", organizationId: ORG, role: "agent", name: "Ana", email: "a@x" };

function aiMetadata() {
  return { origem: "ai", aiAgentId: AGENT_AI, aiAgentName: "CS Azevedo", aiSessionId: "s-1", aiProvider: "openai", aiModel: "gpt" };
}

describe("correção de resposta da IA", () => {
  let db: MemoryPrisma;
  let app: FastifyInstance;
  let token: (user: AuthTokenPayload) => string;
  const emitted: unknown[] = [];

  beforeEach(async () => {
    clearPermissionCache();
    emitted.length = 0;
    db = new MemoryPrisma();
    db.seed("organization", { id: ORG, name: "Azevedo" });
    db.seed("department", { id: DEP, organizationId: ORG, name: "CS", color: null, isInternal: false, defaultAssigneeId: null });
    db.seed("department", { id: OTHER_DEP, organizationId: ORG, name: "Fiscal", color: null, isInternal: false, defaultAssigneeId: null });
    db.seed("whatsAppInstance", { id: INST, organizationId: ORG, name: "CS" });
    db.seed("user", { id: TRAINER.sub, organizationId: ORG, name: "Paula", role: "agent" });
    for (const user of [TRAINER, PLAIN]) {
      db.seed("userWhatsAppInstance", { userId: user.sub, whatsappInstanceId: INST });
      db.seed("userDepartment", { userId: user.sub, departmentId: DEP });
    }
    // O escritório liga para o perfil Usuário só a chave de treinar a IA.
    db.seed("rolePermission", { organizationId: ORG, role: "agent", action: "ai.knowledge.manage", allowed: true });
    db.seed("aiAgent", { id: AGENT_AI, organizationId: ORG, name: "CS Azevedo", status: "active", isGeneral: true });
    db.seed("conversation", { id: CONV, organizationId: ORG, whatsappInstanceId: INST, departmentId: DEP, assignedUserId: null, type: "group" });
    db.seed("conversation", { id: HIDDEN_CONV, organizationId: ORG, whatsappInstanceId: INST, departmentId: OTHER_DEP, assignedUserId: null, type: "group" });
    const base = Date.parse("2026-12-21T12:00:00Z");
    const message = (id: string, conversationId: string, offset: number, row: Record<string, unknown>) =>
      db.seed("message", { id, organizationId: ORG, conversationId, timestamp: new Date(base + offset * 1000), deletedAt: null, metadata: {}, type: "text", ...row });
    message("m-old", CONV, 1, { direction: "inbound", content: "Bom dia" });
    message(OURS_MSG, CONV, 2, { direction: "outbound", content: "Bom dia! Como posso ajudar?", metadata: {} });
    message("m-q1", CONV, 3, { direction: "inbound", content: "Qual o prazo para entregar a DCTFWeb?" });
    message("m-q2", CONV, 4, { direction: "inbound", content: "É deste mês" });
    message(AI_MSG, CONV, 5, { direction: "outbound", content: "Vou verificar e te retorno.", metadata: aiMetadata() });
    message(HIDDEN_AI_MSG, HIDDEN_CONV, 5, { direction: "outbound", content: "Resposta do Fiscal", metadata: aiMetadata() });

    app = Fastify();
    await app.register(jwt, { secret: "segredo-de-teste-com-tamanho-suficiente" });
    app.decorate("verifySession", async (payload: AuthTokenPayload) => payload);
    registerErrorHandler(app);
    const deps = {
      prisma: db.client(),
      logger: pino({ level: "silent" }),
      audit: { record: () => undefined },
      aiCipher: CIPHER,
      aiRuntime: {},
      io: { to: () => ({ emit: (_event: string, payload: unknown) => emitted.push(payload) }) },
    } as unknown as AppDeps;
    await aiRoutes(app, deps);
    await app.ready();
    token = (user) => app.jwt.sign(user);
  });
  afterEach(async () => {
    await app.close();
  });

  const auth = (user: AuthTokenPayload) => ({ authorization: `Bearer ${token(user)}` });

  it("sugere a pergunta com as mensagens do cliente logo antes da resposta", async () => {
    const res = await app.inject({ method: "GET", url: `/ai/messages/${AI_MSG}/correction`, headers: auth(TRAINER) });
    expect(res.statusCode).toBe(200);
    const { context } = res.json();
    expect(context.suggestedQuestion).toBe("Qual o prazo para entregar a DCTFWeb?\nÉ deste mês");
    expect(context.aiAnswer).toBe("Vou verificar e te retorno.");
    expect(context.agent).toEqual({ id: AGENT_AI, name: "CS Azevedo" });
    expect(context.correction).toBeNull();
  });

  it("grava a correção como P/R na base do agente, marca a bolha e edita a mesma fonte na segunda vez", async () => {
    const first = await app.inject({
      method: "PUT",
      url: `/ai/messages/${AI_MSG}/correction`,
      headers: auth(TRAINER),
      payload: { question: "Qual o prazo da DCTFWeb?", answer: "Até o dia 15 do mês seguinte.\n\nSe cair no fim de semana, antecipa." },
    });
    expect(first.statusCode).toBe(200);
    const sources = db.rows("aiKnowledgeSource");
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ kind: "faq", correctedMessageId: AI_MSG, createdById: TRAINER.sub });
    // A linha em branco de dentro da resposta some: senão o par P/R viraria dois trechos.
    expect(chunkSource(sources[0] as never)).toHaveLength(1);
    expect(db.rows("aiAgentKnowledgeSource")).toEqual([expect.objectContaining({ agentId: AGENT_AI, sourceId: sources[0]!.id })]);
    const message = db.rows("message").find((row) => row.id === AI_MSG)!;
    expect(message.content).toBe("Vou verificar e te retorno.");
    expect(readAiCorrection(message.metadata)).toMatchObject({ byName: "Paula", sourceId: sources[0]!.id });
    expect((message.metadata as Record<string, unknown>).aiAgentId).toBe(AGENT_AI);
    expect(emitted).toHaveLength(1);

    const second = await app.inject({
      method: "PUT",
      url: `/ai/messages/${AI_MSG}/correction`,
      headers: auth(TRAINER),
      payload: { question: "Qual o prazo da DCTFWeb?", answer: "Até o dia 15 do mês seguinte." },
    });
    expect(second.statusCode).toBe(200);
    expect(db.rows("aiKnowledgeSource")).toHaveLength(1);
    expect(db.rows("aiAgentKnowledgeSource")).toHaveLength(1);
    expect(second.json().correction.answer).toBe("Até o dia 15 do mês seguinte.");
  });

  it("excluir a fonte pela base tira a marca da bolha", async () => {
    await app.inject({ method: "PUT", url: `/ai/messages/${AI_MSG}/correction`, headers: auth(TRAINER), payload: { question: "Prazo da DCTFWeb?", answer: "Dia 15." } });
    const sourceId = db.rows("aiKnowledgeSource")[0]!.id as string;
    const res = await app.inject({ method: "DELETE", url: `/ai/knowledge/${sourceId}`, headers: auth(TRAINER) });
    expect(res.statusCode).toBe(200);
    const message = db.rows("message").find((row) => row.id === AI_MSG)!;
    expect((message.metadata as Record<string, unknown>)[AI_CORRECTION_METADATA_KEY]).toBeUndefined();
  });

  it("a chave de treinar abre a base, mas não os agentes nem as automações", async () => {
    expect((await app.inject({ method: "GET", url: "/ai/knowledge", headers: auth(TRAINER) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/ai/agents", headers: auth(TRAINER) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/ai/automations", headers: auth(TRAINER) })).statusCode).toBe(403);
  });

  it("sem a chave é 403, e conversa fora do alcance responde como se não existisse", async () => {
    db.rows("rolePermission").length = 0;
    clearPermissionCache();
    const denied = await app.inject({ method: "GET", url: `/ai/messages/${AI_MSG}/correction`, headers: auth(PLAIN) });
    expect(denied.statusCode).toBe(403);
    db.seed("rolePermission", { organizationId: ORG, role: "agent", action: "ai.knowledge.manage", allowed: true });
    clearPermissionCache();
    const hidden = await app.inject({ method: "GET", url: `/ai/messages/${HIDDEN_AI_MSG}/correction`, headers: auth(TRAINER) });
    expect(hidden.statusCode).toBe(404);
  });

  it("recusa corrigir mensagem que não foi da IA", async () => {
    const res = await app.inject({ method: "GET", url: `/ai/messages/${OURS_MSG}/correction`, headers: auth(TRAINER) });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe("ai_correction_not_ai_message");
  });
});

describe("pergunta sugerida e formato da correção", () => {
  it("pula a outra mensagem da IA do mesmo turno e para na mensagem da equipe", () => {
    const rows = [
      { direction: "outbound", content: "Segue o arquivo", metadata: { origem: "ai" }, deletedAt: null },
      { direction: "inbound", content: "Me manda o contrato social", metadata: {}, deletedAt: null },
      { direction: "outbound", content: "Olá", metadata: {}, deletedAt: null },
      { direction: "inbound", content: "antes", metadata: {}, deletedAt: null },
    ] as never;
    expect(suggestCorrectionQuestion(rows)).toBe("Me manda o contrato social");
  });

  it("ida e volta do conteúdo P/R", () => {
    const content = aiCorrectionContent("Qual o\nprazo?", "Linha 1\n\nLinha 2");
    expect(content).toBe("P: Qual o prazo?\nR: Linha 1\nLinha 2");
    expect(parseAiCorrectionContent(content)).toEqual({ question: "Qual o prazo?", answer: "Linha 1\nLinha 2" });
  });
});
