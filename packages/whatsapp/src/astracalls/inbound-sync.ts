/**
 * Regras puras da recuperação de mensagens do AstraCalls.
 *
 * O webhook é o caminho ao vivo. Quando ele não entrega (URL sem segredo,
 * sessão nova sem webhook, circuit breaker, limite de taxa), as mensagens
 * continuam no banco do AstraCalls. Estas funções decidem o que buscar e o
 * que tratar como histórico — sem rede e sem banco, para o teste travar a
 * regra.
 */

export interface AstraSessionPick {
  id: string;
  name?: string;
  state?: string;
  paired?: boolean;
}

/** Nome com que o AZVCHAT cria a sessão. Os 8 primeiros do uuid bastam para achar a conta depois de um "Novo QR Code" que trocou o sid. */
export function sessionNameForInstance(instanceId: string): string {
  return `azvchat-${instanceId.slice(0, 8)}`;
}

function isUsable(session: AstraSessionPick): boolean {
  return session.paired === true && session.state === "open";
}

/**
 * Escolhe o sid que realmente está pareado.
 *
 * O mapa local pode apontar para a sessão apagada no "Novo QR Code" enquanto
 * a sessão nova (mesmo nome) é a que está aberta. Só troca quando a atual
 * sumiu da lista ou não está utilizável e existe outra, com o nome desta
 * instância, pareada e aberta. Lista vazia não apaga o mapa: pode ser a
 * consulta que falhou, e apagar o sid derrubaria o envio.
 */
export function pickAstraSession(
  sessions: AstraSessionPick[],
  input: { instanceId: string; currentSid: string | null },
): { id: string; remapped: boolean } | null {
  const current = input.currentSid
    ? sessions.find((session) => session.id === input.currentSid)
    : undefined;
  const named = sessions.filter((session) => session.name === sessionNameForInstance(input.instanceId));
  const pairedNamed = named.filter(isUsable);

  if (current && isUsable(current)) {
    return { id: current.id, remapped: false };
  }
  const replacement = pairedNamed.find((session) => session.id !== input.currentSid) ?? pairedNamed[0];
  if (replacement && replacement.id !== input.currentSid) {
    return { id: replacement.id, remapped: true };
  }
  if (current) return { id: current.id, remapped: false };
  if (input.currentSid && sessions.length === 0) {
    return { id: input.currentSid, remapped: false };
  }
  if (named[0] && named[0].id !== input.currentSid) {
    return { id: named[0].id, remapped: true };
  }
  if (input.currentSid) return { id: input.currentSid, remapped: false };
  return null;
}

/** Canal e lista de transmissão não são atendimento. Grupo entra: o AZVCHAT não ignora grupo. */
export function chatIsIgnored(jid: string, kind: string | null): boolean {
  if (kind === "channel" || kind === "broadcast") return true;
  return jid.endsWith("@newsletter") || jid.endsWith("@broadcast");
}

/**
 * Timestamp do AstraCalls em milissegundos.
 * Aceita número, string numérica, segundos e data ISO (`2026-12-17T22:00:00Z`).
 * A releitura descarta a mensagem quando isto devolve null: uma string ISO
 * caía fora e a conversa ativa sumia da volta.
 */
export function messageTimestampMs(raw: unknown): number | null {
  if (raw instanceof Date) return positiveMs(raw.getTime());
  if (typeof raw === "number") return epochToMs(raw);
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) return epochToMs(numeric);
  const parsed = Date.parse(trimmed);
  return positiveMs(parsed);
}

function epochToMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? value : value * 1000;
}

function positiveMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Atividade do chat na lista do AstraCalls. A chave varia entre versões da imagem. */
export function chatActivityMs(record: Record<string, unknown>): number | null {
  for (const key of ["timestamp", "lastMessageAt", "conversationTimestamp", "t"]) {
    const ms = messageTimestampMs(record[key]);
    if (ms != null) return ms;
  }
  return null;
}

/**
 * Corta a releitura DEPOIS de ordenar pela atividade mais recente.
 * A lista do AstraCalls não vem garantida nesse ordem: cortar os primeiros
 * N deixava conversa ativa de fora quando o chip passava do teto.
 * Sem timestamp vai para o fim — não empurra uma conversa com hora conhecida.
 */
