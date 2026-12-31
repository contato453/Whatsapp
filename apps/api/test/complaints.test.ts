import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { classifyComplaint, type ComplaintDto } from "@azvchat/shared";
import { AiProviderError, type AiChatRequest } from "../src/services/ai/provider.js";
import { ComplaintReviewer } from "../src/services/complaints/reviewer.js";
import { ComplaintWorker } from "../src/services/complaints/worker.js";
import { buildDailyReport, groupByClient } from "../src/lib/complaints/report.js";
import { parseComplaintResponse, verifiedExcerpt } from "../src/lib/complaints/response.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * O AGENTE REVISOR de ponta a ponta, com IA e WhatsApp de mentira.
 *
 * O que estes casos trancam:
 *   1. o mesmo grupo em dois números é lido UMA vez;
 *   2. dúvida de área vai para o Financeiro, nunca para a CS;
 *   3. falha não perde mensagem: a marca só anda quando a leitura deu certo;
 *   4. nada sai no WhatsApp com o envio desligado, e ligado sai uma vez só;
 *   5. quem vê só a CS não recebe o Financeiro nem pela Inbox;
 *   6. o conteúdo da conversa é dado, e vai mascarado e sem ferramenta.
 */

const ORG = "org-1";
const GRUPO = "123@g.us";
const CS = "chip-cs";
const FINANCEIRO = "chip-fin";
const IA_LINCOLN = "chip-ia";
/** Terça-feira, 04:00 em São Paulo. */
const MADRUGADA = new Date("2026-12-22T07:00:00Z");
/** Terça-feira em São Paulo: a leitura e, dez minutos depois, o relatório. */
const LEITURA = new Date("2026-12-22T21:50:00Z");
const RELATORIO = new Date("2026-12-22T22:00:00Z");
const DIA = 86_400_000;
const mais = (date: Date, days: number) => new Date(date.getTime() + days * DIA);

const chats: AiChatRequest[] = [];
const transcriptions: string[] = [];
let reply: (request: AiChatRequest) => string | null;
let check: (request: AiChatRequest) => string | null;
let digest: () => string | null;

vi.mock("../src/services/ai/credentials.js", () => ({
  resolveCredentials: async () => ({
    kind: "openai",
    apiKey: "sk-teste",
    defaultModel: "gpt-6-luna",
    provider: {
      kind: "openai",
      chat: async (request: AiChatRequest) => {
        chats.push(request);
        const checking = String(request.messages[1]?.content).includes("Candidatas:");
        const writing = String(request.messages[0]?.content).includes("relatório diário");
        return {
          content: writing ? digest() : checking ? check(request) : reply(request),
          toolCalls: [],
          usage: { inputTokens: 1_000, outputTokens: 200 },
          finishReason: "stop",
        };
      },
      transcribeAudio: async (request: { model: string }) => {
        transcriptions.push(request.model);
        return { text: "a guia veio vencida", seconds: 30, usage: { inputTokens: 0, outputTokens: 0 } };
      },
    },
  }),
}));

const NADA = JSON.stringify({ reclamacoes: [], atualizacoes: [] });

function complaint(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    reclamacoes: [
      {
        mensagem: "M1",
        area: "cs",
        area_certa: true,
        fatos: ["vencido_ou_vence_hoje"],
        motivo: "Guia enviada depois do vencimento",
        trecho: "a guia veio vencida",
        situacao: "aberta",
        como_foi_tratada: null,
        ...over,
      },
    ],
    atualizacoes: [],
  });
}

const isCheck = (request: AiChatRequest) => userText(request).includes("Candidatas:");
/** Só as leituras: a conferência é outra chamada, com o próprio prompt. */
const reads = () => chats.filter((request) => !isCheck(request));

function verdict(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    conferencia: [
      {
        candidata: "C1",
        confirma: true,
        repete: null,
        fatos: ["vencido_ou_vence_hoje"],
        area: "cs",
        area_certa: true,
        ...over,
      },
    ],
  });
}

const userText = (request?: AiChatRequest) =>
  String(request?.messages.find((message) => message.role === "user")?.content ?? "");

let db: MemoryPrisma;
let sent: Array<{ instanceId: string; to: string; text: string }>;
let sendFails: boolean;
let plans: () => Map<string, { code: string | null; label: string }>;

