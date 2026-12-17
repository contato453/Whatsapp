import type { Logger } from "pino";

/**
 * Cliente HTTP fino do AstraCalls. Concentra a autenticação (`X-API-Key`) e
 * o formato das rotas num lugar só — o provider fala com este cliente, nunca
 * com `fetch` cru, do mesmo jeito que o resto do sistema fala com o provider
 * e nunca com o Baileys.
 */
export interface AstraCallsClientOptions {
  baseUrl: string;
  apiKey: string;
  logger?: Logger;
}

/** Sessão como o AstraCalls devolve em `GET /api/sessions`. */
export interface AstraSession {
  id: string;
  name?: string;
  jid?: string;
  /** open | connecting | close | qr */
  state?: string;
  paired?: boolean;
  recording?: boolean;
}

/** Resposta padrão de envio (`SendOK`). */
export interface AstraSendOk {
  id?: string;
  to?: string;
  timestamp?: number;
}

export interface AstraGroupParticipant {
  jid?: string;
  number?: string;
  pn?: string;
  id?: string;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  role?: string;
}

export interface AstraGroupInfo {
  jid?: string;
  id?: string;
  name?: string;
  subject?: string;
  topic?: string;
  description?: string;
  owner?: string;
  announce?: boolean;
  locked?: boolean;
  created?: number;
  participants?: AstraGroupParticipant[];
}

export interface AstraContact {
  jid?: string;
  number?: string;
  fullName?: string;
  firstName?: string;
  pushName?: string;
  businessName?: string;
}

export interface AstraChatOverview {
  chat?: string;
  lastMessage?: string;
  lastType?: string;
  timestamp?: number;
  count?: number;
  lastFromMe?: boolean;
  /** individual | group | channel | broadcast — separa canal de conversa. */
  type?: string;
}

/** Corpo de mídia compartilhado (`base64` OU `url`). */
export interface AstraMediaBody {
  to: string;
  base64?: string;
  url?: string;
  mimetype?: string;
  caption?: string;
  ptt?: boolean;
  /** Nota de voz: duração em segundos (item 7b — vai para audioMessage.seconds). */
  seconds?: number;
  /** Nota de voz: waveform (64 bytes em base64 — vai para audioMessage.waveform). */
  waveform?: string;
  filename?: string;
  /** Citação (reply): id da mensagem original. */
  quotedMessageId?: string;
  /** Em grupo, JID de quem enviou a citada, quando precisa forçar. */
  participant?: string;
  fromMe?: boolean;
  /** Menções (@): números ou JIDs que notificam (o texto/legenda leva os @). */
  mentions?: string[];
}

function unwrapDlqCount(body: unknown): number {
  if (Array.isArray(body)) return body.length;
  if (typeof body !== "object" || body === null) return 0;
  const record = body as Record<string, unknown>;
  for (const key of ["items", "messages", "data", "dlq"]) {
    if (Array.isArray(record[key])) return record[key].length;
  }
  if (typeof record.count === "number") return record.count;
  return 0;
}

export class AstraCallsHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(message);
    this.name = "AstraCallsHttpError";
  }
}

/**
 * Tempo limite das chamadas JSON. Sem ele, uma chamada que o AstraCalls nunca
 * responde ficava pendurada (o fetch do Node espera minutos), e a releitura
 * de 2 minutos, que espera cada chamada terminar, parava inteira: com o
 * webhook falhando, era a mensagem do cliente que deixava de chegar. Leitura
 * é curta; envio leva mídia em base64 e ganha mais folga.
 */
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 120_000;

