import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@azvchat/database";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import type { Server } from "socket.io";
import pino from "pino";
import { defaultAiAgentConfig, type AiAgentConfig } from "@azvchat/shared";
import { executeTool, type ActionEnvironment } from "../src/services/ai/actions.js";
import { buildSystemPrompt, type PromptContext } from "../src/services/ai/prompt-builder.js";
import { readSessionState } from "../src/services/ai/session.js";
import {
  buildSupervisionNotice,
  conversationLink,
  sendSupervisionNotice,
} from "../src/services/ai/supervision-notice.js";
import { buildToolDefinitions } from "../src/services/ai/tools.js";
import type { AzevedoOsClient } from "../src/services/azevedo-os-client.js";

/**
 * O resumo da solicitação no grupo da supervisão (pedido do Lincoln,
 * 22/12/2026). Fixa: o aviso sai pelo número DO GRUPO, só para grupo desta
 * organização, nunca derruba o atendimento, e passar a solicitação NÃO encerra
 * a IA (ao contrário de transferir).
 */

const SUPERVISION_GROUP = {
  id: "grupo-portal",
  organizationId: "org-1",
  type: "group",
  whatsappInstanceId: "inst-ia-lincoln",
  externalChatId: "120363000000000000@g.us",
};

interface Recorded {
  notes: Array<{ data: { conversationId: string; content: string } }>;
  messages: Array<{ data: { conversationId: string; content: string; direction: string } }>;
  sends: Array<{ instanceId: string; chatId: string; text: string }>;
}

function fakePrisma(recorded: Recorded, groups = [SUPERVISION_GROUP]): PrismaClient {
  return {
    internalNote: {
      create: async (args: Recorded["notes"][number]) => {
        recorded.notes.push(args);
        return {};
      },
    },
    conversation: {
      findFirst: async ({ where }: { where: { id: string; organizationId: string; type: string } }) =>
        groups.find((group) => group.id === where.id && group.organizationId === where.organizationId && group.type === where.type) ?? null,
      update: async () => ({}),
      // Sem a conversa completa, o aviso não publica evento: o teste olha o envio e a gravação.
      findUnique: async () => null,
    },
    message: {
      create: async (args: Recorded["messages"][number]) => {
        recorded.messages.push(args);
        return { id: `msg-${recorded.messages.length}`, ...args.data };
      },
    },
  } as unknown as PrismaClient;
}

function fakeProvider(recorded: Recorded, fail = false): WhatsAppProvider {
  return {
    sendText: async (instanceId: string, chatId: string, text: string) => {
      if (fail) throw new Error("número fora do ar");
      recorded.sends.push({ instanceId, chatId, text });
      return { externalMessageId: `ext-${recorded.sends.length}`, timestamp: new Date("2026-12-22T12:00:00Z") };
    },
  } as unknown as WhatsAppProvider;
}

const logger = pino({ level: "silent" });
const io = { to: () => ({ emit: () => undefined }) } as unknown as Server;

function blank(): Recorded {
  return { notes: [], messages: [], sends: [] };
}

function configWithForward(on = true, group: string | null = SUPERVISION_GROUP.id): AiAgentConfig {
  const config = defaultAiAgentConfig();
  config.canDo.capabilities.forward_requests = on;
  config.handoff.notifyConversationId = group;
  return config;
}

function env(config: AiAgentConfig, supervision: ActionEnvironment["supervision"]): ActionEnvironment {
  return {
    agent: { id: "agent-cs", name: "CS Azevedo (teste)" },
    config,
    conversation: {
      id: "conv-cliente",
      organizationId: "org-1",
      type: "group",
      title: "EMPRESA X ⇆ Contabilidade",
      customTitle: null,
      departmentId: null,
      externalReference: null,
      externalSource: null,
    },
    state: readSessionState(null),
    tags: [],
    knowledgeSources: [],
    quickReplies: [],
    azevedoOsEnabled: false,
    supervision,
  };
}

const supervision = {
  targetConversationId: SUPERVISION_GROUP.id,
  conversationTitle: "EMPRESA X ⇆ Contabilidade",
  instanceName: "CHIP CS ESCRITÓRIO",
  link: "https://app.azvchat.com.br/inbox/conv-cliente",
};

const forwardCall = {
  id: "call-1",
  name: "forward_request",
  arguments: { request: "Admissão de colaborador", details: "Maria Souza, início 05/01, já mandou RG e CPF", requester: "Joana" },
};