function deps() {
  return {
    prisma: db.client(),
    logger: pino({ level: "silent" }),
    io: () => ({ to: () => ({ emit: () => undefined }) }) as never,
    storage: { read: async () => Buffer.from("audio") } as never,
    aiCipher: {} as never,
    audit: { record: () => undefined } as never,
    azevedoOs: { enabled: true, companyPlans: async () => plans() },
    provider: {
      getConnectionStatus: async () => "connected",
      sendText: async (instanceId: string, to: string, text: string) => {
        if (sendFails) throw new Error("fora do ar");
        sent.push({ instanceId, to, text });
        return { externalMessageId: `out-${sent.length}`, timestamp: new Date() };
      },
    } as never,
  };
}

function conversation(id: string, chip: string, externalChatId = GRUPO, over: Record<string, unknown> = {}) {
  db.seed("conversation", {
    id,
    organizationId: ORG,
    whatsappInstanceId: chip,
    type: externalChatId.endsWith("@g.us") ? "group" : "individual",
    externalChatId,
    title: "Padaria Aurora",
    customTitle: null,
    externalReference: null,
    externalSource: null,
    departmentId: null,
    assignedUserId: null,
    ...over,
  });
}

function message(conversationId: string, externalMessageId: string, content: string, over: Record<string, unknown> = {}) {
  const at = new Date("2026-12-21T18:00:00Z");
  return db.seed("message", {
    organizationId: ORG,
    conversationId,
    externalMessageId,
    direction: "inbound",
    type: "text",
    content,
    senderExternalId: "cliente@lid",
    senderName: "Marcos",
    senderPhone: null,
    sentByUserId: null,
    timestamp: at,
    createdAt: at,
    mediaUrl: null,
    deletedAt: null,
    mimeType: null,
    filename: null,
    ...over,
  });
}

function settings(over: Record<string, unknown> = {}) {
  const row = db.seed("complaintSettings", {
    organizationId: ORG,
    enabled: true,
    sendEnabled: false,
    sendTime: "19:00",
    model: null,
    excludedConversationIds: [],
    csConversationId: null,
    financeiroConversationId: null,
    lastNightlyDate: null,
    sendEnabledAt: null,
    ...over,
  });
  for (const instanceId of [CS, FINANCEIRO]) db.seed("complaintMonitoredInstance", { settingsId: row.id, instanceId });
  return row;
}

beforeEach(() => {
  db = new MemoryPrisma();
  chats.length = 0;
  transcriptions.length = 0;
  sent = [];
  sendFails = false;
  plans = () => new Map();
  reply = () => NADA;
  check = () => verdict();
  digest = () => null;
  db.seed("organization", { id: ORG, name: "Escritório" });
  for (const id of [CS, FINANCEIRO, IA_LINCOLN]) {
    db.seed("whatsAppInstance", { id, organizationId: ORG, name: id, phoneNumber: null });
  }
});

