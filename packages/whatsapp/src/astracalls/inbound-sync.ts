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

/** Timestamp do AstraCalls em milissegundos. Aceita número, string numérica e segundos. */
export function messageTimestampMs(raw: unknown): number | null {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))
        ? Number(raw)
        : null;
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? value : value * 1000;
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