describe("forward_request — passa a solicitação sem encerrar a IA", () => {
  it("grava a nota na conversa do cliente e manda o resumo pelo número do grupo", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(), supervision), forwardCall, "live");

    expect(outcome.executed).toBe(true);
    expect(outcome.terminal).toBeNull();
    expect(recorded.notes).toHaveLength(1);
    expect(recorded.notes[0]!.data.conversationId).toBe("conv-cliente");
    expect(recorded.notes[0]!.data.content).toContain("SOLICITAÇÃO: Admissão de colaborador");
    expect(recorded.sends).toEqual([
      expect.objectContaining({ instanceId: "inst-ia-lincoln", chatId: SUPERVISION_GROUP.externalChatId }),
    ]);
    expect(recorded.sends[0]!.text).toContain("*Pedido:* Admissão de colaborador");
    expect(recorded.sends[0]!.text).toContain("*Quem pediu:* Joana");
    expect(recorded.sends[0]!.text).toContain("https://app.azvchat.com.br/inbox/conv-cliente");
    expect(recorded.messages[0]!.data).toMatchObject({ conversationId: SUPERVISION_GROUP.id, direction: "outbound" });
  });

  it("sem grupo configurado recusa e manda transferir", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(true, null), null), forwardCall, "live");
    expect(outcome.executed).toBe(false);
    expect(outcome.result).toContain("transfer_to_human");
    expect(recorded.sends).toHaveLength(0);
  });

  it("capacidade desligada recusa mesmo com o grupo configurado", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(false), supervision), forwardCall, "live");
    expect(outcome.executed).toBe(false);
    expect(recorded.notes).toHaveLength(0);
  });

  it("o aviso que falha não derruba: a nota fica e o modelo é avisado", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded, true) };
    const outcome = await executeTool(deps, env(configWithForward(), supervision), forwardCall, "live");
    expect(outcome.executed).toBe(true);
    expect(recorded.notes).toHaveLength(1);
    expect(outcome.result).toContain("não saiu");
  });

  it("no testador nada é gravado nem enviado", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(), supervision), forwardCall, "dryRun");
    expect(outcome.executed).toBe(true);
    expect(recorded.notes).toHaveLength(0);
    expect(recorded.sends).toHaveLength(0);
  });
});

describe("sendSupervisionNotice — só para grupo desta organização", () => {
  it("conversa individual ou de outra organização não recebe aviso", async () => {
    const recorded = blank();
    const individual = { ...SUPERVISION_GROUP, id: "individual", type: "individual" };
    const otherOrg = { ...SUPERVISION_GROUP, id: "outra", organizationId: "org-2" };
    const deps = { prisma: fakePrisma(recorded, [individual, otherOrg]), io, logger, provider: fakeProvider(recorded) };
    for (const id of ["individual", "outra"]) {
      const result = await sendSupervisionNotice(deps, { organizationId: "org-1", targetConversationId: id, text: "x", agentId: "a", agentName: "A" });
      expect(result).toBe("no_target");
    }
    expect(recorded.sends).toHaveLength(0);
  });

  it("sem destino configurado não faz nada", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, provider: fakeProvider(recorded) };
    expect(await sendSupervisionNotice(deps, { organizationId: "org-1", targetConversationId: null, text: "x", agentId: "a", agentName: "A" })).toBe("no_target");
  });
});

describe("texto do aviso e link", () => {
  it("transferência leva necessidade, detalhes e motivo", () => {
    const text = buildSupervisionNotice({
      kind: "transfer",
      agentName: "CS Azevedo",
      conversationTitle: "EMPRESA X",
      instanceName: null,
      requester: null,
      request: "Segunda via do boleto",
      details: "Cliente pediu o boleto de dezembro",
      reason: "Assunto financeiro",
      link: null,
    });
    expect(text).toContain("*Atendimento passado para a equipe*");
    expect(text).toContain("*Necessidade:* Segunda via do boleto");
    expect(text).toContain("*Motivo:* Assunto financeiro");
    expect(text).toContain("\n\n*Motivo:*");
    expect(text).not.toContain("Abrir no AZVCHAT");
  });

  it("o link usa o primeiro domínio e recusa o que não é http", () => {
    expect(conversationLink("https://app.azvchat.com.br/, https://outro", "c1")).toBe("https://app.azvchat.com.br/inbox/c1");
    expect(conversationLink("app.azvchat.com.br", "c1")).toBeNull();
    expect(conversationLink(undefined, "c1")).toBeNull();
  });
});