describe("leitura da noite", { timeout: 20_000 }, () => {
  it("lê uma vez o grupo que está em dois números e grava a reclamação", async () => {
    settings();
    conversation("c1", CS);
    conversation("c2", FINANCEIRO);
    message("c1", "m1", "Olha, a guia veio vencida de novo. Meu CPF é 123.456.789-09");
    message("c2", "m1", "Olha, a guia veio vencida de novo. Meu CPF é 123.456.789-09");
    reply = () => complaint();

    await new ComplaintWorker(deps()).tick(MADRUGADA);

    expect(reads()).toHaveLength(1);
    expect(userText(chats[0]).match(/guia veio vencida/g)).toHaveLength(1);
    expect(userText(chats[0])).not.toContain("123.456.789-09");
    expect(chats[0]?.tools).toEqual([]);
    const [saved] = db.rows("complaint");
    expect(db.rows("complaint")).toHaveLength(1);
    expect(saved).toMatchObject({
      area: "cs",
      severity: "pesada",
      companyName: "Padaria Aurora",
      complainantName: "Marcos",
      excerpt: "a guia veio vencida",
      isTest: false,
    });
    expect(db.rows("aiUsageLog")[0]).toMatchObject({ kind: "complaints", outcome: "ok" });
    expect(db.rows("complaintRun")[0]).toMatchObject({ status: "completed", processedCount: 1, complaintCount: 1 });
  });

  it.each([
    ["2027-02-25T07:00:00Z", "gpt-4o-mini-transcribe"],
    ["2027-02-26T07:00:00Z", "gpt-transcribe"],
  ])("em %s o áudio do cliente é transcrito com %s e lido como texto", async (now, model) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    try {
      settings();
      conversation("c1", CS);
      const at = new Date(Date.now() - 12 * 3_600_000);
      message("c1", "m1", "", {
        type: "audio",
        mediaUrl: "chip/audio.ogg",
        mimeType: "audio/ogg",
        metadata: { durationSeconds: 30 },
        timestamp: at,
        createdAt: at,
      });
      await new ComplaintWorker(deps()).tick(new Date());
      expect(transcriptions).toEqual([model]);
      expect(userText(chats[0])).toContain("a guia veio vencida");
    } finally {
      vi.useRealTimers();
    }
  });

  it("não lê duas vezes no mesmo dia nem relê mensagem já lida", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "Bom dia");
    const worker = new ComplaintWorker(deps());
    await worker.tick(MADRUGADA);
    await worker.tick(new Date(MADRUGADA.getTime() + 600_000));
    await worker.tick(new Date(MADRUGADA.getTime() + 86_400_000));
    expect(db.rows("complaintRun")).toHaveLength(2);
    expect(chats).toHaveLength(1);
  });

  it("não começa antes da hora e fica parado quando desligado", async () => {
    const row = settings();
    conversation("c1", CS);
    message("c1", "m1", "Bom dia");
    await new ComplaintWorker(deps()).tick(new Date("2026-12-22T05:00:00Z"));
    row.enabled = false;
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaintRun")).toHaveLength(0);
  });

  it("falha da IA não perde a mensagem: a noite seguinte relê do mesmo ponto", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => {
      throw new AiProviderError("insufficient_quota", "sem crédito");
    };
    const worker = new ComplaintWorker(deps());
    await worker.tick(MADRUGADA);
    expect(db.rows("complaintRun")[0]).toMatchObject({ status: "failed", failureReason: "ai_unavailable" });

    reply = () => complaint();
    await worker.tick(new Date(MADRUGADA.getTime() + 86_400_000));
    expect(db.rows("complaint")).toHaveLength(1);
  });

  it("dúvida de área cai no Financeiro, marcada", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => complaint({ area_certa: false });
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaint")[0]).toMatchObject({ area: "financeiro", areaUncertain: true });
  });

  it("discordância de área entre as duas passadas, ou dinheiro do escritório no texto, cai no Financeiro", async () => {
    settings();
    conversation("c1", CS);
    conversation("c2", CS, "outro@g.us");
    message("c1", "m1", "a guia veio vencida");
    message("c2", "m2", "Desconta das taxas que paguei repetidas por falta de atenção de vocês");
    reply = (request) => complaint(userText(request).includes("taxas") ? { trecho: "Desconta das taxas" } : {});
    check = (request) => verdict(userText(request).includes("taxas") ? {} : { area: "financeiro" });
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaint").map((row) => [row.area, row.areaUncertain])).toEqual([
      ["financeiro", true],
      ["financeiro", true],
    ]);
  });

  it("a conferência tira o que não é reclamação e define a gravidade pelos fatos", async () => {
    settings();
    conversation("c1", CS);
    conversation("c2", CS, "outro@g.us");
    message("c1", "m1", "Pode me mandar a guia?");
    message("c2", "m2", "Os contracheques vieram com o nome errado");
    reply = () => complaint({ trecho: "" });
    check = (request) => verdict(userText(request).includes("Pode me mandar") ? { confirma: false } : { fatos: [] });
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaint")).toHaveLength(1);
    expect(db.rows("complaint")[0]).toMatchObject({ severity: "leve", impact: "incomodo", messageId: expect.any(String) });
  });

  it("conferência que falha não perde a reclamação", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => complaint();
    check = () => "não sei";
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaint")[0]).toMatchObject({ severity: "pesada", impact: "risco_prejuizo" });
    expect(db.rows("complaintRun")[0]).toMatchObject({ status: "completed" });
  });

  it("queixa repetida soma na que já existe, mesmo resolvida", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => complaint({ situacao: "resolvida" });
    const worker = new ComplaintWorker(deps());
    await worker.tick(MADRUGADA);
    const dia2 = new Date("2026-12-22T15:00:00Z");
    message("c1", "m2", "a guia veio vencida, lembra?", { timestamp: dia2, createdAt: dia2 });
    reply = () => complaint();
    check = () => verdict({ repete: "R1" });
    await worker.tick(new Date(MADRUGADA.getTime() + 86_400_000));
    expect(db.rows("complaint")).toHaveLength(1);
    expect(db.rows("complaint")[0]).toMatchObject({ repeatCount: 1, situation: "aberta" });
  });

  it("lê com o modelo padrão, confere com o escolhido, e raciocina só na primeira tentativa", async () => {
    settings({ model: "gpt-6-sol" });
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    let calls = 0;
    reply = () => ((calls += 1) === 1 ? "cortado" : complaint());
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(chats.map((request) => [request.model, request.reasoning])).toEqual([
      ["gpt-6-luna", "low"],
      ["gpt-6-luna", undefined],
      ["gpt-6-sol", "low"],
    ]);
  });

  it("mensagem da equipe que chega como recebida não é fala de cliente", async () => {
    db.seed("user", { id: "u9", organizationId: ORG, name: "Azevedo Assessoria", status: "active" });
    db.seed("user", { id: "u8", organizationId: ORG, name: "Gerlaine Pontes", status: "inactive" });
    settings({ excludedConversationIds: ["interna"] });
    conversation("interna", CS, "777@lid", { title: "Renata Gaio" });
    conversation("c1", CS);
    const de = (id: string, content: string, over: Record<string, unknown>) =>
      message("c1", id, content, { senderExternalId: `${id}@lid`, ...over });
    de("m1", "Segue a guia", { senderName: "Azevedo Assessoria Empresarial" });
    de("m2", "*Gerlaine Pontes:*\nJá verifico", { senderName: null });
    de("m3", "Falo com o DP", { senderExternalId: "777@lid", senderName: "Rê" });
    de("m4", "*Priscila*: ainda não recebi", { senderName: "ANF" });
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    const lines = userText(chats[0]).split("\n").filter((line) => /^M\d/.test(line));
    expect(lines.map((line) => line.split(" | ")[2]?.split(":")[0])).toEqual(["Equipe", "Equipe", "Equipe", "Cliente 1"]);
  });

  it("não aceita reclamação apontada para fala da equipe nem para mensagem inventada", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "Bom dia", { direction: "outbound", sentByUserId: "u1" });
    message("c1", "m2", "Tudo bem?", { timestamp: new Date("2026-12-21T18:05:00Z") });
    reply = () => complaint();
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(db.rows("complaint")).toHaveLength(0);
  });

  it("fica de fora: departamento interno, grupo de destino e conversa excluída", async () => {
    db.seed("department", { id: "interno", organizationId: ORG, name: "Equipe", isInternal: true });
    settings({ csConversationId: "destino", excludedConversationIds: ["fora"] });
    conversation("destino", IA_LINCOLN, "quality@g.us");
    conversation("destino-copia", CS, "quality@g.us");
    conversation("fora", CS, "fora@g.us");
    conversation("equipe", CS, "equipe@g.us", { departmentId: "interno" });
    for (const id of ["destino-copia", "fora", "equipe"]) message(id, `m-${id}`, "a guia veio vencida");
    await new ComplaintWorker(deps()).tick(MADRUGADA);
    expect(chats).toHaveLength(0);
  });

  it("resposta da equipe na noite seguinte fecha a reclamação em aberto", async () => {
    settings();
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => complaint();
    const worker = new ComplaintWorker(deps());
    await worker.tick(MADRUGADA);

    const dia2 = new Date("2026-12-22T15:00:00Z");
    message("c1", "m2", "Guia nova enviada, juros por nossa conta", {
      direction: "outbound",
      sentByUserId: "u1",
      timestamp: dia2,
      createdAt: dia2,
    });
    reply = () =>
      JSON.stringify({
        reclamacoes: [],
        atualizacoes: [{ registro: "R1", situacao: "resolvida", insistiu: false, como_foi_tratada: "Guia reemitida" }],
      });
    await worker.tick(new Date(MADRUGADA.getTime() + 86_400_000));
    expect(db.rows("complaint")).toHaveLength(1);
    expect(db.rows("complaint")[0]).toMatchObject({ situation: "resolvida", outcome: "Guia reemitida" });
  });

  it("leitura interrompida por reinício é retomada no mesmo dia", async () => {
    settings({ lastNightlyDate: "2026-12-22" });
    db.seed("complaintRun", {
      organizationId: ORG,
      kind: "nightly",
      status: "running",
      periodFrom: new Date("2026-12-21T07:00:00Z"),
      periodTo: MADRUGADA,
      startedAt: MADRUGADA,
    });
    const worker = new ComplaintWorker(deps());
    await worker.recoverInterrupted();
    await worker.tick(new Date(MADRUGADA.getTime() + 600_000));
    expect(db.rows("complaintRun").map((run) => run.status)).toEqual(["failed", "completed"]);
  });
});

