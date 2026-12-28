import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import {
  AI_ATTACHMENT_CONTEXT_LABELS,
  DEFAULT_ATTENDANCE_SETTINGS,
  defaultAiAgentConfig,
  estimateTranscriptionCostMicros,
  readAiAttachmentInsight,
  RealtimeEvents,
  type AzevedoOsCompany,
} from "@azvchat/shared";
import { createSecretCipher } from "../src/lib/ai-secrets.js";
import { resolveTranscriptionModel } from "../src/services/ai/attachments.js";
import { AiRuntime, isSilentEndReason } from "../src/services/ai/runtime.js";
import { interruptAiSessionForHuman } from "../src/services/ai/session.js";
import { sameDayReturnDue } from "../src/services/ai/same-day-return.js";
import { normalizeCompany, type AzevedoOsClient } from "../src/services/azevedo-os-client.js";
import type { AuditService } from "../src/modules/audit/service.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * O motor de ponta a ponta, sem banco e sem OpenAI de verdade: Prisma em
 * memória e `fetch` simulado devolvendo o JSON que a OpenAI devolveria.
 *
 * O que estes casos fixam:
 *   1. mensagem recebida numa conversa que casa com a automação abre a
 *      sessão, manda a apresentação, chama o provedor e responde pelo MESMO
 *      `provider.sendText` — com a origem marcada na mensagem gravada;
 *   2. duas mensagens rápidas viram UM turno (debounce), e a segunda entra
 *      no contexto enviado ao modelo;
 *   3. `transfer_to_human` pedido pelo modelo vira nota interna com resumo,
 *      conversa roteada e sessão encerrada — e o modelo não é chamado de novo;
 *   4. humano assumindo NO MEIO do turno faz a resposta gerada ser
 *      descartada: nada sai pelo WhatsApp;
 *   5. ferramenta não liberada pedida pelo modelo é recusada e registrada;
 *   6. provedor fora do ar → fallback: mensagem de contingência e humano;
 *   7. orçamento estourado com bloqueio: a IA nem começa;
 *   8. consumo registrado com tokens e custo estimado;
 *   9. ÁUDIO do cliente transcrito antes do turno: o modelo recebe o texto, a
 *      transcrição fica gravada na mensagem, e sem arquivo (ou com a
 *      capacidade desligada) o provedor de transcrição nem é chamado.
 */

const ORG = "org-1";
const INSTANCE = "inst-1";
const CIPHER = createSecretCipher({ aiSecretsKey: "c".repeat(64), jwtSecret: "x".repeat(32) });

interface Scenario {
  db: MemoryPrisma;
  runtime: AiRuntime;
  sent: Array<{ chatId: string; text: string }>;
  emitted: Array<{ room: string[]; event: string; payload: unknown }>;
  agentId: string;
  conversationId: string;
  /** Storage simulado: chave → bytes, para o áudio que a IA vai transcrever. */
  files: Map<string, Buffer>;
}