describe("a ferramenta e o prompt só aparecem com capacidade E grupo", () => {
  const context = { hasKnowledge: false, canLookupCompany: false, tagNames: [], collectFieldKeys: [] };
  const promptContext: PromptContext = {
    agentName: "CS",
    organizationName: "Azevedo",
    customerName: null,
    conversationType: "group",
    departmentName: null,
    tagNames: [],
    collected: {},
    summary: null,
    company: null,
    knowledge: [],
    today: "segunda-feira, 22 de dezembro de 2026, 09:00",
    remainingAiMessages: 10,
    attachmentReading: { audio: false, image: false, document: false },
  };

  it("oferece forward_request só com o grupo disponível", () => {
    const names = (config: AiAgentConfig, canForward: boolean) =>
      buildToolDefinitions(config, { ...context, canForward }).map((tool) => tool.name);
    expect(names(configWithForward(), true)).toContain("forward_request");
    expect(names(configWithForward(), false)).not.toContain("forward_request");
    expect(names(configWithForward(false), true)).not.toContain("forward_request");
  });

  it("o prompt ensina a passar a solicitação e seguir atendendo", () => {
    expect(buildSystemPrompt(configWithForward(), promptContext)).toContain("Solicitações que dependem da equipe");
    expect(buildSystemPrompt(configWithForward(true, null), promptContext)).not.toContain("Solicitações que dependem da equipe");
  });

  // Regra do escritório (22/12/2026): o agente assume o pedido em primeira
  // pessoa, sem tratar a equipe como terceiros, e não promete prazo.
  it("o prompt manda assumir o pedido em primeira pessoa, sem prazo", () => {
    const prompt = buildSystemPrompt(configWithForward(), promptContext);
    expect(prompt).toContain("responda em primeira pessoa");
    expect(prompt).toContain("Não fale da equipe como terceiros");
    expect(prompt).toContain("sem prometer prazo");
    expect(prompt).not.toContain("a equipe vai cuidar e retorna");
  });
});

/**
 * Passar SÓ O ASSUNTO (pedido do Lincoln, 28/12/2026): a IA ficava muda
 * depois de transferir, e o cliente que perguntava outra coisa ficava sem
 * resposta. Com o grupo da supervisão configurado, transferir o assunto
 * avisa a equipe e a sessão continua; a conversa inteira só vai quando o
 * modelo pede scope "conversation", ou quando não há grupo para avisar.
 */
describe("transfer_to_human — só o assunto, a IA segue atendendo", () => {
  const transferCall = (scope?: "subject" | "conversation") => ({
    id: "call-t",
    name: "transfer_to_human",
    arguments: {
      reason: "Pediu cálculo de rescisão",
      subject: "Rescisão da Maria",
      need: "Calcular a rescisão",
      summary: "Demissão sem justa causa em 10/01",
      ...(scope ? { scope } : {}),
    },
  });

  it("sem scope vale o assunto: nota, aviso no grupo e a IA não para", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(), supervision), transferCall(), "live");
    expect(outcome.executed).toBe(true);
    expect(outcome.terminal).toBeNull();
    expect(outcome.result).toContain("Continue atendendo");
    expect(recorded.notes).toHaveLength(1);
    expect(recorded.notes[0]!.data.content).toContain("ASSUNTO PASSADO À EQUIPE: Rescisão da Maria");
    expect(recorded.sends).toEqual([expect.objectContaining({ instanceId: "inst-ia-lincoln" })]);
    expect(recorded.sends[0]!.text).toContain("*Motivo:* Pediu cálculo de rescisão");
  });

  it("scope conversation encerra a IA como antes, sem aviso pela ferramenta", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(), supervision), transferCall("conversation"), "live");
    expect(outcome.terminal?.kind).toBe("transfer");
    expect(recorded.notes).toHaveLength(0);
    expect(recorded.sends).toHaveLength(0);
  });

  it("sem grupo da supervisão não há quem saiba do assunto: transfere a conversa", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(true, null), null), transferCall("subject"), "live");
    expect(outcome.terminal?.kind).toBe("transfer");
  });

  it("no testador mostra o comportamento novo sem gravar nem enviar", async () => {
    const recorded = blank();
    const deps = { prisma: fakePrisma(recorded), io, logger, azevedoOs: {} as AzevedoOsClient, provider: fakeProvider(recorded) };
    const outcome = await executeTool(deps, env(configWithForward(), null), transferCall(), "dryRun");
    expect(outcome.terminal).toBeNull();
    expect(recorded.notes).toHaveLength(0);
    expect(recorded.sends).toHaveLength(0);
  });

  it("o prompt explica os dois escopos quando há grupo da supervisão", () => {
    const config = configWithForward();
    const tools = buildToolDefinitions(config, { hasKnowledge: false, canLookupCompany: false, tagNames: [], collectFieldKeys: [], canForward: true });
    const transfer = tools.find((tool) => tool.name === "transfer_to_human");
    expect(JSON.stringify(transfer?.parameters)).toContain("conversation");
  });
});