describe("teste sobre período passado", () => {
  it("grava à parte, não mexe nas marcas e substitui o teste anterior", async () => {
    settings({ enabled: false });
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida");
    reply = () => complaint();
    const reviewer = new ComplaintReviewer(deps());
    for (let i = 0; i < 2; i += 1) {
      const id = await reviewer.start({
        organizationId: ORG,
        kind: "test",
        from: new Date("2026-12-20T03:00:00Z"),
        to: new Date("2026-12-22T03:00:00Z"),
      });
      await reviewer.execute(id);
    }
    expect(db.rows("complaint")).toHaveLength(1);
    expect(db.rows("complaint")[0]?.isTest).toBe(true);
    expect(db.rows("complaintReadMark")).toHaveLength(0);
  });
});

describe("relatório diário", { timeout: 20_000 }, () => {
  const enviar = {
    sendEnabled: true,
    sendEnabledAt: new Date("2026-12-10T12:00:00Z"),
    csConversationId: "quality",
    financeiroConversationId: "relatorio",
  };

  function registrada(area: string, over: Record<string, unknown> = {}) {
    return db.seed("complaint", {
      organizationId: ORG,
      isTest: false,
      chatKey: GRUPO,
      dedupeKey: `${area}-${Math.random()}`,
      conversationId: null,
      area,
      areaUncertain: false,
      severity: "pesada",
      impact: "prejuizo_ocorrido",
      situation: "aberta",
      companyKey: GRUPO,
      companyName: "Padaria Aurora ⇆ Contabilidade",
      complainantName: "Marcos",
      reason: "Guia vencida",
      excerpt: "a guia veio vencida",
      handledByName: null,
      outcome: null,
      repeatCount: 0,
      repeatedAt: null,
      fromAudio: false,
      occurredAt: new Date("2026-12-22T15:00:00Z"),
      reviewStatus: "pending",
      reviewNote: null,
      reviewedAt: null,
      reviewedByUserId: null,
      createdAt: LEITURA,
      ...over,
    });
  }

  /** O dia inteiro de um relatório: a volta da leitura e a do envio. */
  async function dia(worker: ComplaintWorker, days = 0) {
    await worker.tick(mais(LEITURA, days));
    await worker.tick(mais(RELATORIO, days));
  }

  beforeEach(() => {
    conversation("quality", IA_LINCOLN, "quality@g.us");
    conversation("relatorio", IA_LINCOLN, "relatorio@g.us");
  });

  it("nada sai com o envio desligado", async () => {
    settings({ ...enviar, sendEnabled: false });
    registrada("cs");
    await dia(new ComplaintWorker(deps()));
    expect(sent).toHaveLength(0);
  });

  it("lê antes do relatório, mesmo num dia já lido de madrugada, e o reclamado à tarde entra", async () => {
    settings({ ...enviar, lastNightlyDate: "2026-12-22" });
    conversation("c1", CS);
    message("c1", "m1", "a guia veio vencida", {
      timestamp: new Date("2026-12-22T20:00:00Z"),
      createdAt: new Date("2026-12-22T20:00:00Z"),
    });
    reply = () => complaint();
    const worker = new ComplaintWorker(deps());
    await worker.tick(new Date("2026-12-22T21:49:00Z"));
    expect(db.rows("complaintRun")).toHaveLength(0);
    await worker.tick(LEITURA);
    expect(sent).toHaveLength(0);
    await worker.tick(RELATORIO);
    const cs = sent.find((item) => item.to === "quality@g.us");
    expect(cs?.text).toContain("*Reclamações da CS:* terça, 22/12\n\n*Total:* 1 cliente, sendo 1 caso pesado e 0 leves");
    expect(cs?.text).not.toContain("*Atenção:*");
    expect(db.rows("complaintRun")).toHaveLength(1);
  });

  it("cada área vai para o grupo dela, pelo número do grupo, uma vez só; descartada fica fora", async () => {
    settings(enviar);
    registrada("cs");
    registrada("cs", { reviewStatus: "discarded", companyKey: "outra", companyName: "Outra" });
    const worker = new ComplaintWorker(deps());
    await dia(worker);
    await worker.tick(new Date(RELATORIO.getTime() + 60_000));
    expect(sent.map((item) => [item.instanceId, item.to])).toEqual([
      [IA_LINCOLN, "quality@g.us"],
      [IA_LINCOLN, "relatorio@g.us"],
    ]);
    expect(sent[0]?.text).not.toContain("Outra");
    // Dia sem reclamação também é notícia: silêncio pareceria defeito.
    expect(sent[1]?.text).toContain("nenhuma reclamação encontrada");
  });

  it("não sai no fim de semana, e a segunda traz tudo desde a sexta", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    const worker = new ComplaintWorker(deps());
    await dia(worker, 3);
    expect(sent).toHaveLength(1);
    // O banco de mentira grava a hora real; o envio de sexta precisa ser sexta.
    Object.assign(db.rows("complaintDelivery")[0] as object, { createdAt: mais(RELATORIO, 3) });
    registrada("cs", { createdAt: mais(LEITURA, 4), occurredAt: mais(LEITURA, 3.5) });
    await dia(worker, 4);
    await dia(worker, 5);
    expect(sent).toHaveLength(1);
    await dia(worker, 6);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain("*Período:* desde o relatório de sexta, 25/12");
    expect(sent[1]?.text).toContain("Padaria Aurora: Guia vencida.");
  });

  it("reclamação de ontem só volta se o cliente cobrou de novo", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    db.seed("complaintDelivery", {
      organizationId: ORG, area: "cs", kind: "daily", key: "2026-12-21", status: "sent", attempts: 1,
      createdAt: mais(RELATORIO, -1),
    });
    const ontem = { createdAt: mais(LEITURA, -1), occurredAt: mais(LEITURA, -1.2) };
    registrada("cs", { ...ontem, companyKey: "a", companyName: "Quieta" });
    registrada("cs", { ...ontem, companyKey: "b", companyName: "Insistente", repeatedAt: LEITURA });
    await dia(new ComplaintWorker(deps()));
    expect(sent[0]?.text).toContain("Insistente: Guia vencida. O cliente voltou a cobrar.");
    expect(sent[0]?.text).not.toContain("Quieta");
    expect(sent[0]?.text).not.toContain("*Período:*");
  });

  it("falha do WhatsApp é tentada de novo; envio ligado depois da hora espera o próximo dia", async () => {
    const row = settings({ ...enviar, financeiroConversationId: null });
    sendFails = true;
    const worker = new ComplaintWorker(deps());
    await dia(worker);
    expect(sent).toHaveLength(0);
    sendFails = false;
    await worker.tick(new Date(RELATORIO.getTime() + 60_000));
    expect(sent).toHaveLength(1);
    Object.assign(row, { sendEnabledAt: new Date(mais(RELATORIO, 1).getTime() + 1_000) });
    await dia(worker, 1);
    await worker.tick(new Date(mais(RELATORIO, 1).getTime() + 60_000));
    expect(sent).toHaveLength(1);
  });

  it("IA fora do ar: tenta a leitura três vezes e o relatório avisa que ficou incompleto", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    conversation("c1", CS);
    const at = new Date("2026-12-22T15:00:00Z");
    message("c1", "m1", "a guia veio vencida", { timestamp: at, createdAt: at });
    reply = () => {
      throw new AiProviderError("invalid_api_key", "chave recusada");
    };
    const worker = new ComplaintWorker(deps());
    for (let minute = 0; minute <= 10; minute += 1) await worker.tick(new Date(LEITURA.getTime() + minute * 60_000));
    expect(db.rows("complaintRun")).toHaveLength(3);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("*Atenção:*");
  });

  it("vários registros do mesmo cliente viram um texto; sem a IA, nenhum some", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    registrada("cs", { reason: "Rescisão com dias a mais" });
    registrada("cs", { reason: "Faltou o recálculo", severity: "leve", impact: "incomodo", outcome: "Enviado às 15h48" });
    digest = () => JSON.stringify({ clientes: [{ cliente: "E1", texto: "Rescisão com dias a mais — sem retorno. O recálculo que faltava foi enviado às 15h48." }] });
    await dia(new ComplaintWorker(deps()));
    expect(sent[0]?.text).toContain("*Total:* 1 cliente, sendo 1 caso pesado e 0 leves");
    expect(sent[0]?.text).toContain("1. Padaria Aurora: Rescisão com dias a mais, sem retorno. O recálculo que faltava foi enviado às 15h48.");

    db.rows("complaintDelivery").length = 0;
    digest = () => "Claro! Aqui está.";
    await new ComplaintWorker(deps()).tick(new Date(RELATORIO.getTime() + 60_000));
    expect(sent[1]?.text).toContain("Rescisão com dias a mais. Faltou o recálculo. Enviado às 15h48.");
  });

  it("sai com o nome da EMPRESA quando a queixa veio da conversa particular da pessoa", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    const linked = { externalSource: "azevedo-os", externalReference: "wi" };
    conversation("antigo", CS, "1@g.us", { ...linked, title: "WI ⇆ INATIVA", lastMessageAt: new Date("2026-01-01T12:00:00Z") });
    conversation("atual", CS, "2@g.us", { ...linked, title: "x", customTitle: "WI Master ⇆ Contabilidade azevedo", lastMessageAt: new Date("2026-12-22T12:00:00Z") });
    conversation("interno", CS, "3@g.us", { ...linked, title: "Demandas CS", lastMessageAt: new Date("2026-12-22T13:00:00Z") });
    db.seed("conversation", { id: "alheia", organizationId: "org-2", type: "group", ...linked, title: "Outra ⇆ Contabilidade", customTitle: null, lastMessageAt: LEITURA });
    registrada("cs", { companyKey: "os:wi", companyName: "Elenice Carius" });
    // Vínculo sem grupo de cliente e pessoa sem vínculo: fica o nome da conversa.
    registrada("cs", { companyKey: "os:sem-grupo", companyName: "Brunna - Land" });
    registrada("cs", { companyKey: "9@lid", companyName: "Dra Shayenne" });
    await dia(new ComplaintWorker(deps()));
    expect(sent[0]?.text).toContain("WI Master: Guia vencida.");
    expect(sent[0]?.text).toContain("Brunna - Land: Guia vencida.");
    expect(sent[0]?.text).toContain("Dra Shayenne: Guia vencida.");
    expect(sent[0]?.text).not.toMatch(/Elenice|Outra|Demandas|azevedo/);
  });

  it("destaca o cliente Premium, na frente, e diz de quem não conferiu o plano", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    registrada("cs", { companyKey: "os:deck", companyName: "Deck ⇆ Contabilidade" });
    registrada("cs", { companyKey: "os:ejc", companyName: "EJC ⇆ Contabilidade" });
    registrada("cs", { companyKey: "9@lid", companyName: "Adm Server" });
    plans = () => new Map([["deck", { code: "plus", label: "Plus" }], ["ejc", { code: "premium", label: "Premium" }]]);
    await dia(new ComplaintWorker(deps()));
    expect(sent[0]?.text).toContain("*Premium:* 1 (EJC). Plano não conferido: Adm Server\n\n*Pesadas, em aberto:*\n\n1. *[PREMIUM]* EJC: ");
    expect(sent[0]?.text).toContain("2. Deck: ");
  });

  it("o portal fora do ar não segura o relatório", async () => {
    settings({ ...enviar, financeiroConversationId: null });
    registrada("cs", { companyKey: "os:ejc" });
    plans = () => {
      throw new Error("fora do ar");
    };
    await dia(new ComplaintWorker(deps()));
    expect(sent[0]?.text).toContain("*Premium:* não consegui conferir os planos");
    expect(sent[0]?.text).toContain("1. Padaria Aurora: ");
  });

  it("não manda o Financeiro para um grupo que a gerente da CS lê no AZVCHAT", async () => {
    const row = settings(enviar);
    db.seed("user", { id: "gerente", organizationId: ORG, name: "Gerente", role: "manager", status: "active" });
    db.seed("userWhatsAppInstance", { userId: "gerente", whatsappInstanceId: IA_LINCOLN });
    db.seed("complaintViewer", { settingsId: row.id, userId: "gerente", areas: ["cs"], reviewAreas: ["cs"] });
    registrada("financeiro");
    await dia(new ComplaintWorker(deps()));
    expect(sent.map((item) => item.to)).toEqual(["quality@g.us"]);
  });
});