function openAiResponse(content: string | null, toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = []) {
  return {
    choices: [
      {
        message: {
          content,
          tool_calls: toolCalls.map((call, index) => ({
            id: `call-${index}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 30 },
  };
}

/** `fetch` simulado: cada chamada a /chat/completions consome a próxima resposta da fila. */
function mockFetch(queue: Array<() => unknown>, calls: Array<{ url: string; body: Record<string, unknown> }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    // A transcrição de áudio vai como multipart: o corpo não é JSON, e tentar
    // decodificá-lo derrubaria o dublê em vez de exercitar o motor.
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }), { status: 200 });
    }
    const next = queue.shift();
    if (!next) throw new Error("fetch simulado sem resposta na fila");
    const result = next();
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  });
}

function scenario(
  options: {
    config?: (config: ReturnType<typeof defaultAiAgentConfig>) => void;
    budgetCents?: number;
    spentMicros?: number;
    azevedoOs?: AzevedoOsClient;
    /** Métodos a mais no WhatsApp simulado (digitando, reação). */
    providerExtras?: Record<string, unknown>;
  } = {},
): Scenario {
  const db = new MemoryPrisma();
  db.seed("organization", { id: ORG, name: "Azevedo" });
  db.seed("user", { id: "user-1", organizationId: ORG, name: "Ana", role: "agent", status: "active" });
  db.seed("whatsAppInstance", { id: INSTANCE, organizationId: ORG, name: "Principal", status: "connected", departmentId: null, defaultAssigneeId: null });
  db.seed("aiProviderConfig", {
    organizationId: ORG,
    provider: "openai",
    apiKeyEncrypted: CIPHER.encrypt("sk-test-1234567890"),
    apiKeyHint: "sk-••••7890",
    defaultModel: "gpt-6-luna",
    status: "connected",
  });
  if (options.budgetCents != null) {
    db.seed("aiSettings", {
      organizationId: ORG,
      monthlyBudgetCents: options.budgetCents,
      alertThresholds: [50, 80, 90, 100],
      budgetPolicy: "block_new",
      timeoutMs: 30_000,
      contextMessageLimit: 20,
      pricingOverrides: null,
      alertedMonth: null,
      alertedThresholds: [],
    });
  }
  if (options.spentMicros) {
    db.seed("aiUsageLog", { organizationId: ORG, provider: "openai", model: "gpt-6-luna", kind: "chat", outcome: "ok", costMicros: options.spentMicros });
  }
  const config = defaultAiAgentConfig();
  config.objective = "Qualificar leads.";
  config.dataCollection.fields = [{ key: "cidade", label: "Cidade", required: false, hint: "" }];
  options.config?.(config);
  const agent = db.seed("aiAgent", {
    organizationId: ORG,
    name: "IA Comercial",
    description: "",
    status: "active",
    isGeneral: true,
    model: null,
    config,
    currentVersion: 1,
    handoffDepartmentId: null,
    handoffAssigneeId: null,
  });
  db.seed("aiAgentVersion", { agentId: agent.id, version: 1, model: null, config });
  db.seed("aiAutomation", {
    organizationId: ORG,
    name: "Comercial no principal",
    active: true,
    agentId: agent.id,
    whatsappInstanceId: INSTANCE,
    departmentId: null,
    onlyWithoutDepartment: false,
    onlyUnassigned: true,
    onlyNewConversations: false,
    resolvedTagId: null,
    priority: 100,
  });
  db.seed("tag", { id: "tag-lead", organizationId: ORG, name: "Lead", color: "#000", isGeneral: true });
  const conversation = db.seed("conversation", {
    organizationId: ORG,
    whatsappInstanceId: INSTANCE,
    externalChatId: "5511999998888@s.whatsapp.net",
    type: "individual",
    title: "5511999998888",
    customTitle: null,
    status: "open",
    assignedUserId: null,
    assignedToAll: false,
    departmentId: null,
    archivedAt: null,
    archivedByUserId: null,
    lastMessageAt: null,
    lastMessagePreview: null,
    externalReference: null,
    externalSource: null,
    profilePicture: null,
  });

  const sent: Scenario["sent"] = [];
  const emitted: Scenario["emitted"] = [];
  const provider = {
    sendText: async (_instanceId: string, chatId: string, text: string) => {
      sent.push({ chatId, text });
      return { externalMessageId: `wamid-${sent.length}`, timestamp: new Date() };
    },
    ...options.providerExtras,
  } as unknown as WhatsAppProvider;
  const io = {
    to: (room: string[]) => ({ emit: (event: string, payload: unknown) => emitted.push({ room, event, payload }) }),
  };
  const audit = { record: () => undefined } as unknown as AuditService;
  const files = new Map<string, Buffer>();
  const media = {
    save: async () => "nao-usado",
    remove: async () => 0,
    read: async (key: string) => {
      const data = files.get(key);
      if (!data) throw new Error("arquivo inexistente");
      return data;
    },
  };
  const runtime = new AiRuntime({
    prisma: db.client(),
    io: io as never,
    logger: pino({ level: "silent" }),
    provider,
    audit,
    azevedoOs: options.azevedoOs ?? ({ enabled: false } as AzevedoOsClient),
    cipher: CIPHER,
    media,
  });
  return {
    db,
    runtime,
    sent,
    emitted,
    agentId: agent.id as string,
    conversationId: conversation.id as string,
    files,
  };
}

function inbound(db: MemoryPrisma, conversationId: string, content: string, at = new Date()) {
  return db.seed("message", {
    organizationId: ORG,
    conversationId,
    externalMessageId: `in-${Math.random()}`,
    direction: "inbound",
    type: "text",
    content,
    timestamp: at,
    status: "delivered",
    deletedAt: null,
    metadata: null,
    senderName: null,
    senderPhone: null,
    senderExternalId: null,
  });
}

/** Áudio recebido, com arquivo no storage simulado e duração conhecida. */
function inboundAudio(
  scenarioData: Scenario,
  options: { mediaUrl?: string | null; durationSeconds?: number } = {},
) {
  const mediaUrl = options.mediaUrl === undefined ? "inst-1/audio.ogg" : options.mediaUrl;
  if (mediaUrl) scenarioData.files.set(mediaUrl, Buffer.from("ogg-falso"));
  return scenarioData.db.seed("message", {
    organizationId: ORG,
    conversationId: scenarioData.conversationId,
    externalMessageId: `in-audio-${Math.random()}`,
    direction: "inbound",
    type: "audio",
    content: null,
    mediaUrl,
    mimeType: "audio/ogg; codecs=opus",
    timestamp: new Date(),
    status: "delivered",
    deletedAt: null,
    metadata: { durationSeconds: options.durationSeconds ?? 12 },
    senderName: null,
    senderPhone: null,
    senderExternalId: null,
  });
}

/** Dispara o debounce e espera a fila da conversa esvaziar. */
async function settle(runtime: AiRuntime, scenarioData: Scenario, messageId: string) {
  runtime.onInboundMessage({ organizationId: ORG, conversationId: scenarioData.conversationId, messageId });
  await vi.advanceTimersByTimeAsync(2_600);
  await vi.runAllTimersAsync();
}

describe("AiRuntime — turno de ponta a ponta", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("abre a sessão pela automação, apresenta, responde e marca a origem da mensagem", async () => {
    const s = scenario();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Claro! Me conta qual serviço você procura.")], calls));

    const message = inbound(s.db, s.conversationId, "Oi, quero abrir uma empresa");
    await settle(s.runtime, s, message.id as string);

    // Apresentação (determinística) + resposta do modelo, na ordem.
    expect(s.sent.map((entry) => entry.text)).toEqual([
      "Olá! Sou a assistente virtual do escritório.",
      "Claro! Me conta qual serviço você procura.",
    ]);
    const outbound = s.db.rows("message").filter((row) => row.direction === "outbound");
    expect(outbound).toHaveLength(2);
    expect((outbound[1]?.metadata as { origem: string; aiAgentName: string }).origem).toBe("ai");
    expect((outbound[1]?.metadata as { aiAgentName: string }).aiAgentName).toBe("IA Comercial");
    expect(outbound[1]?.senderName).toBe("IA Comercial");

    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("active");
    expect(session?.aiMessageCount).toBe(2);
    expect(session?.customerMessageCount).toBe(1);
    expect(session?.lastProcessedMessageId).toBe(message.id);
    expect(session?.inputTokens).toBe(120);

    // O modelo recebeu o prompt de sistema montado dos campos + a mensagem do cliente.
    const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"));
    const messages = chatCall?.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content).toContain("Qualificar leads.");
    expect(messages.at(-1)).toMatchObject({ role: "user", content: "Oi, quero abrir uma empresa" });
    // A chave nunca aparece no corpo — só no header.
    expect(JSON.stringify(chatCall?.body)).not.toContain("sk-test");
    // Ferramentas oferecidas seguem a capacidade: transferir sim, remover etiqueta não.
    const tools = (chatCall?.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    expect(tools).toContain("transfer_to_human");
    expect(tools).not.toContain("remove_tag");

    // Consumo registrado com custo estimado (gpt-6-luna: 120 in + 30 out).
    const usage = s.db.rows("aiUsageLog").find((row) => row.kind === "chat");
    expect(usage?.inputTokens).toBe(120);
    expect(usage?.outcome).toBe("ok");
    expect(usage?.costMicros).toBe(Math.round((120 / 1e6) * 0.1 * 1e6 + (30 / 1e6) * 0.5 * 1e6));

    // Tempo real: sessão publicada para a audiência e mensagem nova.
    expect(s.emitted.some((entry) => entry.event === RealtimeEvents.AiSession)).toBe(true);
    expect(s.emitted.some((entry) => entry.event === RealtimeEvents.MessageNew)).toBe(true);
  });

  it("duas mensagens rápidas viram um turno só, com as duas no contexto", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Entendi as duas coisas.")], calls));

    const first = inbound(s.db, s.conversationId, "Oi", new Date(Date.now() - 1000));
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: first.id as string });
    await vi.advanceTimersByTimeAsync(500);
    const second = inbound(s.db, s.conversationId, "Quero abrir empresa");
    await settle(s.runtime, s, second.id as string);

    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    const messages = calls[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages.filter((entry) => entry.role === "user").map((entry) => entry.content)).toEqual(["Oi", "Quero abrir empresa"]);
    expect(s.db.rows("aiSession")[0]?.customerMessageCount).toBe(2);
  });

  it("áudio do cliente é transcrito e chega ao modelo como texto", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () => ({ text: " Preciso abrir uma empresa ", usage: { input_tokens: 40, output_tokens: 8 } }),
          () => openAiResponse("Claro! Abertura de empresa é com a gente."),
        ],
        calls,
      ),
    );

    const message = inboundAudio(s, { durationSeconds: 12 });
    await settle(s.runtime, s, message.id as string);

    // O provedor foi chamado para transcrever, e o modelo recebeu o TEXTO.
    expect(calls.some((call) => call.url.endsWith("/audio/transcriptions"))).toBe(true);
    const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"));
    const messages = chatCall?.body.messages as Array<{ role: string; content: string }>;
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: `${AI_ATTACHMENT_CONTEXT_LABELS.audio.ok} Preciso abrir uma empresa`,
    });
    // O prompt avisa o modelo de que aquilo é fala transcrita, que erra.
    expect(messages[0]?.content).toContain(AI_ATTACHMENT_CONTEXT_LABELS.audio.ok);
    expect(s.sent.map((entry) => entry.text)).toEqual(["Claro! Abertura de empresa é com a gente."]);

    // Transcrição GRAVADA na mensagem: o próximo turno não paga de novo, e a
    // equipe vê na bolha o que a IA ouviu (evento de mensagem atualizada).
    const stored = s.db.rows("message").find((row) => row.id === message.id);
    expect(readAiAttachmentInsight(stored?.metadata)).toMatchObject({
      status: "ok",
      text: "Preciso abrir uma empresa",
      attempts: 1,
    });
    expect(s.emitted.some((entry) => entry.event === RealtimeEvents.MessageUpdated)).toBe(true);

    // Consumo em linha PRÓPRIA, com custo por minuto (12s do modelo em vigor).
    const transcription = s.db.rows("aiUsageLog").find((row) => row.kind === "transcription");
    const audioModel = resolveTranscriptionModel(null);
    expect(transcription?.model).toBe(audioModel);
    expect(transcription?.outcome).toBe("ok");
    expect(transcription?.costMicros).toBe(estimateTranscriptionCostMicros(audioModel, 12));
    // O do chat continua separado — somados, mentiriam sobre o custo do turno.
    expect(s.db.rows("aiUsageLog").filter((row) => row.kind === "chat")).toHaveLength(1);
  });

  it("áudio sem arquivo não chama o provedor e o modelo é avisado de que não ouviu", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Pode me escrever o que precisa?")], calls));

    const message = inboundAudio(s, { mediaUrl: null });
    await settle(s.runtime, s, message.id as string);

    expect(calls.some((call) => call.url.endsWith("/audio/transcriptions"))).toBe(false);
    const messages = calls[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages.at(-1)).toMatchObject({ role: "user", content: AI_ATTACHMENT_CONTEXT_LABELS.audio.unavailable });
    // Marcado como tentado: sem isto, cada turno tentaria de novo o que não tem arquivo.
    const stored = s.db.rows("message").find((row) => row.id === message.id);
    expect(readAiAttachmentInsight(stored?.metadata)?.status).toBe("no_file");
  });

  it("capacidade de ouvir áudio desligada: não transcreve e não marca a mensagem", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.canDo.capabilities.listen_audio = false;
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Pode escrever, por favor?")], calls));

    const message = inboundAudio(s);
    await settle(s.runtime, s, message.id as string);

    expect(calls.some((call) => call.url.endsWith("/audio/transcriptions"))).toBe(false);
    const messages = calls[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages.at(-1)).toMatchObject({ role: "user", content: "[áudio]" });
    // Nada gravado: religar a chave depois volta a transcrever os próximos.
    const stored = s.db.rows("message").find((row) => row.id === message.id);
    expect(readAiAttachmentInsight(stored?.metadata)).toBeNull();
    expect(messages[0]?.content).toContain("Áudio: você NÃO ouve");
  });

  it("transfer_to_human: nota com resumo, conversa entregue e sessão transferida", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () =>
            openAiResponse(null, [
              { name: "save_collected_data", arguments: { field: "cidade", value: "Niterói" } },
              { name: "add_tag", arguments: { name: "Lead" } },
              {
                name: "transfer_to_human",
                arguments: { reason: "Solicitou proposta comercial", subject: "Abertura de empresa", need: "Abrir empresa de serviços", summary: "Cliente de Niterói quer abrir este mês." },
              },
            ]),
        ],
        calls,
      ),
    );

    const message = inbound(s.db, s.conversationId, "Quero uma proposta");
    await settle(s.runtime, s, message.id as string);

    // Só uma chamada: depois da ferramenta terminal o modelo não é consultado de novo.
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    // O cliente recebe a mensagem de transferência configurada.
    expect(s.sent.at(-1)?.text).toContain("encaminhar você para um de nossos atendentes");
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("transferred");
    expect(session?.endReason).toBe("ai_transfer");
    expect((session?.state as { collected: Record<string, string> }).collected.cidade).toBe("Niterói");
    // Resumo para o atendente, como nota interna.
    const note = s.db.rows("internalNote")[0];
    expect(note?.content).toContain("RESUMO DO ATENDIMENTO POR IA");
    expect(note?.content).toContain("Cidade: Niterói");
    expect(note?.content).toContain("Motivo da transferência: Solicitou proposta comercial");
    // Etiqueta aplicada de verdade e conversa aberta na fila humana.
    expect(s.db.rows("conversationTag")).toHaveLength(1);
    expect(s.db.rows("conversation")[0]?.status).toBe("open");
    const usage = s.db.rows("aiUsageLog").find((row) => row.kind === "chat");
    expect(usage?.toolsExecuted).toEqual(["save_collected_data", "add_tag", "transfer_to_human"]);
    expect(usage?.handoffReason).toBe("Solicitou proposta comercial");
  });

  it("humano assumiu no meio do turno: a resposta gerada é descartada", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const deps = { prisma: s.db.client(), io: { to: () => ({ emit: () => undefined }) } as never, logger: pino({ level: "silent" }) };
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () => {
            // Enquanto o modelo "pensa", a Ana assume a conversa.
            void interruptAiSessionForHuman(deps, { organizationId: ORG, conversationId: s.conversationId, userId: "user-1", userName: "Ana" });
            return openAiResponse("Resposta que não pode sair.");
          },
        ],
        calls,
      ),
    );
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);

    expect(s.sent).toHaveLength(0);
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("human_takeover");
    expect(s.db.rows("conversationAssignmentHistory").some((row) => String(row.note).includes("assumido por Ana"))).toBe(true);
  });

  it("espera configurada (advanced.responseDelaySeconds) atrasa o envio, não o resto do turno", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.responseDelaySeconds = 5;
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Resposta com espera.")], calls));

    const message = inbound(s.db, s.conversationId, "Oi");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: message.id as string });
    // Passa o debounce (2,5s): o modelo já respondeu e o turno já gravou o
    // estado (lastProcessedMessageId, contadores) — só falta a espera de 5s
    // configurada antes do envio de verdade.
    await vi.advanceTimersByTimeAsync(2_600);
    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")[0]?.lastProcessedMessageId).toBe(message.id);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.text).toBe("Resposta com espera.");
  });

  it("humano assume DURANTE a espera configurada: a resposta gerada não sai", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.responseDelaySeconds = 5;
      },
    });
    const deps = { prisma: s.db.client(), io: { to: () => ({ emit: () => undefined }) } as never, logger: pino({ level: "silent" }) };
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Resposta que não pode sair.")], []));

    const message = inbound(s.db, s.conversationId, "Oi");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: message.id as string });
    // Debounce passado e modelo já respondeu — a IA está "esperando para
    // digitar" quando a Ana assume, diferente do outro teste (que assume
    // enquanto o modelo ainda pensa).
    await vi.advanceTimersByTimeAsync(2_600);
    await interruptAiSessionForHuman(deps, { organizationId: ORG, conversationId: s.conversationId, userId: "user-1", userName: "Ana" });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(s.sent).toHaveLength(0);
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("human_takeover");
  });

  it("scheduleMode 'business_hours': a IA só inicia atendimento dentro do expediente", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.scheduleMode = "business_hours";
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Resposta dentro do expediente.")], calls));

    vi.setSystemTime(new Date("2026-03-01T03:00:00-03:00")); // domingo de madrugada
    const outside = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, outside.id as string);
    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")).toHaveLength(0);

    vi.setSystemTime(new Date("2026-03-05T10:00:00-03:00")); // quinta às 10h
    const inside = inbound(s.db, s.conversationId, "Oi de novo");
    await settle(s.runtime, s, inside.id as string);
    expect(s.sent).toEqual([{ chatId: expect.any(String), text: "Resposta dentro do expediente." }]);
  });

  it("scheduleMode 'outside_business_hours': cobre o plantão, nunca o horário comercial", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.scheduleMode = "outside_business_hours";
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Resposta do plantão.")], calls));

    vi.setSystemTime(new Date("2026-03-05T10:00:00-03:00")); // quinta às 10h — expediente
    const inside = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, inside.id as string);
    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")).toHaveLength(0);

    vi.setSystemTime(new Date("2026-03-01T03:00:00-03:00")); // domingo de madrugada
    const outside = inbound(s.db, s.conversationId, "Oi de novo");
    await settle(s.runtime, s, outside.id as string);
    expect(s.sent).toEqual([{ chatId: expect.any(String), text: "Resposta do plantão." }]);
  });

  it("ferramenta não liberada é recusada e registrada, e o modelo é avisado", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.canDo.capabilities.remove_tags = false;
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () => openAiResponse(null, [{ name: "remove_tag", arguments: { name: "Lead" } }]),
          () => openAiResponse("Certo, sem remover a etiqueta."),
        ],
        calls,
      ),
    );
    const message = inbound(s.db, s.conversationId, "Tira a etiqueta");
    await settle(s.runtime, s, message.id as string);

    const second = calls.filter((call) => call.url.endsWith("/chat/completions"))[1];
    const toolMessage = (second?.body.messages as Array<{ role: string; content: string }>).find((entry) => entry.role === "tool");
    expect(toolMessage?.content).toContain("Ação recusada");
    const usage = s.db.rows("aiUsageLog").find((row) => row.kind === "chat");
    expect(usage?.toolsBlocked).toEqual(["remove_tag"]);
    expect(usage?.toolsExecuted).toEqual([]);
    expect(s.sent.at(-1)?.text).toBe("Certo, sem remover a etiqueta.");
  });

  it("provedor com erro permanente: mensagem de fallback e humano assume", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => new Response(JSON.stringify({ error: { code: "invalid_api_key" } }), { status: 401 })], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);

    expect(s.sent.at(-1)?.text).toContain("vou encaminhar você para um de nossos atendentes");
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("error");
    expect(session?.endReason).toBe("provider_error");
    const usage = s.db.rows("aiUsageLog").find((row) => row.kind === "chat");
    expect(usage?.outcome).toBe("error");
    expect(usage?.errorCode).toBe("invalid_api_key");
  });

  it("orçamento estourado com bloqueio: a IA nem começa, e o bloqueio fica no log", async () => {
    const s = scenario({ budgetCents: 100, spentMicros: 2_000_000 });
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);

    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.db.rows("aiUsageLog").some((row) => row.outcome === "blocked" && row.errorCode === "budget_exceeded")).toBe(true);
  });

  it("agente 'só conversa individual' não entra em grupo pela automação", async () => {
    const s = scenario({ config: (config) => (config.advanced.conversationType = "individual") });
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    (s.db.rows("conversation")[0] as Record<string, unknown>).type = "group";
    const message = inbound(s.db, s.conversationId, "Oi, pessoal");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("o tipo de conversa entra na ESCOLHA: o grupo segue livre para a próxima automação, cujo agente aceita grupo", async () => {
    const s = scenario({ config: (config) => (config.advanced.conversationType = "individual") });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const groupConfig = defaultAiAgentConfig();
    groupConfig.objective = "Atender grupos.";
    groupConfig.identity.sendGreeting = false;
    const grupoAgent = s.db.seed("aiAgent", {
      organizationId: ORG,
      name: "IA de grupo",
      description: "",
      status: "active",
      isGeneral: true,
      model: null,
      config: groupConfig,
      currentVersion: 1,
      handoffDepartmentId: null,
      handoffAssigneeId: null,
    });
    s.db.seed("aiAgentVersion", { agentId: grupoAgent.id, version: 1, model: null, config: groupConfig });
    s.db.seed("aiAutomation", {
      organizationId: ORG,
      name: "Grupos",
      active: true,
      agentId: grupoAgent.id,
      whatsappInstanceId: INSTANCE,
      departmentId: null,
      onlyWithoutDepartment: false,
      onlyUnassigned: true,
      onlyNewConversations: false,
      resolvedTagId: null,
      priority: 200,
    });
    (s.db.rows("conversation")[0] as Record<string, unknown>).type = "group";
    const message = inbound(s.db, s.conversationId, "Oi, pessoal");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")[0]?.agentId).toBe(grupoAgent.id);
  });

  it("conversa que já está com um atendente não entra na IA", async () => {
    const s = scenario();
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const conversation = s.db.rows("conversation")[0] as Record<string, unknown>;
    conversation.assignedUserId = "user-1";
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("AiRuntime — bloco 'Atendimento por IA' do construtor de fluxos (startSessionForFlow)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("cria a sessão marcada com automationExecutionId (nunca automationId) e manda a saudação", async () => {
    const s = scenario();
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).not.toBeNull();
    const session = s.db.rows("aiSession").find((row) => row.id === result?.id) as Record<string, unknown>;
    expect(session.automationExecutionId).toBe("exec-1");
    expect(session.automationId).toBeNull();
    expect(s.sent.map((entry) => entry.text)).toEqual(["Olá! Sou a assistente virtual do escritório."]);
  });

  it("já com uma sessão ativa, reaproveita em vez de tentar abrir uma segunda", async () => {
    const s = scenario();
    const first = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    const second = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-2",
    });
    expect(second?.id).toBe(first?.id);
    expect(s.db.rows("aiSession")).toHaveLength(1);
  });

  it("agente inativo devolve null sem gravar sessão nenhuma", async () => {
    const s = scenario();
    const agentRow = s.db.rows("aiAgent")[0] as Record<string, unknown>;
    agentRow.status = "inactive";
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
  });

  it("orçamento estourado com bloqueio devolve null, sem chamar routeConversationForHandoff", async () => {
    // Diferente do caminho da AiAutomation: quem decide para onde a conversa
    // vai quando a IA não começa é o PRÓPRIO FLUXO (saída "Transferido"),
    // então o departamento/responsável não deve mudar aqui.
    const s = scenario({ budgetCents: 100, spentMicros: 2_000_000 });
    const before = s.db.rows("conversation")[0] as Record<string, unknown>;
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
    const after = s.db.rows("conversation")[0] as Record<string, unknown>;
    expect(after.departmentId).toBe(before.departmentId);
    expect(after.assignedUserId).toBe(before.assignedUserId);
  });

  it("agente 'só conversa individual' não entra no grupo pelo fluxo também: devolve null", async () => {
    // Era o furo de quando o tipo morava na automação: o bloco de fluxo não
    // o enxergava, e a IA acabava respondendo no grupo mesmo assim.
    const s = scenario({ config: (config) => (config.advanced.conversationType = "individual") });
    (s.db.rows("conversation")[0] as Record<string, unknown>).type = "group";
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  it("scheduleMode fora da janela do agente: devolve null sem gravar sessão", async () => {
    // Mesma régua de tryStartSession — decide o AGENTE, não a porta de
    // entrada. O bloco de fluxo trata null como "IA não começou" e segue
    // pela saída "Transferido / encerrado", sem travar a execução.
    const s = scenario({ config: (config) => (config.advanced.scheduleMode = "business_hours") });
    vi.setSystemTime(new Date("2026-03-01T03:00:00-03:00")); // domingo de madrugada
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
  });
});

/**
 * DESLIGAR TEM QUE ALCANÇAR A CONVERSA QUE JÁ ESTÁ SENDO ATENDIDA.
 *
 * O defeito que estes casos trancam: `handleInbound` carrega a sessão ativa
 * ANTES de perguntar "alguma automação casa?", então desligar a automação
 * fechava só a porta de entrada — a conversa que já estava com a IA seguia
 * sendo respondida, e quem desligou concluía que o interruptor não funciona.
 * É falha silenciosa e do lado do cliente: nada fica vermelho, a IA continua
 * falando.
 */
describe("AiRuntime — desligar alcança quem já está sendo atendido", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Uma sessão ativa, aberta pela automação, com o primeiro turno já respondido. */
  async function comSessaoAtiva() {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Claro, posso ajudar.")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");
    return s;
  }

  function automacaoDe(s: Scenario) {
    return s.db.rows("aiAutomation")[0] as Record<string, unknown>;
  }

  it("desligar a automação encerra o atendimento que ela abriu, sem mensagem ao cliente", async () => {
    const s = await comSessaoAtiva();
    const automation = automacaoDe(s);
    automation.active = false;
    const enviadasAntes = s.sent.length;

    const stopped = await s.runtime.stopSessionsForAutomation({ organizationId: ORG, automationId: automation.id as string });

    expect(stopped).toBe(1);
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("automation_disabled");
    // Desligar é decisão da equipe: o cliente não recebe o aviso de
    // contingência (pedido do escritório). A conversa vai para a fila humana
    // do mesmo jeito, com o resumo em nota interna.
    expect(s.sent).toHaveLength(enviadasAntes);
    expect(s.db.rows("internalNote").length).toBeGreaterThan(0);
  });

  it("todo desligamento feito pela equipe é silencioso; a falha da IA continua avisando", async () => {
    const silenciosos = [
      "agent_disabled",
      "automation_disabled",
      "flow_disabled",
      "conversation_type_excluded",
      "department_excluded",
      "conversation_not_selected",
    ] as const;
    const comAviso = ["provider_error", "message_limit", "duration_limit", "budget_exceeded"] as const;
    for (const reason of silenciosos) expect(isSilentEndReason(reason)).toBe(true);
    for (const reason of comAviso) expect(isSilentEndReason(reason)).toBe(false);
  });

  it("depois de desligada, a mensagem seguinte do cliente não é mais respondida pela IA", async () => {
    const s = await comSessaoAtiva();
    const automation = automacaoDe(s);
    automation.active = false;
    await s.runtime.stopSessionsForAutomation({ organizationId: ORG, automationId: automation.id as string });

    const enviadasAntes = s.sent.length;
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const outra = inbound(s.db, s.conversationId, "E aí, tem novidade?");
    await settle(s.runtime, s, outra.id as string);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.sent).toHaveLength(enviadasAntes);
    expect(s.db.rows("aiSession")).toHaveLength(1);
  });

  it("desligar o agente encerra os atendimentos dele na hora, sem esperar o cliente escrever", async () => {
    const s = await comSessaoAtiva();
    const agent = s.db.rows("aiAgent")[0] as Record<string, unknown>;
    agent.status = "inactive";

    const stopped = await s.runtime.stopSessionsForAgent({ organizationId: ORG, agentId: s.agentId });

    expect(stopped).toBe(1);
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("agent_disabled");
  });

  it("sessão nascida de um bloco de fluxo NÃO é alcançada pelo interruptor da automação", async () => {
    // Quem a abriu foi o fluxo (`automationId` nulo), e é lá que ela se
    // desliga — o interruptor da automação não pode levar junto o que não
    // é dele.
    const s = scenario();
    const flowSession = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    const automation = automacaoDe(s);
    automation.active = false;

    const stopped = await s.runtime.stopSessionsForAutomation({ organizationId: ORG, automationId: automation.id as string });

    expect(stopped).toBe(0);
    expect(s.db.rows("aiSession").find((row) => row.id === flowSession?.id)?.status).toBe("active");
  });

  it("a varredura é a rede de segurança: automação desligada fora da rota também encerra", async () => {
    // Desligamento com a API fora do ar, ou mexido direto no banco: sem a
    // varredura a sessão sobreviveria ao interruptor e só pararia na
    // próxima mensagem do cliente — uma resposta da IA depois de a casa
    // achar que a tinha desligado.
    const s = await comSessaoAtiva();
    automacaoDe(s).active = false;

    await s.runtime.sweep();
    await vi.runAllTimersAsync();

    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("automation_disabled");
  });

  it("a varredura também pega o agente desativado", async () => {
    const s = await comSessaoAtiva();
    (s.db.rows("aiAgent")[0] as Record<string, unknown>).status = "inactive";

    await s.runtime.sweep();
    await vi.runAllTimersAsync();

    expect(s.db.rows("aiSession")[0]?.endReason).toBe("agent_disabled");
  });

  it("passar o agente a 'só individual' tira a IA do grupo onde ela JÁ estava", async () => {
    const s = await comSessaoAtiva();
    (s.db.rows("conversation")[0] as Record<string, unknown>).type = "group";
    (s.db.rows("aiAgent")[0] as { config: ReturnType<typeof defaultAiAgentConfig> }).config.advanced.conversationType = "individual";

    const stopped = await s.runtime.stopSessionsOutsideConversationType({
      organizationId: ORG,
      agentId: s.agentId,
      conversationType: "individual",
    });

    expect(stopped).toBe(1);
    expect(s.db.rows("aiSession")[0]?.endReason).toBe("conversation_type_excluded");
  });

  it("a mesma mudança não mexe na conversa individual que o agente continua atendendo", async () => {
    const s = await comSessaoAtiva();
    const stopped = await s.runtime.stopSessionsOutsideConversationType({
      organizationId: ORG,
      agentId: s.agentId,
      conversationType: "individual",
    });
    expect(stopped).toBe(0);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");
  });

  it("a varredura também tira a IA do grupo quando o agente mudou fora da rota", async () => {
    const s = await comSessaoAtiva();
    (s.db.rows("conversation")[0] as Record<string, unknown>).type = "group";
    (s.db.rows("aiAgent")[0] as { config: ReturnType<typeof defaultAiAgentConfig> }).config.advanced.conversationType = "individual";

    await s.runtime.sweep();
    await vi.runAllTimersAsync();

    expect(s.db.rows("aiSession")[0]?.endReason).toBe("conversation_type_excluded");
  });

  it("nada em andamento: desligar não encerra nada e não manda mensagem nenhuma", async () => {
    const s = scenario();
    const stopped = await s.runtime.stopSessionsForAgent({ organizationId: ORG, agentId: s.agentId });
    expect(stopped).toBe(0);
    expect(s.sent).toHaveLength(0);
  });
});

/**
 * OS DEPARTAMENTOS DO AGENTE DECIDEM ONDE ELE ATENDE. Antes eram só de
 * visualização, e um agente marcado "Comercial" ligado a uma automação de
 * "Qualquer departamento" respondia o Fiscal também — o que a equipe leu
 * como "a IA mandou mensagem em conversa de outro departamento".
 */
describe("AiRuntime — o agente só atende os departamentos marcados nele", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Agente restrito ao Comercial; a conversa começa no departamento pedido. */
  function restrito(conversationDepartmentId: string | null) {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    const agent = s.db.rows("aiAgent")[0] as Record<string, unknown>;
    agent.isGeneral = false;
    s.db.seed("aiAgentDepartment", { agentId: s.agentId, departmentId: "dep-comercial" });
    (s.db.rows("conversation")[0] as Record<string, unknown>).departmentId = conversationDepartmentId;
    return s;
  }

  it("automação de qualquer departamento não leva o agente do Comercial para o Fiscal", async () => {
    const s = restrito("dep-fiscal");
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no próprio departamento ele atende normalmente", async () => {
    const s = restrito("dep-comercial");
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");
  });

  it("conversa ainda sem departamento entra sempre (é a triagem)", async () => {
    const s = restrito(null);
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(1);
  });

  it("pelo bloco de fluxo também não entra em departamento de fora", async () => {
    const s = restrito("dep-fiscal");
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
  });

  it("conversa que mudou para um departamento de fora: o turno seguinte encerra a IA", async () => {
    const s = restrito("dep-comercial");
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const first = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, first.id as string);
    (s.db.rows("conversation")[0] as Record<string, unknown>).departmentId = "dep-fiscal";

    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const second = inbound(s.db, s.conversationId, "E agora?");
    await settle(s.runtime, s, second.id as string);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.db.rows("aiSession")[0]?.endReason).toBe("department_excluded");
  });

  it("desmarcar o departamento no agente tira a IA das conversas dele em andamento", async () => {
    const s = restrito("dep-comercial");
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    const link = s.db.rows("aiAgentDepartment")[0] as Record<string, unknown>;
    link.departmentId = "dep-fiscal";

    const stopped = await s.runtime.stopSessionsOutsideDepartments({ organizationId: ORG, agentId: s.agentId });

    expect(stopped).toBe(1);
    expect(s.db.rows("aiSession")[0]?.endReason).toBe("department_excluded");
  });

  it("agente geral: a mesma chamada não encerra nada", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    (s.db.rows("conversation")[0] as Record<string, unknown>).departmentId = "dep-fiscal";
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    const stopped = await s.runtime.stopSessionsOutsideDepartments({ organizationId: ORG, agentId: s.agentId });
    expect(stopped).toBe(0);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");
  });
});

describe("AiRuntime — conversas do piloto (lista de conversas do agente)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Agente com a restrição ligada; a conversa entra na lista ou não. */
  function piloto(naLista: boolean) {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    (s.db.rows("aiAgent")[0] as Record<string, unknown>).onlySelectedConversations = true;
    if (naLista) s.db.seed("aiAgentConversation", { agentId: s.agentId, conversationId: s.conversationId });
    return s;
  }

  it("conversa fora da lista não é atendida, nem chama o provedor", async () => {
    const s = piloto(false);
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("conversa da lista é atendida normalmente", async () => {
    const s = piloto(true);
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");
  });

  it("restrição desligada: a lista é ignorada", async () => {
    const s = scenario({ config: (config) => (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.db.rows("aiSession")).toHaveLength(1);
  });

  it("pelo bloco de fluxo também não entra em conversa fora da lista", async () => {
    const s = piloto(false);
    const result = await s.runtime.startSessionForFlow({
      conversationId: s.conversationId,
      agentId: s.agentId,
      automationExecutionId: "exec-1",
    });
    expect(result).toBeNull();
    expect(s.db.rows("aiSession")).toHaveLength(0);
  });

  it("tirar a conversa da lista encerra a IA que já estava atendendo", async () => {
    const s = piloto(true);
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    s.db.rows("aiAgentConversation").splice(0);
    const sentBefore = s.sent.length;

    const stopped = await s.runtime.stopSessionsOutsideSelection({ organizationId: ORG, agentId: s.agentId });

    expect(stopped).toBe(1);
    expect(s.db.rows("aiSession")[0]?.endReason).toBe("conversation_not_selected");
    // Sem aviso de contingência ao cliente: sair do piloto é arrumação interna.
    expect(s.sent).toHaveLength(sentBefore);
    // A equipe recebe o resumo em nota interna, como em qualquer transferência.
    expect(s.db.rows("internalNote").length).toBeGreaterThan(0);
  });

  it("o turno seguinte também encerra, se a conversa saiu da lista por fora da rota", async () => {
    const s = piloto(true);
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!")], []));
    const first = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, first.id as string);
    s.db.rows("aiAgentConversation").splice(0);

    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);
    const second = inbound(s.db, s.conversationId, "E agora?");
    await settle(s.runtime, s, second.id as string);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.db.rows("aiSession")[0]?.endReason).toBe("conversation_not_selected");
    expect(s.sent.map((entry) => entry.text)).toEqual(["Olá!"]);
  });
});

describe("AiRuntime — PDF do Drive da empresa", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("manda o PDF depois da frase que o apresenta, como documento da IA", async () => {
    const order: string[] = [];
    const downloads: string[] = [];
    const s = scenario({
      azevedoOs: {
        enabled: true,
        async downloadCompanyDriveFile(companyId: string, fileId: string) {
          downloads.push(`${companyId}:${fileId}`);
          return { data: Buffer.from("%PDF-1.4"), mimeType: "application/pdf", filename: "Contrato Social.pdf", sendable: true };
        },
      } as unknown as AzevedoOsClient,
      config: (config) => {
        config.identity.sendGreeting = false;
        config.canDo.capabilities.lookup_company = true;
        config.canDo.capabilities.send_drive_pdf = true;
      },
      providerExtras: {
        sendText: async (_i: string, _chat: string, text: string) => {
          order.push(`text:${text}`);
          return { externalMessageId: `wamid-text-${order.length}`, timestamp: new Date() };
        },
        sendMedia: async (_i: string, _chat: string, media: { filename?: string; type: string }) => {
          order.push(`media:${media.type}:${media.filename}`);
          return { externalMessageId: `wamid-media-${order.length}`, timestamp: new Date() };
        },
      },
    });
    const conversation = s.db.rows("conversation")[0] as Record<string, unknown>;
    Object.assign(conversation, { externalSource: "azevedo-os", externalReference: "empresa-1" });
    vi.stubGlobal(
      "fetch",
      mockFetch([
        () => openAiResponse(null, [{ name: "send_company_drive_file", arguments: { fileId: "arquivoPdf0001" } }]),
        () => openAiResponse("Segue o contrato social atualizado."),
      ], []),
    );
    const message = inbound(s.db, s.conversationId, "Me manda o contrato social?");
    await settle(s.runtime, s, message.id as string);

    expect(downloads).toEqual(["empresa-1:arquivoPdf0001"]);
    expect(order).toEqual(["text:Segue o contrato social atualizado.", "media:document:Contrato Social.pdf"]);
    const doc = s.db.rows("message").find((m) => m.type === "document");
    expect(doc?.direction).toBe("outbound");
    expect(doc?.filename).toBe("Contrato Social.pdf");
    expect((doc?.metadata as { origem?: string } | null)?.origem).toBe("ai");
  });
});

describe("AiRuntime — grupo do cliente: quem escreveu, a hora e a empresa vinculada", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const COMPANY_ID = "9b2c6d1e-1111-4111-8111-111111111111";

  function groupScenario(getCompany: (id: string) => Promise<AzevedoOsCompany>) {
    const s = scenario({
      azevedoOs: { enabled: true, getCompany } as unknown as AzevedoOsClient,
      config: (config) => {
        config.canDo.capabilities.lookup_company = true;
      },
    });
    const conversation = s.db.rows("conversation")[0] as Record<string, unknown>;
    Object.assign(conversation, {
      type: "group",
      externalChatId: "120363@g.us",
      title: "Grupo teste de Lincoln",
      externalSource: "azevedo-os",
      externalReference: COMPANY_ID,
    });
    const group = s.db.seed("whatsAppGroup", {
      organizationId: ORG,
      whatsappInstanceId: INSTANCE,
      externalId: "120363@g.us",
      name: "Grupo teste de Lincoln",
      conversationId: s.conversationId,
    });
    s.db.seed("groupParticipant", {
      groupId: group.id,
      externalContactId: "5521976463249@s.whatsapp.net",
      phoneNumber: "5521976463249",
      name: "Lincoln Azevedo",
      customName: null,
    });
    return s;
  }

  function groupInbound(s: Scenario, content: string, senderExternalId: string, senderName: string | null) {
    const message = inbound(s.db, s.conversationId, content) as Record<string, unknown>;
    Object.assign(message, { senderExternalId, senderName });
    return message;
  }

  it("marca cada fala com o nome de quem escreveu e nunca usa o nome do grupo como cliente", async () => {
    const s = groupScenario(async () => {
      throw new Error("sem empresa neste teste");
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá, Lincoln!")], calls));

    const message = groupInbound(s, "Qual o CNPJ da minha empresa?", "5521976463249@s.whatsapp.net", "Lincoln");
    await settle(s.runtime, s, message.id as string);

    const chat = calls.find((call) => call.url.endsWith("/chat/completions"));
    const messages = (chat?.body.messages ?? []) as Array<{ role: string; content: string }>;
    const system = messages[0]?.content ?? "";
    expect(messages.at(-1)?.content).toBe("[Lincoln Azevedo] Qual o CNPJ da minha empresa?");
    expect(system).toContain("Quem escreveu por último no grupo: Lincoln Azevedo");
    expect(system).not.toContain("Nome do cliente (cadastro): Grupo teste de Lincoln");
    expect(system).not.toMatch(/primeiro nome \(Grupo\)/);
    // A hora vai junto da data, no fuso do escritório.
    expect(system).toMatch(/Agora é .+\d{2}:\d{2}/);
    expect(system).toContain("fuso America/Sao_Paulo");
  });

  it("põe no prompt o cadastro da empresa vinculada, e só dela, sem nada financeiro", async () => {
    const asked: string[] = [];
    const s = groupScenario(async (id) => {
      asked.push(id);
      return normalizeCompany({
        id,
        legalName: "EMPRESARIO DE PROPOSITO CONSULTORIA LTDA",
        cnpj: "37.498.865/0001-30",
        taxRegime: "Simples",
        contacts: [{ name: "Lincoln", type: "Sócio", phone: "21976463249" }],
        details: {
          address: "Rua Ator Paulo Gustavo, 26",
          partners: [{ name: "Lincoln Azevedo", cargo: "Sócio administrador", percentual: 100 }],
          // Campos que o contrato não lê de propósito: nunca chegam à IA.
          honorario: 990,
          faturamento: 500000,
          inadimplencia: true,
        },
      });
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("O CNPJ é 37.498.865/0001-30.")], calls));

    const message = groupInbound(s, "Qual o CNPJ?", "5521976463249@s.whatsapp.net", "Lincoln");
    await settle(s.runtime, s, message.id as string);

    expect(asked).toEqual([COMPANY_ID]);
    const chat = calls.find((call) => call.url.endsWith("/chat/completions"));
    const system = ((chat?.body.messages ?? []) as Array<{ content: string }>)[0]?.content ?? "";
    expect(system).toContain("CNPJ: 37.498.865/0001-30");
    expect(system).toContain("Endereço: Rua Ator Paulo Gustavo, 26");
    expect(system).toContain("Sócio: Lincoln Azevedo (Sócio administrador, participação 100%)");
    expect(system).not.toMatch(/990|500000|honor|faturamento|inadimpl/i);
  });

  it("Azevedo-OS fora do ar não derruba o turno", async () => {
    const s = groupScenario(async () => {
      throw new Error("timeout");
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Vou verificar com a equipe.")], calls));
    const message = groupInbound(s, "Oi", "5521976463249@s.whatsapp.net", null);
    await settle(s.runtime, s, message.id as string);
    expect(s.sent.map((entry) => entry.text)).toContain("Vou verificar com a equipe.");
  });
});

describe("AiRuntime — tempo de resposta, digitando e reação", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a primeira resposta sai no tempo da primeira, as seguintes no tempo normal, contados da chegada da mensagem", async () => {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.firstResponseDelaySeconds = 15;
        config.advanced.responseDelaySeconds = 10;
      },
    });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Primeira."), () => openAiResponse("Segunda.")], []));

    const first = inbound(s.db, s.conversationId, "Oi");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: first.id as string });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(s.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s.sent.map((m) => m.text)).toEqual(["Primeira."]);

    const second = inbound(s.db, s.conversationId, "Quero saber da guia", new Date(Date.now() + 1));
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: second.id as string });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(s.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s.sent.map((m) => m.text)).toEqual(["Primeira.", "Segunda."]);
  });

  it("mostra 'digitando...' alguns segundos depois da mensagem e desliga quando a resposta sai", async () => {
    const typing: Array<{ chatId: string; on: boolean; at: number }> = [];
    const start = Date.now();
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.responseDelaySeconds = 12;
        config.advanced.typingIndicator = true;
        config.advanced.typingAfterSeconds = 5;
      },
      providerExtras: {
        sendTyping: async (_instance: string, chatId: string, on: boolean) => {
          typing.push({ chatId, on, at: Date.now() - start });
        },
      },
    });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Já vejo isso.")], []));

    const message = inbound(s.db, s.conversationId, "Oi");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: message.id as string });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(typing).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(typing[0]?.on).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(s.sent).toHaveLength(1);
    expect(typing.filter((t) => t.on).length).toBeGreaterThanOrEqual(1);
    expect(typing[typing.length - 1]?.on).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(typing.filter((t) => t.on && t.at > 14_000)).toHaveLength(0);
  });

  it("sem a opção ligada, não manda 'digitando...'", async () => {
    const typing: boolean[] = [];
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.responseDelaySeconds = 8;
      },
      providerExtras: { sendTyping: async (_i: string, _c: string, on: boolean) => void typing.push(on) },
    });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Ok.")], []));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.sent).toHaveLength(1);
    expect(typing).toHaveLength(0);
  });

  it("cliente só agradece: a IA reage com 👍 e não manda texto", async () => {
    const reactions: Array<{ chatId: string; target: string; emoji: string }> = [];
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.canDo.capabilities.react = true;
      },
      providerExtras: {
        sendReaction: async (_i: string, chatId: string, target: { externalMessageId: string }, emoji: string) => {
          reactions.push({ chatId, target: target.externalMessageId, emoji });
        },
      },
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () => openAiResponse(null, [{ name: "react_to_message", arguments: { emoji: "👍" } }]),
          () => openAiResponse("Por nada! Qualquer coisa estou por aqui."),
        ],
        calls,
      ),
    );
    const message = inbound(s.db, s.conversationId, "Obrigado!");
    await settle(s.runtime, s, message.id as string);

    expect(reactions).toEqual([{ chatId: "5511999998888@s.whatsapp.net", target: message.externalMessageId as string, emoji: "👍" }]);
    expect(s.sent).toHaveLength(0);
    const reaction = s.db.rows("messageReaction")[0];
    expect(reaction?.emoji).toBe("👍");
    expect(reaction?.fromMe).toBe(true);
    expect(s.emitted.some((e) => e.event === RealtimeEvents.MessageReaction)).toBe(true);
    const tools = (calls[0]?.body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(tools).toContain("react_to_message");
  });

  it("com a capacidade desligada, a ferramenta de reação nem é oferecida", async () => {
    const s = scenario({ config: (config) => { config.identity.sendGreeting = false; } });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Por nada!")], calls));
    const message = inbound(s.db, s.conversationId, "Obrigado!");
    await settle(s.runtime, s, message.id as string);
    const tools = ((calls[0]?.body.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((t) => t.function.name);
    expect(tools).not.toContain("react_to_message");
    expect(s.sent.map((m) => m.text)).toEqual(["Por nada!"]);
  });
});

/**
 * Equipe respondendo pelo PRÓPRIO celular. No grupo do cliente a mensagem da
 * atendente chega igual à do cliente (recebida), e a IA respondia por cima.
 * O instance-manager reconhece o WhatsApp pessoal e chama
 * `onTeamMemberMessage`; aqui fica fixado o que isso faz no motor.
 */
describe("AiRuntime — equipe respondendo pelo celular", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("para a sessão ativa, como se a pessoa tivesse respondido pelo AZVCHAT, e ela não volta sozinha", async () => {
    const s = scenario({ config: (config) => void (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Primeira resposta.")], []));
    const first = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, first.id as string);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");

    await s.runtime.onTeamMemberMessage({ organizationId: ORG, conversationId: s.conversationId, userId: "user-1", userName: "Ana" });
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("human_takeover");

    // O cliente escreve de novo: a IA não reabre sessão por cima da atendente.
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Não pode sair.")], calls));
    const second = inbound(s.db, s.conversationId, "E aí?");
    await settle(s.runtime, s, second.id as string);
    expect(s.sent.map((m) => m.text)).toEqual(["Primeira resposta."]);
    expect(s.db.rows("aiSession")).toHaveLength(1);
  });

  it("descarta o turno que esperava o debounce: a pergunta já está com gente", async () => {
    const s = scenario({ config: (config) => void (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Não pode sair.")], calls));
    const question = inbound(s.db, s.conversationId, "Qual o prazo da guia?");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: question.id as string });
    // A atendente responde do celular antes de a IA começar.
    await vi.advanceTimersByTimeAsync(1_000);
    await s.runtime.onTeamMemberMessage({ organizationId: ORG, conversationId: s.conversationId, userId: "user-1", userName: "Ana" });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.runAllTimersAsync();

    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(calls.filter((c) => c.url.endsWith("/chat/completions"))).toHaveLength(0);
  });

  it("no histórico, a mensagem marcada da equipe vai como fala de atendente, não do cliente", async () => {
    const s = scenario({ config: (config) => void (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Certo.")], calls));
    const team = inbound(s.db, s.conversationId, "Oi, aqui é a Ana do escritório", new Date(Date.now() - 60_000));
    team.metadata = { teamMember: { userId: "user-1", name: "Ana" } };
    const client = inbound(s.db, s.conversationId, "Oi Ana, obrigado");
    await settle(s.runtime, s, client.id as string);

    const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"));
    const messages = chatCall?.body.messages as Array<{ role: string; content: string }>;
    expect(messages).toContainEqual({
      role: "assistant",
      content: "[Mensagem de um atendente humano (Ana)] Oi, aqui é a Ana do escritório",
    });
    expect(messages.at(-1)).toMatchObject({ role: "user", content: "Oi Ana, obrigado" });
  });
});

/**
 * Equipe respondendo DIRETO NO APARELHO onde está o chip. A mensagem chega
 * como de saída, e o instance-manager (com `lib/own-sends.ts`) separa isso do
 * eco do que o AZVCHAT mandou; aqui fica fixado o que o motor faz com ela.
 */
describe("AiRuntime — equipe respondendo pelo aparelho do chip", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("para a sessão ativa sem autor, e ela não volta sozinha", async () => {
    const s = scenario({ config: (config) => void (config.identity.sendGreeting = false) });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Primeira resposta.")], []));
    const first = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, first.id as string);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");

    await s.runtime.onOwnDeviceMessage({ organizationId: ORG, conversationId: s.conversationId });
    const session = s.db.rows("aiSession")[0];
    expect(session?.status).toBe("stopped");
    expect(session?.endReason).toBe("human_takeover");
    expect(session?.endedByUserId ?? null).toBeNull();

    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Não pode sair.")], []));
    const second = inbound(s.db, s.conversationId, "E aí?");
    await settle(s.runtime, s, second.id as string);
    expect(s.sent.map((m) => m.text)).toEqual(["Primeira resposta."]);
  });

  it("descarta o turno que esperava o debounce", async () => {
    const s = scenario({ config: (config) => void (config.identity.sendGreeting = false) });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Não pode sair.")], calls));
    const question = inbound(s.db, s.conversationId, "Qual o prazo da guia?");
    s.runtime.onInboundMessage({ organizationId: ORG, conversationId: s.conversationId, messageId: question.id as string });
    await vi.advanceTimersByTimeAsync(1_000);
    await s.runtime.onOwnDeviceMessage({ organizationId: ORG, conversationId: s.conversationId });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.runAllTimersAsync();

    expect(s.sent).toHaveLength(0);
    expect(s.db.rows("aiSession")).toHaveLength(0);
    expect(calls.filter((c) => c.url.endsWith("/chat/completions"))).toHaveLength(0);
  });
});

/**
 * Horário do agente e retorno no mesmo dia (pedido do Lincoln, 28/12/2026).
 *
 * Expediente padrão de fábrica: segunda a sexta, 8h às 18h, America/Sao_Paulo.
 * 05/03/2026 é uma quinta; 06/03, sexta.
 */
describe("AiRuntime — horário do agente vale para a sessão aberta", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function soNoExpediente() {
    return scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.advanced.scheduleMode = "business_hours";
      },
    });
  }

  it("fora do expediente a sessão aberta espera, e a varredura responde na abertura", async () => {
    const s = soNoExpediente();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá!"), () => openAiResponse("Bom dia! Vi sua mensagem.")], calls));

    vi.setSystemTime(new Date("2026-03-05T10:00:00-03:00"));
    const first = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, first.id as string);
    expect(s.sent.map((entry) => entry.text)).toEqual(["Olá!"]);

    vi.setSystemTime(new Date("2026-03-05T22:00:00-03:00"));
    const late = inbound(s.db, s.conversationId, "Está aí?");
    await settle(s.runtime, s, late.id as string);
    // Nada sai, o modelo nem é chamado, e a mensagem continua sem processar.
    expect(s.sent).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith("/chat/completions"))).toHaveLength(1);
    expect(s.db.rows("aiSession")[0]?.lastProcessedMessageId).toBe(first.id);
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");

    // A varredura de madrugada também não responde.
    vi.setSystemTime(new Date("2026-03-06T03:00:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(s.sent).toHaveLength(1);

    // Na abertura do expediente, responde o que ficou.
    vi.setSystemTime(new Date("2026-03-06T08:01:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(s.sent.map((entry) => entry.text)).toEqual(["Olá!", "Bom dia! Vi sua mensagem."]);
    expect(s.db.rows("aiSession")[0]?.lastProcessedMessageId).toBe(late.id);
  });

  it("conversa marcada 'a qualquer hora' na lista do agente é atendida fora do expediente", async () => {
    const s = soNoExpediente();
    s.db.seed("aiAgentConversation", { agentId: s.agentId, conversationId: s.conversationId, anyHour: true });
    vi.stubGlobal("fetch", mockFetch([() => openAiResponse("Olá, mesmo de madrugada!")], []));

    vi.setSystemTime(new Date("2026-03-05T22:00:00-03:00"));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.sent.map((entry) => entry.text)).toEqual(["Olá, mesmo de madrugada!"]);
  });

  it("na lista sem a marca, o horário continua valendo", async () => {
    const s = soNoExpediente();
    s.db.seed("aiAgentConversation", { agentId: s.agentId, conversationId: s.conversationId, anyHour: false });
    const fetchMock = mockFetch([], []);
    vi.stubGlobal("fetch", fetchMock);

    vi.setSystemTime(new Date("2026-03-05T22:00:00-03:00"));
    const message = inbound(s.db, s.conversationId, "Oi");
    await settle(s.runtime, s, message.id as string);
    expect(s.sent).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("AiRuntime — retorno ao cliente no mesmo dia", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const GROUP_CHAT = "120363000000000000@g.us";

  function comRetorno(on = true) {
    const s = scenario({
      config: (config) => {
        config.identity.sendGreeting = false;
        config.handoff.sameDayReturn = on;
        config.handoff.sameDayReturnMinutesBeforeClose = 30;
      },
    });
    const group = s.db.seed("conversation", {
      organizationId: ORG,
      whatsappInstanceId: INSTANCE,
      externalChatId: GROUP_CHAT,
      type: "group",
      title: "Supervisão",
      customTitle: null,
      status: "open",
      assignedUserId: null,
      assignedToAll: false,
      departmentId: null,
      archivedAt: null,
      archivedByUserId: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      externalReference: null,
      externalSource: null,
      profilePicture: null,
    });
    for (const table of ["aiAgent", "aiAgentVersion"] as const) {
      const row = s.db.rows(table)[0] as { config: ReturnType<typeof defaultAiAgentConfig> };
      row.config.handoff.notifyConversationId = group.id as string;
    }
    return s;
  }

  async function passarAssunto(s: Scenario) {
    vi.stubGlobal(
      "fetch",
      mockFetch(
        [
          () =>
            openAiResponse(null, [
              {
                name: "transfer_to_human",
                arguments: {
                  reason: "Pediu o cancelamento do contrato",
                  subject: "Cancelamento do contrato",
                  need: "Cancelar o contrato com o escritório",
                  summary: "",
                  scope: "subject",
                },
              },
            ]),
          () => openAiResponse("Vou verificar e te retorno por aqui."),
        ],
        [],
      ),
    );
    vi.setSystemTime(new Date("2026-03-05T10:00:00-03:00"));
    const message = inbound(s.db, s.conversationId, "Quero cancelar o contrato");
    await settle(s.runtime, s, message.id as string);
  }

  const toClient = (s: Scenario) => s.sent.filter((entry) => entry.chatId !== GROUP_CHAT).map((entry) => entry.text);
  const toGroup = (s: Scenario) => s.sent.filter((entry) => entry.chatId === GROUP_CHAT).map((entry) => entry.text);

  it("sem resposta da equipe, volta ao cliente 30 minutos antes do fim do expediente e avisa a supervisão, uma vez", async () => {
    const s = comRetorno();
    await passarAssunto(s);
    expect(toClient(s)).toEqual(["Vou verificar e te retorno por aqui."]);
    expect(toGroup(s)).toHaveLength(1); // o aviso do assunto passado
    expect(s.db.rows("aiSession")[0]?.status).toBe("active");

    vi.setSystemTime(new Date("2026-03-05T17:00:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(toClient(s)).toHaveLength(1);

    vi.setSystemTime(new Date("2026-03-05T17:31:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(toClient(s)).toEqual([
      "Vou verificar e te retorno por aqui.",
      "Ainda estou verificando o que você me pediu e trago o retorno por aqui assim que tiver.",
    ]);
    const notices = toGroup(s);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain("*Cliente ainda sem retorno*");
    expect(notices[1]).toContain("Cancelamento do contrato (passado às 10:00)");
    expect(s.db.rows("internalNote").some((note) => String(note.content).includes("RETORNO AO CLIENTE"))).toBe(true);

    // Não repete.
    vi.setSystemTime(new Date("2026-03-05T17:45:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(toClient(s)).toHaveLength(2);
    expect(toGroup(s)).toHaveLength(2);
  });

  it("a equipe entrou na conversa: a IA para, e o retorno não sai", async () => {
    const s = comRetorno();
    await passarAssunto(s);
    await interruptAiSessionForHuman(
      { prisma: s.db.client(), io: { to: () => ({ emit: () => undefined }) } as never, logger: pino({ level: "silent" }) },
      { organizationId: ORG, conversationId: s.conversationId, userId: "user-1", userName: "Ana" },
    );

    vi.setSystemTime(new Date("2026-03-05T17:31:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(toClient(s)).toEqual(["Vou verificar e te retorno por aqui."]);
    expect(toGroup(s)).toHaveLength(1);
  });

  it("desligado no agente, nada volta ao cliente", async () => {
    const s = comRetorno(false);
    await passarAssunto(s);
    vi.setSystemTime(new Date("2026-03-05T17:31:00-03:00"));
    await s.runtime.sweep();
    await vi.runAllTimersAsync();
    expect(toClient(s)).toHaveLength(1);
  });
});

describe("sameDayReturnDue — quando a IA volta ao cliente", () => {
  const calendar = DEFAULT_ATTENDANCE_SETTINGS;
  it("assunto de manhã: 30 minutos antes do fim do mesmo dia", () => {
    expect(sameDayReturnDue(new Date("2026-03-05T10:00:00-03:00"), calendar, 30)?.toISOString()).toBe(
      new Date("2026-03-05T17:30:00-03:00").toISOString(),
    );
  });
  it("assunto colado no fim do dia: primeira hora do próximo dia útil", () => {
    expect(sameDayReturnDue(new Date("2026-03-05T17:45:00-03:00"), calendar, 30)?.toISOString()).toBe(
      new Date("2026-03-06T09:00:00-03:00").toISOString(),
    );
  });
  it("sexta no fim do dia vai para segunda", () => {
    expect(sameDayReturnDue(new Date("2026-03-06T17:50:00-03:00"), calendar, 30)?.toISOString()).toBe(
      new Date("2026-03-09T09:00:00-03:00").toISOString(),
    );
  });
  it("assunto à noite: antes do fim do próximo dia útil", () => {
    expect(sameDayReturnDue(new Date("2026-03-05T22:00:00-03:00"), calendar, 30)?.toISOString()).toBe(
      new Date("2026-03-06T17:30:00-03:00").toISOString(),
    );
  });
});