export function selectChatsByRecentActivity(
  chats: Array<{ jid: string; timestampMs: number | null }>,
  maxChats: number,
): { jids: string[]; truncated: boolean } {
  const ranked = chats
    .map((chat, index) => ({ ...chat, index }))
    .sort((a, b) => {
      const ta = a.timestampMs ?? Number.NEGATIVE_INFINITY;
      const tb = b.timestampMs ?? Number.NEGATIVE_INFINITY;
      if (tb !== ta) return tb - ta;
      return a.index - b.index;
    });
  const limit = Number.isFinite(maxChats) ? Math.max(0, Math.trunc(maxChats)) : 0;
  const selected = ranked.slice(0, limit);
  return {
    jids: selected.map((chat) => chat.jid),
    truncated: ranked.length > selected.length,
  };
}

export interface WebhookCircuitSnapshot {
  /** `disabled` (desligou de vez) ou `open` (circuit breaker em cooldown). */
  needsReset: boolean;
  state: string | null;
  disabledReason: string | null;
  consecutiveFailures: number | null;
}

const WEBHOOK_CIRCUIT_RANK: Record<string, number> = { closed: 0, open: 1, disabled: 2 };
/** `open` e `disabled` pedem reenable. `closed` não. */
const WEBHOOK_CIRCUIT_RESET_RANK = WEBHOOK_CIRCUIT_RANK.open ?? 1;

/**
 * Lê o `GET /api/sessions/{sid}/webhooks/status` do AstraCalls.
 * O topo já traz o pior webhook; ainda assim olhamos cada item, porque uma
 * imagem pode mandar o agregado `closed` e o webhook real `disabled`.
 * `open` e `disabled` pedem `POST /webhooks/reenable` — gravar a URL de
 * novo não zera o circuito, e ele não volta sozinho depois de 100 falhas.
 */
export function readWebhookCircuit(payload: unknown): WebhookCircuitSnapshot {
  const empty: WebhookCircuitSnapshot = {
    needsReset: false,
    state: null,
    disabledReason: null,
    consecutiveFailures: null,
  };
  const root = asPlainRecord(payload);
  if (!root) return empty;
  const candidates = [root];
  if (Array.isArray(root.webhooks)) {
    for (const item of root.webhooks) {
      const record = asPlainRecord(item);
      if (record) candidates.push(record);
    }
  }
  let best: WebhookCircuitSnapshot | null = null;
  let bestRank = -1;
  for (const candidate of candidates) {
    const state = typeof candidate.state === "string" ? candidate.state.toLowerCase() : null;
    const rank = state != null ? (WEBHOOK_CIRCUIT_RANK[state] ?? -1) : -1;
    if (rank < 0) continue;
    const failures =
      typeof candidate.consecutiveFailures === "number" && Number.isFinite(candidate.consecutiveFailures)
        ? candidate.consecutiveFailures
        : null;
    const reason = typeof candidate.disabledReason === "string" && candidate.disabledReason
      ? candidate.disabledReason
      : null;
    const worse =
      best == null ||
      rank > bestRank ||
      (rank === bestRank && (failures ?? -1) > (best.consecutiveFailures ?? -1));
    if (!worse) continue;
    bestRank = rank;
    best = { needsReset: rank >= WEBHOOK_CIRCUIT_RESET_RANK, state, disabledReason: reason, consecutiveFailures: failures };
  }
  return best ?? empty;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Mensagem mais velha que a janela ao vivo é histórica: entra no chat, sem
 * automação. Dentro da janela é tratada como ao vivo (uma vez só — a
 * duplicata do webhook não dispara de novo).
 */
export function recoveredMessageIsHistorical(
  timestampMs: number,
  nowMs: number,
  liveWindowMs: number,
): boolean {
  return nowMs - timestampMs > liveWindowMs;
}

/** A lista do AstraCalls já veio como array ou embrulhada, conforme a versão da imagem. */
export function unwrapAstraList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== "object" || payload === null) return [];
  const record = payload as Record<string, unknown>;
  for (const key of ["messages", "data", "items", "chats"]) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  return [];
}

export function webhookUrlFromPayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.url === "string" && record.url) return record.url;
  const nested = record.webhook;
  if (typeof nested === "object" && nested !== null) {
    const url = (nested as Record<string, unknown>).url;
    if (typeof url === "string" && url) return url;
  }
  return null;
}

/**
 * Normaliza o que o GET de mensagens devolve para o parser do webhook.
 * `fromMe` às vezes vem como 1/"true" em imagem antiga; timestamp em string
 * viraria "agora" no parser e reabriria conversa. Aqui os dois ficam no
 * formato que o parser já espera.
 */
export function prepareStoredMessage(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const fromMe = data.fromMe === true || data.fromMe === 1 || data.fromMe === "true";
  const timestamp = messageTimestampMs(data.timestamp);
  return {
    ...data,
    fromMe,
    ...(timestamp != null ? { timestamp } : {}),
  };
}
