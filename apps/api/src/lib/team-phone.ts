import type { PrismaClient } from "@azvchat/database";
import { brazilPhoneVariants, normalizeBrazilPhone } from "@azvchat/shared";
import { AppError } from "./errors.js";

/**
 * WhatsApp pessoal da equipe: quem é do escritório quando a mensagem chega do
 * celular de alguém, e não pelo AZVCHAT.
 *
 * O problema que isto resolve: no grupo do cliente, a pessoa da equipe que
 * responde pelo próprio celular aparece no WhatsApp exatamente como mais um
 * participante. A mensagem entra como RECEBIDA, igual à do cliente, e a IA
 * tratava a resposta da atendente como pergunta do cliente e seguia falando
 * por cima dela. Só a resposta enviada pelo AZVCHAT fazia a IA parar.
 *
 * O telefone é comparado pelas DUAS formas do celular (com e sem o nono
 * dígito, `brazilPhoneVariants`), porque conta antiga continua endereçada
 * pelo número de 8 dígitos e o que chega na mensagem nem sempre é o que a
 * pessoa digitou no cadastro. Só usuário ATIVO conta: quem saiu do escritório
 * e continua no grupo volta a ser tratado como qualquer participante.
 */

export interface TeamMember {
  id: string;
  name: string;
}

/**
 * Normaliza o que veio da tela para gravar ("55" + DDD + número). Vazio vira
 * nulo (limpar o campo é decisão). Número que não é celular nem fixo
 * brasileiro é recusado: gravar torto faria a comparação nunca bater, e a IA
 * continuaria falando por cima sem ninguém entender por quê.
 */
export function normalizeTeamPhoneInput(raw: string | null | undefined): string | null {
  if (raw == null || raw.replace(/\D/g, "") === "") return null;
  const normalized = normalizeBrazilPhone(raw);
  if (!normalized.ok) {
    throw new AppError("WhatsApp pessoal inválido. Use DDD e número, como (21) 99999-8888.", 400, "invalid_whatsapp_phone");
  }
  return normalized.phone;
}

/** As formas do número que o WhatsApp pode usar para a mesma conta. */
function phoneCandidates(phone: string): string[] {
  const normalized = normalizeBrazilPhone(phone);
  return normalized.ok ? brazilPhoneVariants(normalized.phone) : [];
}

/**
 * Recusa cadastrar o mesmo WhatsApp em duas pessoas da organização: a
 * mensagem precisa apontar para UM atendente, senão o histórico diria que
 * a conversa foi assumida por quem não escreveu nada.
 */
export async function assertTeamPhoneAvailable(
  prisma: PrismaClient,
  organizationId: string,
  phone: string | null,
  exceptUserId?: string,
): Promise<void> {
  if (!phone) return;
  const owner = await prisma.user.findFirst({
    where: {
      organizationId,
      whatsappPhone: { in: phoneCandidates(phone) },
      ...(exceptUserId ? { id: { not: exceptUserId } } : {}),
    },
    select: { name: true },
  });
  if (owner) {
    throw new AppError(`Este WhatsApp já está no cadastro de ${owner.name}`, 409, "whatsapp_phone_taken");
  }
}

/**
 * A pessoa da equipe dona deste telefone, ou nulo. Aceita o telefone como a
 * mensagem trouxe (com ou sem 55, com ou sem pontuação) e também o JID de
 * telefone ("...@s.whatsapp.net"); LID nunca é telefone e nunca casa.
 */
export async function findTeamMemberByPhone(
  prisma: PrismaClient,
  organizationId: string,
  phone: string | null | undefined,
): Promise<TeamMember | null> {
  if (!phone || phone.includes("@lid")) return null;
  const candidates = phoneCandidates(phone.split("@")[0] ?? "");
  if (candidates.length === 0) return null;
  return prisma.user.findFirst({
    where: { organizationId, status: "active", whatsappPhone: { in: candidates } },
    select: { id: true, name: true },
  });
}
