import type { PrismaClient } from "@azvchat/database";
import type { BroadcastMediaType } from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import type { MediaStorage } from "./media-storage.js";
import { VOICE_NOTE_ENABLED } from "./outbound-audio.js";
import { buildPreview } from "../services/message-ingest.js";

/**
 * O ENVIO DE UM CONTATO DO DISPARO — texto, anexo ou os dois.
 *
 * Fonte única para o motor (`services/broadcast-worker.ts`) e para o "mandar
 * teste" da tela: se os dois montassem o envio cada um do seu jeito, o teste
 * deixaria de provar o que a campanha vai mandar, que é a única razão de ele
 * existir.
 *
 * Imagem: UMA mensagem, com o texto de legenda. Voz: o texto primeiro, em
 * mensagem própria, e a voz logo depois — o WhatsApp não aceita legenda em
 * áudio, e gravar a legenda aqui mostraria na Inbox um texto que o cliente
 * nunca recebeu (a mesma regra da mídia da resposta rápida).
 *
 * O arquivo já vem CONVERTIDO do upload (ver a rota de mídia da campanha): o
 * envio só lê do storage. Converter aqui pagaria um ffmpeg por contato.
 */

export interface BroadcastMediaRef {
  type: BroadcastMediaType;
  /** Chave do storage. */
  url: string;
  mimeType: string | null;
  filename: string | null;
  seconds: number | null;
}

/** O anexo de uma linha de campanha; nulo = campanha só de texto. */
export function campaignMedia(row: {
  mediaType?: string | null;
  mediaUrl?: string | null;
  mediaMimeType?: string | null;
  mediaFilename?: string | null;
  mediaSeconds?: number | null;
}): BroadcastMediaRef | null {
  const type = row.mediaType;
  if (!row.mediaUrl || (type !== "image" && type !== "audio")) return null;
  return {
    type,
    url: row.mediaUrl,
    mimeType: row.mediaMimeType ?? null,
    filename: row.mediaFilename ?? null,
    seconds: row.mediaSeconds ?? null,
  };
}

/**
 * Os textos que a campanha pode sortear: a principal e as variações, SÓ as
 * que têm conteúdo. Com anexo a principal pode ficar em branco, e sortear o
 * vazio mandaria a imagem sem legenda para parte da lista enquanto a tela
 * promete o texto de legenda. Lista vazia = campanha sem texto nenhum.
 */
export function campaignTextOptions(message: string, variants: string[]): string[] {
  return [message, ...variants].filter((texto) => texto.trim().length > 0);
}

/** Rótulo gravado na entrega quando a campanha não tem texto, só o anexo. */
const CONTENT_WITHOUT_TEXT: Record<BroadcastMediaType, string> = {
  image: "[Imagem]",
  audio: "[Mensagem de voz]",
};

/**
 * Parte do envio saiu e outra falhou (o texto foi, a voz não). Quem chama
 * NÃO pode retentar: o cliente já recebeu o texto, e tentar de novo o faria
 * receber duas, três vezes — exatamente o tipo de repetição que vira
 * denúncia. A entrega vira falha definitiva, com o que saiu registrado.
 */
export class BroadcastPartialSendError extends Error {
  constructor(
    message: string,
    readonly sentMessageIds: string[],
  ) {
    super(message);
    this.name = "BroadcastPartialSendError";
  }
}

export interface BroadcastSendResult {
  /** As mensagens gravadas, na ordem em que saíram. */
  messageIds: string[];
  /** Horário da última parte enviada — vira o `lastMessageAt` da conversa. */
  timestamp: Date;
  /** Prévia da conversa (a da última parte). */
  preview: string;
  /** O que fica congelado na entrega: o texto, ou o rótulo do anexo. */
  content: string;
}

