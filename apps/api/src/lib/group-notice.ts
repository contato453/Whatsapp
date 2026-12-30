import type { Prisma, PrismaClient } from "@azvchat/database";
import { RealtimeEvents } from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import type { Logger } from "pino";
import type { Server } from "socket.io";
import { conversationAudience } from "../realtime/socket.js";
import { buildPreview } from "../services/message-ingest.js";
import { conversationInclude } from "./conversation-events.js";
import { resolveConversationPersonName } from "./person-profile.js";
import { serializeConversation, serializeMessage } from "./serialize.js";

/**
 * AVISO INTERNO NUM GRUPO DA EQUIPE, pelo WhatsApp.
 *
 * Fonte única dos envios automáticos para dentro: o resumo da IA para a
 * supervisão, os relatórios de reclamação e os PDFs que um sistema externo
 * entrega (`modules/integrations/group-document.ts`). Sai pelo número DO GRUPO escolhido
 * e fica gravado como mensagem de saída daquela conversa. Lança quando falha:
 * quem chama decide se engole (supervisão) ou tenta de novo (relatório).
 */
export interface GroupNoticeDeps {
  prisma: PrismaClient;
  io: Server;
  logger: Logger;
  provider: WhatsAppProvider;
}

/** O WhatsApp recusou ou não confirmou: é o único caso em que se tenta de novo. */
export class GroupNoticeNotSentError extends Error {}

/** Arquivo que vai junto. O texto do aviso vira a legenda dele. */
export interface GroupNoticeDocument {
  data: Buffer;
  filename: string;
  mimeType: string;
  /** Chave do storage, para a Inbox abrir o arquivo. */
  mediaUrl: string;
}

export async function postGroupNotice(
  deps: GroupNoticeDeps,
  input: {
    organizationId: string;
    target: { id: string; whatsappInstanceId: string; externalChatId: string };
    text: string;
    senderName: string;
    metadata: Prisma.InputJsonValue;
    document?: GroupNoticeDocument;
  },
): Promise<{ messageId: string }> {
  const { prisma } = deps;
  const { target, document } = input;
  const type = document ? "document" : "text";
  // Documento sem legenda guarda nulo, como a mídia que sai pelo composer.
  const content = document ? input.text || null : input.text;
  const sending = document
    ? deps.provider.sendMedia(target.whatsappInstanceId, target.externalChatId, {
        type: "document",
        data: document.data,
        mimeType: document.mimeType,
        filename: document.filename,
        ...(input.text ? { caption: input.text } : {}),
      })
    : deps.provider.sendText(target.whatsappInstanceId, target.externalChatId, input.text);
  const result = await sending.catch((err: unknown) => {
    // A causa vai junto: quem não pode repetir precisa saber se saiu ou não.
    throw new GroupNoticeNotSentError(String(err), { cause: err });
  });
  const message = await prisma.message.create({
    data: {
      organizationId: input.organizationId,
      conversationId: target.id,
      externalMessageId: result.externalMessageId,
      direction: "outbound",
      type,
      content,
      ...(document
        ? { mediaUrl: document.mediaUrl, mimeType: document.mimeType, filename: document.filename }
        : {}),
      senderName: input.senderName,
      timestamp: result.timestamp,
      status: "sent",
      metadata: input.metadata,
    },
  });
  await prisma.conversation.update({
    where: { id: target.id },
    data: { lastMessageAt: result.timestamp, lastMessagePreview: buildPreview({ type, content }) },
  });
  const full = await prisma.conversation.findUnique({ where: { id: target.id }, include: conversationInclude });
  if (full) {
    const personName = await resolveConversationPersonName(prisma, input.organizationId, full);
    const room = conversationAudience(input.organizationId, full);
    deps.io.to(room).emit(RealtimeEvents.MessageNew, {
      conversation: serializeConversation(full, personName),
      message: serializeMessage(message),
    });
    deps.io.to(room).emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
  }
  return { messageId: message.id };
}
