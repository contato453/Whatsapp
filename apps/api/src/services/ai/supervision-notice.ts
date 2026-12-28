import type { PrismaClient } from "@azvchat/database";
import { AI_MESSAGE_ORIGIN } from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import type { Logger } from "pino";
import type { Server } from "socket.io";
import { postGroupNotice } from "../../lib/group-notice.js";

/**
 * O AVISO À SUPERVISÃO: o resumo que a IA manda, pelo WhatsApp, num grupo da
 * equipe (no escritório, o "Portal Azevedo", pelo número "IA de Lincoln"),
 * quando passa uma solicitação do cliente ou transfere o atendimento.
 *
 * Existe porque a nota interna sozinha não avisa ninguém: ela fica no painel
 * da conversa, e só quem abre a conversa a vê. Pedido do Lincoln (22/12/2026),
 * enquanto a solicitação não entra na Central de Solicitações do Portal.
 *
 * Regras:
 * - o grupo é escolhido na configuração do agente e precisa ser um GRUPO desta
 *   organização (a rota de gravação confere, e esta função confere de novo,
 *   porque o grupo pode ter sido excluído ou mudado depois);
 * - pode ser de outro número: o aviso sai pelo número DO GRUPO, não pelo da
 *   conversa do cliente;
 * - nunca lança: avisar é acessório, e o atendimento do cliente não pode cair
 *   porque o grupo da supervisão está fora do ar.
 */

export interface SupervisionNoticeDeps {
  prisma: PrismaClient;
  io: Server;
  logger: Logger;
  provider?: WhatsAppProvider;
}

export type SupervisionNoticeResult = "sent" | "no_target" | "failed";

export interface SupervisionNoticeInput {
  /** `pending_return`: o retorno do mesmo dia saiu e ninguém da equipe respondeu ainda. */
  kind: "request" | "transfer" | "pending_return";
  agentName: string;
  /** Nome exibido da conversa do cliente (o grupo do cliente, no caso da CS). */
  conversationTitle: string;
  instanceName: string | null;
  /** Quem pediu, quando a IA sabe (no grupo, quem escreveu). */
  requester: string | null;
  /** Solicitação: o que o cliente quer. Transferência: a necessidade. */
  request: string;
  /** Detalhes, o que já mandou, prazo citado. */
  details: string | null;
  /** Só na transferência. */
  reason?: string | null;
  /** Endereço da conversa no AZVCHAT, quando a API sabe o domínio da tela. */
  link: string | null;
}

/** Corta texto do modelo que veio grande demais para uma mensagem de aviso. */
function clip(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * O texto do aviso. Curto, com o pedido em destaque: quem lê está no celular
 * e precisa saber em uma olhada de qual cliente é e o que fazer. Cada campo
 * vai com o rótulo em negrito e uma linha em branco entre eles, a pedido do
 * escritório (22/12/2026): com tudo colado, o pedido some no meio do bloco.
 */
export function buildSupervisionNotice(input: SupervisionNoticeInput): string {
  const lines: string[] = [];
  const field = (label: string, value: string) => lines.push(`*${label}:* ${value}`);
  const title =
    input.kind === "request"
      ? "*Solicitação de cliente*"
      : input.kind === "pending_return"
        ? "*Cliente ainda sem retorno*"
        : "*Atendimento passado para a equipe*";
  lines.push(title);
  field("Conversa", `${input.conversationTitle}${input.instanceName ? ` (${input.instanceName})` : ""}`);
  if (input.requester?.trim()) field("Quem pediu", clip(input.requester, 80));
  field(input.kind === "transfer" ? "Necessidade" : "Pedido", clip(input.request, 600) || "não informado");
  if (input.details?.trim()) field("Detalhes", clip(input.details, 1000));
  if (input.kind === "transfer" && input.reason?.trim()) field("Motivo", clip(input.reason, 300));
  field("Registrado por", input.agentName);
  if (input.link) lines.push(`Abrir no AZVCHAT: ${input.link}`);
  return lines.join("\n\n");
}

/** Endereço da conversa na tela, a partir do primeiro domínio configurado em WEB_ORIGIN. */
export function conversationLink(webOrigin: string | null | undefined, conversationId: string): string | null {
  if (!webOrigin) return null;
  const origin = webOrigin.split(",")[0]?.trim().replace(/\/+$/, "");
  if (!origin || !/^https?:\/\//.test(origin)) return null;
  return `${origin}/inbox/${conversationId}`;
}

/**
 * Manda o aviso no grupo da supervisão e grava a mensagem como saída daquele
 * grupo (aparece na Inbox de quem enxerga o grupo, como qualquer outra).
 */
export async function sendSupervisionNotice(
  deps: SupervisionNoticeDeps,
  input: { organizationId: string; targetConversationId: string | null; text: string; agentId: string; agentName: string },
): Promise<SupervisionNoticeResult> {
  const { prisma, logger } = deps;
  if (!input.targetConversationId) return "no_target";
  try {
    const target = await prisma.conversation.findFirst({
      where: { id: input.targetConversationId, organizationId: input.organizationId, type: "group" },
      select: { id: true, whatsappInstanceId: true, externalChatId: true },
    });
    if (!target) {
      logger.warn({ event: "ai_supervision_notice_target_missing", conversationId: input.targetConversationId });
      return "no_target";
    }
    if (!deps.provider) return "failed";
    const message = await postGroupNotice(
      { prisma, io: deps.io, logger, provider: deps.provider },
      {
        organizationId: input.organizationId,
        target,
        text: input.text,
        senderName: input.agentName,
        metadata: { origem: AI_MESSAGE_ORIGIN, aiAgentId: input.agentId, aiAgentName: input.agentName, aiSupervisionNotice: true },
      },
    );
    logger.info({ event: "ai_supervision_notice_sent", conversationId: target.id, messageId: message.messageId });
    return "sent";
  } catch (err) {
    logger.warn({ event: "ai_supervision_notice_failed", conversationId: input.targetConversationId, error: String(err) });
    return "failed";
  }
}