export class AstraCallsClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly logger?: Logger;

  constructor(options: AstraCallsClientOptions) {
    // Sem barra no fim para os `path` sempre começarem com "/api/...".
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.logger = options.logger;
  }

  get key(): string {
    return this.apiKey;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "X-API-Key": this.apiKey,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new AstraCallsHttpError(
        `AstraCalls ${method} ${path} respondeu ${response.status}`,
        response.status,
        text,
      );
    }
    // 204 e afins não têm corpo JSON.
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  // --- Sessões ---
  createSession(name?: string): Promise<{ id: string }> {
    return this.request<{ id: string }>("POST", "/api/sessions", name ? { name } : {});
  }

  listSessions(): Promise<{ sessions?: AstraSession[] }> {
    return this.request<{ sessions?: AstraSession[] }>("GET", "/api/sessions");
  }

  deleteSession(sid: string): Promise<void> {
    return this.request<void>("DELETE", `/api/sessions/${sid}`);
  }

  logoutSession(sid: string): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/logout`);
  }

  pair(sid: string): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/pair`);
  }

  setWebhook(sid: string, url: string): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/webhook`, { url });
  }

  /**
   * Webhook gravado na sessão. 404/405 = imagem antiga sem o GET: quem chama
   * registra de novo. Não loga o corpo — a URL pode carregar o segredo.
   */
  async getWebhook(sid: string): Promise<unknown | null> {
    try {
      return await this.request<unknown>("GET", `/api/sessions/${sid}/webhook`);
    } catch (err) {
      if (err instanceof AstraCallsHttpError && (err.status === 404 || err.status === 405)) return null;
      throw err;
    }
  }

  /**
   * Circuito de entrega (`closed` | `open` | `disabled`). 404/405 = imagem
   * antiga sem o endpoint: quem chama segue sem reativar. Não desconecta
   * a sessão — o WhatsApp continua pareado.
   */
  async getWebhookStatus(sid: string): Promise<unknown | null> {
    try {
      return await this.request<unknown>("GET", `/api/sessions/${sid}/webhooks/status`);
    } catch (err) {
      if (err instanceof AstraCallsHttpError && (err.status === 404 || err.status === 405)) return null;
      throw err;
    }
  }

  /**
   * Zera o circuit breaker e religa webhook desabilitado.
   *
   * Verificado na API real (17/12/2026): `POST /webhook` responde 200 e
   * NÃO tira o webhook de `state: "disabled"`. Quem religa é
   * `POST /webhooks/reenable` com corpo `{}`, que devolve
   * `{"status":"ok"}` e passa o estado para `closed` com
   * `consecutiveFailures` 0 na hora. Sem `webhookId` vale para todos os
   * webhooks da sessão. Não faz logout nem pede QR.
   */
  reenableWebhooks(sid: string): Promise<{ status?: string }> {
    return this.request<{ status?: string }>("POST", `/api/sessions/${sid}/webhooks/reenable`, {});
  }

  /**
   * Mensagens guardadas de um chat. A rota nova é
   * `/chats/{id}/messages`; imagem antiga pode só ter
   * `/messages?chatId=`. `raw=true` que a imagem recusa (400) é tentado de
   * novo sem o parâmetro. 404 nas duas é "esta versão não guarda histórico".
   */
  async getChatMessages(
    sid: string,
    chatId: string,
    query: { limit: number; offset: number; raw: boolean },
  ): Promise<unknown> {
    const params = new URLSearchParams({
      limit: String(query.limit),
      offset: String(query.offset),
    });
    if (query.raw) params.set("raw", "true");
    const encoded = encodeURIComponent(chatId);
    const primary = `/api/sessions/${sid}/chats/${encoded}/messages?${params.toString()}`;
    const fallback = `/api/sessions/${sid}/messages?chatId=${encoded}&${params.toString()}`;
    try {
      return await this.request<unknown>("GET", primary);
    } catch (err) {
      if (!(err instanceof AstraCallsHttpError)) throw err;
      if (err.status === 400 && query.raw) {
        return this.getChatMessages(sid, chatId, { ...query, raw: false });
      }
      if (err.status === 404 || err.status === 405) {
        try {
          return await this.request<unknown>("GET", fallback);
        } catch (fallbackErr) {
          if (fallbackErr instanceof AstraCallsHttpError && fallbackErr.status === 400 && query.raw) {
            return this.getChatMessages(sid, chatId, { ...query, raw: false });
          }
          if (
            fallbackErr instanceof AstraCallsHttpError &&
            (fallbackErr.status === 404 || fallbackErr.status === 405)
          ) {
            return [];
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  }

  /**
   * Quantos eventos estão na fila de falha do webhook desta sessão.
   * `null` = a imagem não tem o endpoint ou a consulta falhou (não é zero).
   * Não devolve o conteúdo: replay automático reentregaria mensagem antiga
   * como se fosse ao vivo e dispararia automação.
   */
  async countWebhookDlq(sid: string): Promise<number | null> {
    const paths = [
      `/api/sessions/${sid}/webhooks/dlq`,
      `/api/sessions/${sid}/webhook/dlq`,
    ];
    for (const path of paths) {
      try {
        const body = await this.request<unknown>("GET", path);
        return unwrapDlqCount(body);
      } catch (err) {
        if (err instanceof AstraCallsHttpError && (err.status === 404 || err.status === 405)) continue;
        return null;
      }
    }
    return null;
  }

  /** Liga/desliga a gravação de chamadas da conta (por sessão). */
  setRecording(sid: string, enabled: boolean): Promise<void> {
    return this.request<void>("PUT", `/api/sessions/${sid}/recording`, { enabled });
  }

  // --- Envio ---
  sendText(
    sid: string,
    to: string,
    text: string,
    extra?: { quotedMessageId?: string; mentions?: string[]; participant?: string; fromMe?: boolean },
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("POST", `/api/sessions/${sid}/messages/text`, {
      to,
      text,
      ...extra,
    });
  }

  sendMedia(
    sid: string,
    kind: "image" | "audio" | "video" | "document" | "sticker",
    body: AstraMediaBody,
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("POST", `/api/sessions/${sid}/messages/${kind}`, body);
  }

  sendLocation(
    sid: string,
    body: { to: string; latitude: number; longitude: number; name?: string; address?: string },
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("POST", `/api/sessions/${sid}/messages/location`, body);
  }

  sendPoll(
    sid: string,
    body: { to: string; name: string; options: string[]; multipleAnswers?: boolean },
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("POST", `/api/sessions/${sid}/messages/poll`, body);
  }

  react(
    sid: string,
    body: { to: string; messageId: string; reaction: string; participant?: string; fromMe?: boolean },
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("PUT", `/api/sessions/${sid}/messages/react`, body);
  }

  /** Vota numa enquete RECEBIDA. `selectedNames` é a seleção completa. */
  pollVote(
    sid: string,
    body: { to: string; pollMessageId: string; selectedNames: string[] },
  ): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("POST", `/api/sessions/${sid}/messages/poll-vote`, body);
  }

  edit(sid: string, body: { to: string; messageId: string; text: string }): Promise<AstraSendOk> {
    return this.request<AstraSendOk>("PUT", `/api/sessions/${sid}/messages/edit`, body);
  }

  deleteMessage(
    sid: string,
    body: { to: string; messageId: string; participant?: string; fromMe?: boolean },
  ): Promise<void> {
    return this.request<void>("DELETE", `/api/sessions/${sid}/messages`, body);
  }

  seen(
    sid: string,
    body: { to: string; messageId?: string; messageIds?: string[]; participant?: string },
  ): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/messages/seen`, body);
  }

  typing(sid: string, body: { to: string; typing: boolean; audio?: boolean }): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/messages/typing`, body);
  }

  // --- Leitura ---
  getChats(sid: string): Promise<AstraChatOverview[]> {
    return this.request<AstraChatOverview[]>("GET", `/api/sessions/${sid}/chats`);
  }

  getContacts(sid: string): Promise<AstraContact[]> {
    return this.request<AstraContact[]>("GET", `/api/sessions/${sid}/contacts`);
  }

  /**
   * IsOnWhatsApp do whatsmeow. É GET com `?phone=`, desde 02/07/2026
   * (`cmd/server/contacts.go`). POST nesse caminho responde 405: o
   * ServeMux do Go só registra o GET. `phone` é só dígito, com DDI.
   */
  checkOnWhatsApp(sid: string, phone: string): Promise<unknown> {
    const query = new URLSearchParams({ phone });
    return this.request<unknown>(
      "GET",
      `/api/sessions/${sid}/contacts/check?${query.toString()}`,
    );
  }

  getContactPicture(sid: string, jid: string, preview = false): Promise<{ url?: string }> {
    const q = preview ? "?preview=true" : "";
    return this.request<{ url?: string }>(
      "GET",
      `/api/sessions/${sid}/contacts/${encodeURIComponent(jid)}/picture${q}`,
    );
  }

  getGroups(sid: string): Promise<AstraGroupInfo[]> {
    return this.request<AstraGroupInfo[]>("GET", `/api/sessions/${sid}/groups`);
  }

  getProfile(sid: string): Promise<{ jid?: string; number?: string; pushName?: string }> {
    return this.request<{ jid?: string; number?: string; pushName?: string }>(
      "GET",
      `/api/sessions/${sid}/profile`,
    );
  }

  // --- Chamadas (discador) ---
  // O áudio vai por WebRTC direto (UDP) entre o navegador e o servidor do
  // AstraCalls; aqui trafega só a SINALIZAÇÃO (iniciar/atender/recusar/encerrar
  // e a troca de SDP), sempre com a chave no servidor — o navegador nunca fala
  // com o AstraCalls direto.
  async startCall(
    sid: string,
    phone: string,
    opts?: { video?: boolean; record?: boolean },
  ): Promise<{ callId: string | null }> {
    // A resposta vem aninhada: { call: { callId } }. Aceitamos variações por
    // robustez (callId/id no topo ou dentro de `call`).
    const res = await this.request<{
      call?: { callId?: string; id?: string };
      callId?: string;
      id?: string;
    }>("POST", `/api/sessions/${sid}/calls`, {
      phone,
      duration_ms: 300000,
      record: opts?.record ?? false,
      video: opts?.video ?? false,
    });
    return { callId: res.call?.callId ?? res.call?.id ?? res.callId ?? res.id ?? null };
  }

  acceptCall(sid: string, callId: string): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/calls/${callId}/accept`, {});
  }

  rejectCall(sid: string, callId: string): Promise<void> {
    return this.request<void>("POST", `/api/sessions/${sid}/calls/${callId}/reject`, {});
  }

  endCall(sid: string, callId: string): Promise<void> {
    return this.request<void>("DELETE", `/api/sessions/${sid}/calls/${callId}`);
  }

  /** Troca de SDP do WebRTC: manda a oferta do navegador, recebe a resposta. */
  webrtc(sid: string, callId: string, sdpOffer: string): Promise<{ sdp_answer?: string }> {
    return this.request<{ sdp_answer?: string }>(
      "POST",
      `/api/sessions/${sid}/calls/${callId}/webrtc`,
      { sdp_offer: sdpOffer },
    );
  }

  /**
   * Baixa os BYTES já decifrados de uma mídia recebida. `id` é o mesmo que
   * chega no webhook `message` (data.id). É a rota que fechou o P0#1 (mídia
   * recebida na Inbox) — não passa por `request()` porque a resposta é binária.
   */
  async fetchMedia(sid: string, id: string): Promise<Buffer> {
    const response = await fetch(
      `${this.baseUrl}/api/sessions/${sid}/messages/${encodeURIComponent(id)}/media`,
      { headers: { "X-API-Key": this.apiKey } },
    );
    if (!response.ok) {
      throw new AstraCallsHttpError(
        `AstraCalls GET media ${id} respondeu ${response.status}`,
        response.status,
        await response.text().catch(() => ""),
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  /**
   * Baixa o MP3 de uma GRAVAÇÃO de chamada (`/recordings/{id}`). Rota
   * pública/capability, mas mandamos a chave por garantia — ela nunca sai do
   * servidor. `{ data, mimeType }`, ou null em 404 (gravação ainda não pronta).
   */
  async fetchRecording(id: string): Promise<{ data: Buffer; mimeType: string } | null> {
    // A rota é `/recordings/{callId}.mp3` — a extensão é obrigatória (sem ela
    // dá 404). O id da gravação é o próprio id da chamada.
    const response = await fetch(`${this.baseUrl}/recordings/${encodeURIComponent(id)}.mp3`, {
      headers: { "X-API-Key": this.apiKey },
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new AstraCallsHttpError(
        `AstraCalls GET recording ${id} respondeu ${response.status}`,
        response.status,
        await response.text().catch(() => ""),
      );
    }
    return {
      data: Buffer.from(await response.arrayBuffer()),
      mimeType: response.headers.get("content-type") ?? "audio/mpeg",
    };
  }
}
