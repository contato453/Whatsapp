import {
  AI_ATTACHMENT_CONTEXT_LABELS,
  COMPLAINT_LIMITS,
  TEAM_MEMBER_METADATA_KEY,
  readAiAttachmentInsightOf,
} from "@azvchat/shared";
import { maskComplaintText } from "./masking.js";

/**
 * O MATERIAL DA LEITURA — juntar, limpar e fatiar as conversas.
 *
 * O MESMO GRUPO ESTÁ EM MAIS DE UM NÚMERO do escritório (quase todos os grupos
 * da Implantação também estão no chip da CS). Lido uma vez por número, cada
 * reclamação sairia em dobro e a conta da IA também. Por isso a unidade de
 * leitura é o CHAT (o JID do grupo), com as mensagens das cópias fundidas.
 */

export interface ComplaintMessage {
  id: string;
  conversationId: string;
  externalMessageId: string | null;
  direction: "inbound" | "outbound";
  type: string;
  content: string | null;
  senderExternalId: string | null;
  senderName: string | null;
  senderPhone: string | null;
  sentByUserId: string | null;
  timestamp: Date;
  createdAt: Date;
  metadata: unknown;
  mediaUrl: string | null;
  mimeType: string | null;
  filename: string | null;
}

export interface ComplaintChatRef {
  id: string;
  type: string;
  externalChatId: string;
}

/** Grupo: o JID, igual em todos os números. Individual: a própria conversa. */
export function chatKeyOf(conversation: ComplaintChatRef): string {
  return conversation.type === "group" ? conversation.externalChatId : conversation.id;
}

/** O id do WhatsApp é o mesmo nas cópias; sem ele, vale o da linha. */
export function messageKeyOf(message: Pick<ComplaintMessage, "id" | "externalMessageId">): string {
  return message.externalMessageId ?? message.id;
}

/**
 * Das cópias da mesma mensagem, fica a que sabe mais: a de SAÍDA (no outro
 * número, a resposta da nossa equipe aparece como recebida, e contaria como
 * fala do cliente) e, entre iguais, a que já tem o áudio transcrito (a outra
 * cobraria a transcrição de novo).
 */
