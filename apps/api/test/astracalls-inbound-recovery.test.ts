import { beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@azvchat/database";
import type { Logger } from "pino";
import {
  HISTORICAL_MESSAGE_METADATA_KEY,
  messageSideEffectsAllowed,
  readMessageVersions,
} from "@azvchat/shared";
import type { NormalizedMessage } from "@azvchat/shared";
import { MessageIngestService } from "../src/services/message-ingest.js";
import type { MediaStorage } from "../src/lib/media-storage.js";
import { rolePermissionStub } from "./helpers/permissions.js";

/**
 * O webhook e o verificador podem entregar a mesma mensagem. Ela só pode
 * virar uma linha, e automação/saudação/IA/follow-up só podem disparar na
 * primeira vez — nunca na duplicata e nunca na importação histórica.
 */

const INSTANCE_ID = "30251367-1111-4111-8111-111111111111";
const CHAT_ID = "5511999990000@s.whatsapp.net";

function mensagem(partial: Partial<NormalizedMessage> & Pick<NormalizedMessage, "externalMessageId" | "content" | "timestamp">): NormalizedMessage {
  return {
    instanceId: INSTANCE_ID,
    externalChatId: CHAT_ID,
    chatType: "individual",
    chatName: null,
    direction: "inbound",
    type: "text",
    senderExternalId: CHAT_ID,
    senderName: "Cliente",
    senderPhone: "5511999990000",
    quotedExternalMessageId: null,
    mentionedExternalIds: [],
    media: null,
    ...partial,
  };
}

function buildHarness(existing?: Record<string, unknown>) {
  let conversation: Record<string, unknown> | null = existing ?? null;
  const messages = new Map<string, Record<string, unknown>>();
  const updates: Array<Record<string, unknown>> = [];

  const prisma = {
    rolePermission: rolePermissionStub,
    conversation: {
      findUnique: async () => conversation,
      findUniqueOrThrow: async () => {
        if (!conversation) throw new Error("conversa não encontrada");
        return conversation;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        conversation = {
          id: "conv-1",
          assignedUserId: "user-1",
          assignedToAll: false,
          archivedAt: null,
          lastMessageAt: null,
          status: "open",
          title: "Cliente",
          externalChatId: CHAT_ID,
          whatsappInstanceId: INSTANCE_ID,
          type: "individual",
          ...data,
        };
        return conversation;
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        conversation = { ...(conversation ?? {}), ...data };
        return conversation;
      },
      findMany: async () => [],
    },
    whatsAppInstance: {
      findUnique: async () => ({ departmentId: null, defaultAssigneeId: null, isBackup: false }),
    },
    message: {
      findUnique: async ({ where }: { where: { conversationId_externalMessageId: { externalMessageId: string } } }) =>
        messages.get(where.conversationId_externalMessageId.externalMessageId) ?? null,
      findUniqueOrThrow: async ({
        where,
      }: {
        where: { conversationId_externalMessageId: { externalMessageId: string } };
      }) => {
        const row = messages.get(where.conversationId_externalMessageId.externalMessageId);
        if (!row) throw new Error("mensagem não encontrada");
        return row;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = data.externalMessageId as string;
        if (messages.has(id)) {
          const err = new Error("Unique constraint failed") as Error & { code: string };
          err.code = "P2002";
          throw err;
        }
        const row = { id: `msg-${messages.size + 1}`, ...data };
        messages.set(id, row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        for (const [key, row] of messages) {
          if (row.id === where.id) {
            const next = { ...row, ...data };
            messages.set(key, next);
            return next;
          }
        }
        throw new Error("mensagem não encontrada");
      },
      findFirst: async () => null,
    },
    user: { findFirst: async () => null },
    groupParticipant: { findFirst: async () => null },
  } as unknown as PrismaClient;

  const storage = { save: async () => "midia" } as unknown as MediaStorage;
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as Logger;
  return {
    service: new MessageIngestService(prisma, storage, logger),
    updates,
    messages,
    conversation: () => conversation,
  };
}

describe("recuperação sem duplicar e sem automação em dobro", () => {
  let efeitos: string[];

  beforeEach(() => {
    efeitos = [];
  });

  function dispararia(message: NormalizedMessage, isNewMessage: boolean): void {
    if (messageSideEffectsAllowed(message, isNewMessage)) efeitos.push(message.externalMessageId);
  }

  it("a mesma mensagem pelo verificador e depois pelo webhook dispara uma vez só", async () => {
    const { service, messages } = buildHarness();
    const agora = new Date("2026-12-14T14:58:00.000Z");
    const aoVivo = mensagem({
      externalMessageId: "MSG-CLIENTE",
      content: "oi, preciso de ajuda",
      timestamp: agora,
      historical: false,
    });

    const primeira = await service.ingest(aoVivo, { organizationId: "org-1" });
    dispararia(aoVivo, primeira?.isNewMessage === true);

    const peloWebhook = mensagem({
      externalMessageId: "MSG-CLIENTE",
      content: "oi, preciso de ajuda",
      timestamp: agora,
    });
    const segunda = await service.ingest(peloWebhook, { organizationId: "org-1" });
    dispararia(peloWebhook, segunda?.isNewMessage === true);

    expect(primeira?.isNewMessage).toBe(true);
    expect(segunda?.isNewMessage).toBe(false);
    expect(messages.size).toBe(1);
    expect(efeitos).toEqual(["MSG-CLIENTE"]);
  });

  it("importação histórica não dispara automação nem reabre conversa concluída", async () => {
    const maisNova = new Date("2026-12-14T10:00:00.000Z");
    const { service, updates, messages, conversation } = buildHarness({
      id: "conv-1",
      assignedUserId: "user-1",
      assignedToAll: false,
      archivedAt: null,
      lastMessageAt: new Date("2026-12-10T10:00:00.000Z"),
      status: "resolved",
      title: "Cliente",
      externalChatId: CHAT_ID,
      whatsappInstanceId: INSTANCE_ID,
      type: "individual",
    });

    const historica = mensagem({
      externalMessageId: "MSG-ANTIGA",
      content: "mensagem do período sem receber",
      timestamp: maisNova,
      historical: true,
      direction: "inbound",
    });
    const gravada = await service.ingest(historica, { organizationId: "org-1" });
    dispararia(historica, gravada?.isNewMessage === true);

    const saida = mensagem({
      externalMessageId: "MSG-NOSSA",
      content: "já respondemos pelo celular",
      timestamp: new Date(maisNova.getTime() + 1000),
      historical: true,
      direction: "outbound",
    });
    const gravadaSaida = await service.ingest(saida, { organizationId: "org-1" });
    dispararia(saida, gravadaSaida?.isNewMessage === true);

    expect(gravada?.isNewMessage).toBe(true);
    expect(efeitos).toEqual([]);
    expect(conversation()?.status).toBe("resolved");
    expect(updates.some((update) => update.status === "open")).toBe(false);
    expect(messages.size).toBe(2);
    const meta = messages.get("MSG-ANTIGA")?.metadata as Record<string, unknown>;
    expect(meta[HISTORICAL_MESSAGE_METADATA_KEY]).toBe(true);
    expect(messages.get("MSG-NOSSA")?.direction).toBe("outbound");
  });
});

describe("edição do cliente sobrevive à releitura das mensagens guardadas", () => {
  // Relato de 16/12/2026: o cliente editou "Teste", a Inbox mostrou o texto
  // novo e, minutos depois, a bolha voltou para "Teste" com a marca
  // "editada". O verificador relê as mensagens guardadas no AstraCalls, e lá
  // a mensagem continua com o texto ORIGINAL. A reentrega era aplicada como
  // edição e desfazia a do cliente.
  it("reler a original com o texto antigo não desfaz a edição", async () => {
    const { service, messages } = buildHarness();
    const enviadaEm = new Date("2026-12-16T18:20:00.000Z");
    const original = mensagem({ externalMessageId: "MSG-EDITADA", content: "Teste", timestamp: enviadaEm });
    await service.ingest(original, { organizationId: "org-1" });

    const editada = await service.applyEdit({
      instanceId: INSTANCE_ID,
      externalChatId: CHAT_ID,
      targetExternalMessageId: "MSG-EDITADA",
      newContent: "Teste editado",
      editedAt: new Date("2026-12-16T18:26:00.000Z"),
    });
    expect(editada).not.toBeNull();

    const relida = mensagem({
      externalMessageId: "MSG-EDITADA",
      content: "Teste",
      timestamp: enviadaEm,
      historical: true,
    });
    const resultado = await service.ingest(relida, { organizationId: "org-1" });

    expect(resultado?.edited).toBeUndefined();
    const row = messages.get("MSG-EDITADA");
    expect(row?.content).toBe("Teste editado");
    expect(readMessageVersions(row?.metadata).map((version) => version.content)).toEqual(["Teste"]);
  });

  it("reentrega com texto NOVO continua valendo como edição", async () => {
    // É o reenvio pedido ao servidor quando a edição cifrada não abre: o
    // WhatsApp devolve a mensagem no estado atual, e esse caminho segue vivo.
    const { service, messages } = buildHarness();
    const enviadaEm = new Date("2026-12-16T18:20:00.000Z");
    await service.ingest(
      mensagem({ externalMessageId: "MSG-REENVIO", content: "Teste", timestamp: enviadaEm }),
      { organizationId: "org-1" },
    );

    const resultado = await service.ingest(
      mensagem({ externalMessageId: "MSG-REENVIO", content: "Teste corrigido", timestamp: enviadaEm }),
      { organizationId: "org-1" },
    );

    expect(resultado?.edited).toBe(true);
    expect(messages.get("MSG-REENVIO")?.content).toBe("Teste corrigido");
  });
});