describe("mensagens", () => {
  const item = (over: Partial<ComplaintDto> & { companyKey?: string } = {}) => ({
    id: "1",
    area: "cs" as const,
    areaUncertain: false,
    severity: "pesada" as const,
    impact: "prejuizo_ocorrido" as const,
    situation: "aberta" as const,
    reviewStatus: "pending" as const,
    reviewNote: null,
    reviewedByName: null,
    reviewedAt: null,
    companyKey: "a",
    companyName: "Padaria Aurora ⇆ Contabilidade",
    complainantName: "Marcos",
    reason: "Multa de R$ 1.250,00 por guia vencida, ligar no (21) 98888-7777",
    excerpt: "cadê?",
    handledByName: null,
    outcome: null,
    repeatCount: 0,
    fromAudio: false,
    occurredAt: "2026-12-18T18:00:00Z",
    conversationId: "c1",
    instanceName: null,
    ...over,
  });

  it("descreve TODOS os clientes, por gravidade e situação, com linha em branco e sem dado sensível", () => {
    const text = buildDailyReport({
      area: "cs",
      day: { year: 2026, month: 12, day: 28 },
      since: null,
      groups: groupByClient([
        item(),
        // Uma pesada resolvida e uma leve em aberto: o cliente é pesado e em aberto.
        item({ id: "2", companyKey: "b", companyName: "Deck", situation: "resolvida" }),
        item({ id: "3", companyKey: "b", companyName: "Deck", severity: "leve", impact: "incomodo" }),
        item({ id: "4", companyKey: "c", companyName: "EJC", severity: "leve", impact: "incomodo", situation: "resolvida", reason: "Relatório não chegou", outcome: "Enviado às 11h34" }),
      ]),
      descriptions: new Map(),
      incomplete: false,
    });
    expect(text.split("\n\n").slice(0, 5)).toEqual([
      "*Reclamações da CS:* segunda, 28/12",
      "*Total:* 3 clientes, sendo 2 casos pesados e 1 leve",
      "*Em aberto:* 2",
      "*Premium:* não consegui conferir os planos",
      "*Pesadas, em aberto:*",
    ]);
    expect(text).toContain("2. Deck:");
    expect(text).toContain("*Leves, resolvidas:*\n\n1. EJC: Relatório não chegou. Enviado às 11h34.");
    expect(text).not.toContain("*Leves, em aberto:*");
    expect(text).not.toMatch(/1\.250|98888|⇆/);
  });

  it("erro do escritório é sempre pesada, mesmo corrigido e sem prejuízo", () => {
    expect(classifyComplaint(["erro_do_escritorio"])).toEqual({ severity: "pesada", impact: "erro_escritorio" });
    expect(classifyComplaint(["erro_do_escritorio", "valor_errado"]).impact).toBe("risco_prejuizo");
    expect(classifyComplaint([]).severity).toBe("leve");
  });

  it("resposta fora do formato é recusada e trecho inventado não vira citação", () => {
    expect(parseComplaintResponse("Claro! Tudo certo.")).toBeNull();
    expect(verifiedExcerpt("vocês são péssimos", "a guia veio vencida")).toBe("a guia veio vencida");
  });
});