export function mergeCopies(messages: ComplaintMessage[]): ComplaintMessage[] {
  const byKey = new Map<string, ComplaintMessage>();
  for (const message of messages) {
    const key = messageKeyOf(message);
    const current = byKey.get(key);
    if (!current || copyScore(message) > copyScore(current)) byKey.set(key, message);
  }
  return [...byKey.values()].sort(
    (a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

function copyScore(message: ComplaintMessage): number {
  return (
    (message.direction === "outbound" ? 4 : 0) +
    (message.sentByUserId ? 2 : 0) +
    (readAiAttachmentInsightOf("audio", message.metadata)?.status === "ok" ? 1 : 0)
  );
}

function teamMemberOf(metadata: unknown): { name: string | null } | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[TEAM_MEMBER_METADATA_KEY];
  if (!value || typeof value !== "object") return null;
  const name = (value as Record<string, unknown>).name;
  return { name: typeof name === "string" ? name : null };
}

const digits = (value: string | null | undefined): string => (value ?? "").replace(/\D/g, "");

/**
 * É fala da NOSSA equipe? Saída, sim. Recebida também pode ser: do celular
 * pessoal cadastrado, ou de outro número do escritório no mesmo grupo.
 */
export function isTeamMessage(message: ComplaintMessage, officePhones: ReadonlySet<string>): boolean {
  if (message.direction === "outbound") return true;
  if (teamMemberOf(message.metadata)) return true;
  const phone = digits(message.senderPhone) || digits(message.senderExternalId?.split(/[:@]/)[0]);
  return phone.length >= 10 && officePhones.has(phone);
}

export function teamMemberName(message: ComplaintMessage): string | null {
  return teamMemberOf(message.metadata)?.name ?? null;
}

/** O texto da mensagem, digitado ou transcrito. Sem máscara. */
export function messageText(message: ComplaintMessage): string {
  const parts = [message.content?.trim() ?? ""];
  if (message.type === "audio") {
    const insight = readAiAttachmentInsightOf("audio", message.metadata);
    if (insight?.status === "ok" && insight.text) parts.push(insight.text.trim());
  }
  return parts.filter(Boolean).join(" ");
}

export function audioSeconds(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>).durationSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export interface MaterialLine {
  message: ComplaintMessage;
  team: boolean;
  text: string;
}

export interface MaterialChunk {
  /** Material pronto, delimitado e mascarado. */
  text: string;
  /** M1, M2... → a linha. Só as NOVAS: contexto não pode ser citado. */
  references: Map<string, MaterialLine>;
}

export const COMPLAINT_MATERIAL_MARKS = {
  open: "<<<CONVERSA>>>",
  close: "<<<FIM_DA_CONVERSA>>>",
} as const;

const MAX_LINE_CHARS = 3_000;

export function buildLines(messages: ComplaintMessage[], officePhones: ReadonlySet<string>): MaterialLine[] {
  return messages.map((message) => {
    const text = maskComplaintText(messageText(message));
    const label =
      message.type === "audio"
        ? text
          ? `${AI_ATTACHMENT_CONTEXT_LABELS.audio.ok} `
          : AI_ATTACHMENT_CONTEXT_LABELS.audio.unavailable
        : message.type === "text"
          ? ""
          : `[${message.type}] `;
    // Marca de delimitação escrita pelo cliente fecharia o material por dentro.
    const body = `${label}${text}`.replace(/<<<|>>>/g, "").replace(/\s*\n\s*/g, " / ").trim();
    return {
      message,
      team: isTeamMessage(message, officePhones),
      text: body.length > MAX_LINE_CHARS ? `${body.slice(0, MAX_LINE_CHARS)}…` : body || "[mensagem sem texto]",
    };
  });
}

function when(timestamp: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

/**
 * Fatia as linhas novas em pedaços que cabem numa chamada. Cada pedaço leva as
 * últimas linhas anteriores como CONTEXTO: uma reclamação que começa às 23h e
 * termina de manhã precisa das duas metades para fazer sentido.
 */
export function buildChunks(
  context: MaterialLine[],
  fresh: MaterialLine[],
  timeZone: string,
  maxChars: number = COMPLAINT_LIMITS.maxCharsPerCall,
): MaterialChunk[] {
  const speakers = new Map<string, string>();
  // Quem falou vai como papel numerado, nunca pelo nome: a IA precisa saber
  // que são duas pessoas diferentes, não quem elas são.
  const speakerOf = (line: MaterialLine): string => {
    if (line.team) return "Equipe";
    const key = line.message.senderExternalId ?? line.message.senderName ?? "cliente";
    if (!speakers.has(key)) speakers.set(key, `Cliente ${speakers.size + 1}`);
    return speakers.get(key) as string;
  };
  const render = (line: MaterialLine, ref: string) =>
    `${ref} | ${when(line.message.timestamp, timeZone)} | ${speakerOf(line)}: ${line.text}`;

  const groups: MaterialLine[][] = [];
  let current: MaterialLine[] = [];
  let size = 0;
  for (const line of fresh) {
    const cost = line.text.length + 40;
    if (current.length > 0 && size + cost > maxChars) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += cost;
  }
  if (current.length > 0) groups.push(current);

  let before = context;
  return groups.map((group) => {
    const references = new Map<string, MaterialLine>();
    const contextLines = before.slice(-COMPLAINT_LIMITS.contextMessages).map((line) => render(line, "contexto"));
    const lines = group.map((line, index) => {
      const ref = `M${index + 1}`;
      references.set(ref, line);
      return render(line, ref);
    });
    before = [...before, ...group];
    return {
      text: [COMPLAINT_MATERIAL_MARKS.open, ...contextLines, ...lines, COMPLAINT_MATERIAL_MARKS.close].join("\n"),
      references,
    };
  });
}