export async function sendBroadcastContent(
  ctx: { prisma: PrismaClient; provider: WhatsAppProvider; storage: MediaStorage },
  args: {
    organizationId: string;
    conversationId: string;
    instanceId: string;
    jid: string;
    text: string;
    media: BroadcastMediaRef | null;
    senderName: string;
    sentByUserId: string | null;
    metadata: Record<string, unknown>;
  },
): Promise<BroadcastSendResult> {
  const text = args.text.trim();
  const media = args.media;
  const messageIds: string[] = [];
  let timestamp = new Date();
  let preview = "";

  async function gravar(data: {
    externalMessageId: string;
    timestamp: Date;
    type: "text" | BroadcastMediaType;
    content: string | null;
  }): Promise<void> {
    const message = await ctx.prisma.message.create({
      data: {
        organizationId: args.organizationId,
        conversationId: args.conversationId,
        externalMessageId: data.externalMessageId,
        direction: "outbound",
        type: data.type,
        content: data.content,
        ...(data.type !== "text" && media
          ? { mediaUrl: media.url, mimeType: media.mimeType, filename: media.filename }
          : {}),
        senderName: args.senderName,
        timestamp: data.timestamp,
        status: "sent",
        sentByUserId: args.sentByUserId,
        metadata: {
          ...args.metadata,
          ...(data.type === "audio" && media?.seconds ? { durationSeconds: media.seconds } : {}),
        },
      },
    });
    messageIds.push(message.id);
    timestamp = data.timestamp;
    preview = buildPreview({ type: data.type, content: data.content });
  }

  // QUALQUER falha depois de uma parte ter saído vira envio pela metade —
  // inclusive a de GRAVAR a mensagem no banco depois de o provider já ter
  // entregado. Tratada como falha comum, ela voltaria a entrega para a fila
  // e a próxima volta mandaria o mesmo texto de novo para o cliente.
  let enviouAlgo = false;
  async function enviarTexto(): Promise<void> {
    const resultado = await ctx.provider.sendText(args.instanceId, args.jid, text);
    enviouAlgo = true;
    await gravar({ ...resultado, type: "text", content: text });
  }

  try {
    // Só texto: o caminho de sempre.
    if (!media) {
      await enviarTexto();
      return { messageIds, timestamp, preview, content: text };
    }

    const data = await ctx.storage.read(media.url);
    const mimeType = media.mimeType ?? "application/octet-stream";

    if (media.type === "image") {
      const resultado = await ctx.provider.sendMedia(args.instanceId, args.jid, {
        data,
        mimeType,
        ...(media.filename ? { filename: media.filename } : {}),
        // Texto vazio não vira legenda vazia: sai a foto sozinha.
        ...(text ? { caption: text } : {}),
        type: "image",
      });
      enviouAlgo = true;
      await gravar({ ...resultado, type: "image", content: text || null });
      return { messageIds, timestamp, preview, content: text || CONTENT_WITHOUT_TEXT.image };
    }

    // Voz: texto antes (quando há), a voz depois.
    if (text) await enviarTexto();
    const resultado = await ctx.provider.sendMedia(args.instanceId, args.jid, {
      data,
      mimeType,
      type: "audio",
      asVoiceNote: VOICE_NOTE_ENABLED,
      ...(media.seconds ? { seconds: media.seconds } : {}),
    });
    enviouAlgo = true;
    await gravar({ ...resultado, type: "audio", content: null });
  } catch (err) {
    if (enviouAlgo) {
      const motivo = err instanceof Error ? err.message : "falha desconhecida";
      throw new BroadcastPartialSendError(
        media?.type === "audio" && messageIds.length > 0
          ? `O texto foi enviado, mas a mensagem de voz falhou (${motivo}). Não será reenviado para não repetir o texto.`
          : `A mensagem foi entregue ao WhatsApp, mas não foi registrada (${motivo}). Não será reenviada para não chegar duas vezes.`,
        messageIds,
      );
    }
    throw err;
  }
  return { messageIds, timestamp, preview, content: text || CONTENT_WITHOUT_TEXT.audio };
}
