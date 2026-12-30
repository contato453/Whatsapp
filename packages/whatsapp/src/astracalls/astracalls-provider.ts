import { EventEmitter } from "node:events";
import QRCode from "qrcode";
import pino, { type Logger } from "pino";
import type {
  ConnectionStatus,
  EditMessageOptions,
  MediaPayload,
  MessageResult,
  MessageStatus,
  NormalizedMessage,
  ProviderChat,
  ProviderContact,
  ProviderGroup,
  QuotedMessageRef,
  SendTextOptions,
} from "@azvchat/shared";
import { callEndReasonFromProvider, type CallEndReason } from "@azvchat/shared";
import { CallStartError } from "../call-errors.js";
import {
  NumberCheckUnavailableError,
  numberCheckHttpIsUnavailable,
  type MessageTarget,
  type WhatsAppNumberCheck,
  type WhatsAppProvider,
  type WhatsAppProviderEvents,
} from "../provider.js";
import { AstraCallsClient, AstraCallsHttpError } from "./client.js";
import { NoProviderSessionError } from "../send-errors.js";
import {
  chatActivityMs,
  chatIsIgnored,
  messageTimestampMs,
  pickAstraSession,
  prepareStoredMessage,
  readWebhookCircuit,
  recoveredMessageIsHistorical,
  selectChatsByRecentActivity,
  unwrapAstraList,
  webhookUrlFromPayload,
} from "./inbound-sync.js";
import { SessionMapping } from "./mapping.js";
import { SseConsumer, type AstraSseEvent } from "./sse.js";
import {
  asBool,
  asNumber,
  asRecord,
  asString,
  astraTimestampToDate,
  messageTypeFromAstra,
  interpretAstraNumberCheck,
  normalizeJid,
  parseAstraEdit,
  parseInboundMessage,
  phoneFromJid,
  type AstraEditEvent,
} from "./parse.js";

export interface AstraCallsProviderOptions {
  /** Base do AstraCalls, ex.: https://astracalls.azvchat.com.br */
  apiUrl: string;
  apiKey: string;
  /** URL pública que o AstraCalls chama com os eventos de cada sessão. */
  webhookUrl?: string;
  /** Onde persistir a associação instanceId↔sid (mesma pasta das sessões). */
  sessionDir: string;
  logger?: Logger;
}

interface AstraState {
  sid: string | null;
  status: ConnectionStatus;
  qrDataUrl: string | null;
  phoneNumber: string | null;
}

/**
 * Implementação de WhatsAppProvider apoiada na API HTTP do AstraCalls
 * (whatsmeow). Espelha a forma do QrCodeWhatsAppProvider (EventEmitter
 * interno, estado por instância), mas troca o WebSocket do Baileys por
 * chamadas REST + webhook (mensagens/receipt) + SSE (QR, auth, chamadas).
 *
 * Recebimento: webhook (ao vivo) e, se ele falhar, leitura do histórico que o
 * AstraCalls guarda (`pullStoredMessages`). O SSE continua sendo QR, auth e
 * chamada; um evento `message` nele, se aparecer, entra pelo mesmo parser.
 */
export class AstraCallsProvider implements WhatsAppProvider {
  private readonly states = new Map<string, AstraState>();
  private readonly emitter = new EventEmitter();
  private readonly client: AstraCallsClient;
  private readonly mapping: SessionMapping;
  private readonly sse: SseConsumer;
  private readonly webhookUrl?: string;
  private readonly logger: Logger;
  private sseStarted = false;
  /**
   * Identidade de cada chamada em andamento, por callId. O AstraCalls manda
   * vários eventos por chamada (tocando → atendida → encerrada) e nem todos
   * trazem o `peer`: o `call-ended` costuma vir SEM ele. Sem lembrar quem é a
   * chamada, o encerramento caía numa conversa de id VAZIO — abrindo um ticket
   * fantasma ao lado do verdadeiro a cada ligação/perdida. Guardamos a
   * identidade no primeiro evento e reusamos nos seguintes; some no fim.
   */
  private readonly activeCalls = new Map<
    string,
    {
      externalChatId: string;
      fromExternalId: string | null;
      fromPhone: string | null;
      isVideo: boolean;
      accepted: boolean;
      direction: "inbound" | "outbound";
      recordingId: string | null;
      /** Epoch(ms) em que a chamada foi atendida, para calcular a duração. */
      acceptedAtMs: number | null;
    }
  >();
  /**
   * Chamadas que NÓS discamos (callId devolvido pelo `startCall`). Sem isto a
   * direção era deduzida de "o primeiro evento foi `incoming`?", e um
   * `call-status` de progresso da chamada de saída seria lido como chamada
   * RECEBIDA, acendendo o aviso de "tocando" na tela da equipe inteira.
   */
  private readonly outboundCallIds = new Set<string>();
  /**
   * Chamadas que o NOSSO lado encerrou (botão de desligar). É a única
   * informação que o AstraCalls não tem como mandar de volta: sem ela, quem
   * desiste antes de o cliente atender ficava registrado como "perdida" do
   * cliente, que é outra coisa (a equipe ligaria de novo achando que ele não
   * atendeu).
   */
  private readonly endedByUs = new Set<string>();
  /**
   * `call-status` de uma chamada que ainda não reconhecemos como nossa: o
   * "tocando" pode chegar pelo SSE ANTES de a resposta HTTP do `startCall`
   * voltar (em produção, 4 de 11 discagens de um dia). Descartá-lo perdia
   * também o `peer`, que só vem nesse evento — e o `call-ended`, que chega
   * sem ele, caía em `astracalls_call_without_peer` e sumia: o painel de quem
   * discou ficava em "Chamando…" depois de o cliente recusar, e a ligação nem
   * entrava no registro. Guardado aqui até o `startCall` confirmar o id.
   */
  private readonly pendingCallStatus = new Map<string, AstraSseEvent>();
  /**
   * Sessões cujo webhook já foi conferido nesta vida do processo. Evita
   * repetir o aviso a cada volta do verificador quando a imagem antiga não
   * tem GET de webhook e a gente regrava a URL toda vez.
   */
  private readonly webhookReady = new Set<string>();
  private webhookMissingLogged = false;
  /** Última quantidade vista na DLQ, para não avisar a mesma fila a cada volta. */
  private readonly lastDlqCount = new Map<string, number>();
  /**
   * Último evento que o webhook entregou, por instância. A rota do webhook é
   * silenciosa no log (a URL leva o segredo), então sem isto não havia como
   * saber, de fora, se ele estava chegando. Memória: reinicia com o processo.
   */
  private readonly webhookSeenAt = new Map<string, number>();

  /**
   * Conversa de onde partiu cada chamada que NÓS discamos (callId → chat e
   * telefone discado). A ligação de saída pertence à conversa em que a pessoa
   * clicou, e não ao endereço que o AstraCalls devolve no `peer`: o WhatsApp
   * endereça o mesmo cliente ora pelo telefone, ora pelo `@lid`, e o telefone
   * discado pode nem ter o formato do chat. Seguir o `peer` abria uma conversa
   * NOVA com o número cru a cada ligação (relato de 08/12/2026), e um fim que
   * chegasse com o outro endereço ainda caía numa terceira conversa. Apagado
   * no `call-ended`, junto do `outboundCallIds`.
   */
  private readonly outboundCallOrigin = new Map<string, { externalChatId: string; phone: string }>();
  /**
   * Sincronização de grupos em andamento (e pedido de reforço) por instância.
   * O Baileys manda os grupos sozinho; o AstraCalls não, e sem isto nenhum
   * grupo criado depois da troca de provider ganhava participantes no
   * AZVCHAT. Cada sincronização busca TODOS os grupos do número, então
   * pedidos em rajada (vários avisos de entrada/saída seguidos) viram uma
   * execução mais, no máximo, um reforço.
   */
  private readonly groupSyncRunning = new Set<string>();
  private readonly groupSyncPending = new Set<string>();

  constructor(options: AstraCallsProviderOptions) {
    this.logger = options.logger ?? pino({ level: process.env.LOG_LEVEL ?? "info" });
    this.client = new AstraCallsClient({
      baseUrl: options.apiUrl,
      apiKey: options.apiKey,
      logger: this.logger,
    });
    this.mapping = new SessionMapping(options.sessionDir, this.logger);
    this.webhookUrl = options.webhookUrl;
    this.sse = new SseConsumer({
      baseUrl: options.apiUrl,
      apiKey: options.apiKey,
      clientId: "azvchat",
      onEvent: (event) => this.handleSseEvent(event),
      logger: this.logger,
    });
    this.emitter.setMaxListeners(50);
    // Carrega o mapa sid→instanceId no boot: o webhook resolve a sessão de
    // forma síncrona (getInstanceIdSync) e pode chegar antes do primeiro connect.
    void this.mapping.preload();
  }

  on<E extends keyof WhatsAppProviderEvents>(event: E, listener: WhatsAppProviderEvents[E]): void {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof WhatsAppProviderEvents>(event: E, listener: WhatsAppProviderEvents[E]): void {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
  }

  private emit<E extends keyof WhatsAppProviderEvents>(
    event: E,
    ...args: Parameters<WhatsAppProviderEvents[E]>
  ): void {
    this.emitter.emit(event, ...args);
  }

  private getOrCreateState(instanceId: string): AstraState {
    let state = this.states.get(instanceId);
    if (!state) {
      state = { sid: null, status: "disconnected", qrDataUrl: null, phoneNumber: null };
      this.states.set(instanceId, state);
    }
    return state;
  }

  private setStatus(instanceId: string, status: ConnectionStatus, reason?: string): void {
    const state = this.getOrCreateState(instanceId);
    if (state.status === status) return;
    state.status = status;
    this.logger.info({ instanceId, event: "instance_status", status, reason });
    this.emit("status", { instanceId, status, reason, phoneNumber: state.phoneNumber });
    // Conectou: traz os grupos, como o Baileys faz ao abrir a sessão. É o que
    // cobre os grupos criados enquanto a API estava fora do ar.
    if (status === "connected") this.requestGroupSync(instanceId);
  }

  /** Pede a sincronização dos grupos da instância; nunca lança. */
  private requestGroupSync(instanceId: string): void {
    if (this.groupSyncRunning.has(instanceId)) {
      this.groupSyncPending.add(instanceId);
      return;
    }
    this.groupSyncRunning.add(instanceId);
    void (async () => {
      try {
        do {
          this.groupSyncPending.delete(instanceId);
          const groups = await this.getGroups(instanceId).catch((err: unknown) => {
            this.logger.warn({ instanceId, event: "astracalls_groups_sync_failed", error: String(err) });
            return [];
          });
          if (groups.length > 0) this.emit("groups-sync", { instanceId, groups });
        } while (this.groupSyncPending.has(instanceId));
      } finally {
        this.groupSyncRunning.delete(instanceId);
      }
    })();
  }

  private mapSessionState(state: string | undefined): ConnectionStatus {
    switch (state) {
      case "open":
        return "connected";
      case "qr":
        return "qr_required";
      case "connecting":
        return "connecting";
      case "close":
        return "disconnected";
      default:
        return "disconnected";
    }
  }

  private ensureSse(): void {
    if (this.sseStarted) return;
    this.sseStarted = true;
    this.sse.start();
  }

  /** Garante que a instância tem uma sessão no AstraCalls; cria se faltar. */
  private async ensureSid(instanceId: string): Promise<string> {
    const state = this.getOrCreateState(instanceId);
    if (state.sid) return state.sid;
    const existing = await this.mapping.getSid(instanceId);
    if (existing) {
      state.sid = existing;
      return existing;
    }
    const created = await this.client.createSession(`azvchat-${instanceId.slice(0, 8)}`);
    await this.mapping.set(instanceId, created.id);
    state.sid = created.id;
    this.logger.info({ instanceId, sid: created.id, event: "astracalls_session_created" });
    return created.id;
  }

  async connect(instanceId: string): Promise<void> {
    this.ensureSse();
    const sid = await this.ensureSid(instanceId);
    // Aponta o webhook desta sessão para a nossa API. O envelope traz o sid,
    // e é por ele que a rota resolve de volta a instância.
    if (this.webhookUrl) {
      await this.ensureWebhook(instanceId);
    } else if (!this.webhookMissingLogged) {
      this.webhookMissingLogged = true;
      this.logger.warn({ event: "astracalls_webhook_url_ausente", instanceId });
    }
    // Gravação de chamadas LIGADA por sessão: é conta a conta, e o registro de
    // Ligações depende dela. Sem isto, cada número novo nascia sem gravar e a
    // gravação ficava vazia — foi o que aconteceu com o segundo número.
    try {
      await this.client.setRecording(sid, true);
    } catch (err) {
      this.logger.warn({ instanceId, sid, event: "astracalls_recording_enable_failed", error: String(err) });
    }
    // Já pareada? Então já está conectada; senão dispara o pareamento (o QR
    // sai pelo SSE em `session-qr`).
    const list = await this.client.listSessions();
    const session = list.sessions?.find((s) => s.id === sid);
    if (session?.paired && session.state === "open") {
      const state = this.getOrCreateState(instanceId);
      state.phoneNumber = phoneFromJid(session.jid ?? null);
      this.setStatus(instanceId, "connected");
      return;
    }
    this.setStatus(instanceId, "connecting");
    try {
      await this.client.pair(sid);
    } catch (err) {
      this.logger.warn({ instanceId, sid, event: "astracalls_pair_failed", error: String(err) });
    }
  }

  async disconnect(instanceId: string): Promise<void> {
    const sid = this.getOrCreateState(instanceId).sid ?? (await this.mapping.getSid(instanceId));
    if (sid) {
      // logout do AstraCalls = desconecta MAS mantém a sessão (reconecta sem QR).
      await this.client.logoutSession(sid).catch((err) => {
        this.logger.warn({ instanceId, event: "astracalls_logout_failed", error: String(err) });
      });
    }
    this.setStatus(instanceId, "disconnected", "manual_disconnect");
  }

  async logout(instanceId: string): Promise<void> {
    const sid = this.getOrCreateState(instanceId).sid ?? (await this.mapping.getSid(instanceId));
    if (sid) {
      // DELETE = apaga a conta no AstraCalls; próxima conexão exige QR novo.
      await this.client.deleteSession(sid).catch((err) => {
        this.logger.warn({ instanceId, event: "astracalls_delete_failed", error: String(err) });
      });
    }
    await this.mapping.remove(instanceId);
    const state = this.getOrCreateState(instanceId);
    state.sid = null;
    state.qrDataUrl = null;
    state.phoneNumber = null;
    this.setStatus(instanceId, "disconnected", "logged_out");
  }

  async getQRCode(instanceId: string): Promise<string | null> {
    return this.getOrCreateState(instanceId).qrDataUrl;
  }

  async getConnectionStatus(instanceId: string): Promise<ConnectionStatus> {
    const sid = this.getOrCreateState(instanceId).sid ?? (await this.mapping.getSid(instanceId));
    if (!sid) return "disconnected";
    try {
      const list = await this.client.listSessions();
      const session = list.sessions?.find((s) => s.id === sid);
      return this.mapSessionState(session?.state);
    } catch {
      // Falha de rede não é "desconectado" definitivo, mas é o mais seguro aqui.
      return this.getOrCreateState(instanceId).status;
    }
  }

  getPhoneNumber(instanceId: string): string | null {
    return this.getOrCreateState(instanceId).phoneNumber;
  }

  async checkNumber(instanceId: string, jid: string): Promise<WhatsAppNumberCheck> {
    const sid = await this.requireSid(instanceId);
    // O endpoint espera o telefone, não o JID. `@lid` não tem dígito de
    // telefone — aí vai o que chegou, e a interpretação recusa formato torto
    // em vez de inventar um "não tem WhatsApp".
    const phone = phoneFromJid(jid) ?? jid.replace(/\D/g, "");
    let raw: unknown;
    try {
      raw = await this.client.checkOnWhatsApp(sid, phone);
    } catch (err) {
      if (
        err instanceof AstraCallsHttpError &&
        numberCheckHttpIsUnavailable(err.status, err.body)
      ) {
        throw new NumberCheckUnavailableError(err.status);
      }
      throw err;
    }
    const checked = interpretAstraNumberCheck(raw);
    this.logger.info({ instanceId, event: "number_checked", exists: checked.exists });
    return checked;
  }

  async getProfilePicture(
    instanceId: string,
    externalId: string,
  ): Promise<{ data: Buffer; mimeType: string } | null> {
    const sid = await this.requireSid(instanceId);
    let url: string | undefined;
    try {
      const res = await this.client.getContactPicture(sid, externalId);
      url = res.url;
    } catch {
      return null;
    }
    if (!url) return null;
    const response = await fetch(url);
    if (!response.ok) return null;
    const data = Buffer.from(await response.arrayBuffer());
    return { data, mimeType: response.headers.get("content-type") ?? "image/jpeg" };
  }

  private async requireSid(instanceId: string): Promise<string> {
    const sid = this.getOrCreateState(instanceId).sid ?? (await this.mapping.getSid(instanceId));
    if (!sid) throw new NoProviderSessionError(`Instância ${instanceId} não tem sessão no AstraCalls.`);
    return sid;
  }

  // --- Chamadas (discador) ---
  // Métodos FORA da interface WhatsAppProvider (o resto do sistema não conhece
  // chamada). A rota de calls os alcança por narrowing, igual ao handleWebhook.
  // O áudio é WebRTC direto (UDP); aqui só a sinalização, com a chave no
  // servidor — o navegador nunca fala com o AstraCalls.
  async startCall(
    instanceId: string,
    phone: string,
    opts?: { video?: boolean; externalChatId?: string },
  ): Promise<{ callId: string }> {
    const sid = await this.requireSid(instanceId);
    let call: { callId: string | null };
    try {
      call = await this.client.startCall(sid, phone, { video: opts?.video });
    } catch (err) {
      // Erro ao DISCAR: é aqui que o "número não existe / não tem WhatsApp"
      // aparece (o WhatsApp recusa antes de tocar). O texto cru vai para o
      // log, sem dígitos de telefone; a tela recebe só o código.
      const status = err instanceof AstraCallsHttpError ? err.status : null;
      const body = err instanceof AstraCallsHttpError ? err.body : String(err);
      const sanitized = body.replace(/\d{4,}/g, "#").slice(0, 300);
      const notFound =
        /not[_\s-]?(found|registered|on[_\s-]?whatsapp|exist)|invalid|unknown[_\s-]?(number|user|jid)|no[_\s-]?account/i.test(
          body,
        );
      this.logger.warn({
        instanceId,
        event: "astracalls_call_start_failed",
        httpStatus: status,
        detail: sanitized,
        mappedReason: notFound ? "not_found" : "failed",
      });
      throw new CallStartError(notFound ? "not_found" : "failed");
    }
    if (!call.callId) throw new CallStartError("failed");
    this.outboundCallIds.add(call.callId);
    if (opts?.externalChatId) {
      this.outboundCallOrigin.set(call.callId, {
        externalChatId: normalizeJid(opts.externalChatId),
        phone: phone.replace(/\D/g, ""),
      });
    }
    this.logger.info({ instanceId, event: "call_progress", callId: call.callId, step: "dialed" });
    const early = this.pendingCallStatus.get(call.callId);
    if (early) {
      this.pendingCallStatus.delete(call.callId);
      if ((asString(early.status) ?? "").toLowerCase() === "ringing") {
        this.emitCall(early, "ringing", { remoteRinging: true });
      }
    }
    return { callId: call.callId };
  }

  async acceptCall(instanceId: string, callId: string): Promise<void> {
    await this.client.acceptCall(await this.requireSid(instanceId), callId);
  }

  /** Baixa o MP3 de uma gravação de chamada; null se ainda não existe. */
  async getCallRecording(
    _instanceId: string,
    recordingId: string,
  ): Promise<{ data: Buffer; mimeType: string } | null> {
    return this.client.fetchRecording(recordingId);
  }

  async rejectCall(instanceId: string, callId: string): Promise<void> {
    await this.client.rejectCall(await this.requireSid(instanceId), callId);
  }

  async endCall(instanceId: string, callId: string): Promise<void> {
    // Marca ANTES de pedir: o `call-ended` pode chegar pelo SSE antes de a
    // resposta HTTP voltar, e precisa saber que fomos nós.
    this.endedByUs.add(callId);
    this.logger.info({ instanceId, event: "call_progress", callId, step: "hangup_requested" });
    await this.client.endCall(await this.requireSid(instanceId), callId);
  }

  async webrtcOffer(
    instanceId: string,
    callId: string,
    sdpOffer: string,
  ): Promise<{ sdpAnswer: string }> {
    const sid = await this.requireSid(instanceId);
    const res = await this.client.webrtc(sid, callId, sdpOffer);
    if (!res.sdp_answer) throw new Error("AstraCalls não devolveu o sdp_answer.");
    return { sdpAnswer: res.sdp_answer };
  }

  async sendText(
    instanceId: string,
    chatId: string,
    text: string,
    quoted?: QuotedMessageRef,
    options?: SendTextOptions,
  ): Promise<MessageResult> {
    const sid = await this.requireSid(instanceId);
    // Citação (reply) e menções: campos que o AstraCalls passou a aceitar.
    const extra: { quotedMessageId?: string; mentions?: string[]; participant?: string; fromMe?: boolean } = {};
    if (quoted) {
      extra.quotedMessageId = quoted.externalMessageId;
      extra.fromMe = quoted.fromMe;
      if (quoted.participantExternalId) extra.participant = quoted.participantExternalId;
    }
    if (options?.mentionedExternalIds?.length) extra.mentions = options.mentionedExternalIds;
    const result = await this.client.sendText(
      sid,
      chatId,
      text,
      Object.keys(extra).length ? extra : undefined,
    );
    return this.toResult(result);
  }

  async sendMedia(
    instanceId: string,
    chatId: string,
    media: MediaPayload,
    quoted?: QuotedMessageRef,
  ): Promise<MessageResult> {
    const sid = await this.requireSid(instanceId);
    const result = await this.client.sendMedia(sid, media.type, {
      to: chatId,
      base64: media.data.toString("base64"),
      mimetype: media.mimeType,
      ...(media.caption ? { caption: media.caption } : {}),
      // Nota de voz: além do ptt, mandamos duração e waveform que o app já
      // calcula (prepareOutboundAudio) — item 7b. Sem eles, o WhatsApp do
      // destinatário desenhava a barra reta; com eles vem onda e tempo.
      ...(media.type === "audio"
        ? {
            ptt: media.asVoiceNote ?? false,
            ...(media.asVoiceNote && media.seconds !== undefined ? { seconds: media.seconds } : {}),
            ...(media.asVoiceNote && media.waveform
              ? { waveform: Buffer.from(media.waveform).toString("base64") }
              : {}),
          }
        : {}),
      ...(media.type === "document" && media.filename ? { filename: media.filename } : {}),
      // Citação (reply) na mídia — mesmo campo do texto.
      ...(quoted
        ? {
            quotedMessageId: quoted.externalMessageId,
            fromMe: quoted.fromMe,
            ...(quoted.participantExternalId ? { participant: quoted.participantExternalId } : {}),
          }
        : {}),
    });
    return this.toResult(result);
  }

  async sendReaction(
    instanceId: string,
    chatId: string,
    target: MessageTarget,
    emoji: string,
  ): Promise<void> {
    const sid = await this.requireSid(instanceId);
    await this.client.react(sid, {
      to: chatId,
      messageId: target.externalMessageId,
      reaction: emoji,
      fromMe: target.fromMe,
      ...(target.participantExternalId ? { participant: target.participantExternalId } : {}),
    });
  }

  async sendTyping(instanceId: string, chatId: string, typing: boolean): Promise<void> {
    const sid = await this.requireSid(instanceId);
    await this.client.typing(sid, { to: chatId, typing });
  }

  async sendPoll(
    instanceId: string,
    chatId: string,
    poll: { question: string; options: string[]; selectableCount?: number },
  ): Promise<MessageResult> {
    const sid = await this.requireSid(instanceId);
    const result = await this.client.sendPoll(sid, {
      to: chatId,
      name: poll.question,
      options: poll.options,
      // selectableCount !== 1 vira "aceita mais de uma resposta".
      multipleAnswers: (poll.selectableCount ?? 1) !== 1,
    });
    return this.toResult(result);
  }

  // Fora da interface WhatsAppProvider (o Baileys não vota por API). A rota
  // alcança por narrowing, igual às chamadas. Voto é a seleção completa atual.
  async votePoll(
    instanceId: string,
    chatId: string,
    pollExternalMessageId: string,
    selectedNames: string[],
  ): Promise<void> {
    const sid = await this.requireSid(instanceId);
    await this.client.pollVote(sid, { to: chatId, pollMessageId: pollExternalMessageId, selectedNames });
  }

  async deleteMessage(instanceId: string, chatId: string, target: MessageTarget): Promise<void> {
    const sid = await this.requireSid(instanceId);
    await this.client.deleteMessage(sid, {
      to: chatId,
      messageId: target.externalMessageId,
      fromMe: target.fromMe,
      ...(target.participantExternalId ? { participant: target.participantExternalId } : {}),
    });
  }

  async requestMessageResend(): Promise<boolean> {
    // GAP AstraCalls: não há rota para pedir reenvio de mensagem. E, sem a
    // edição CIFRADA do Baileys, também não é necessário aqui.
    return false;
  }

  async editMessage(
    instanceId: string,
    chatId: string,
    target: MessageTarget,
    newText: string,
    options?: EditMessageOptions,
  ): Promise<void> {
    const sid = await this.requireSid(instanceId);
    // GAP AstraCalls: a edição só tem `text`. Editar LEGENDA de mídia
    // remandando o arquivo (como o Baileys faz) não é suportado — avisamos.
    if (options?.media) {
      this.logger.warn({ instanceId, event: "astracalls_edit_media_unsupported", messageId: target.externalMessageId });
    }
    await this.client.edit(sid, { to: chatId, messageId: target.externalMessageId, text: newText });
  }

  async getChats(instanceId: string): Promise<ProviderChat[]> {
    const sid = await this.requireSid(instanceId);
    const chats = await this.client.getChats(sid).catch(() => []);
    return chats
      .map((c): ProviderChat | null => {
        const jid = asString(c.chat);
        if (!jid) return null;
        // Canal (@newsletter) e broadcast NÃO viram conversa: não se responde
        // a eles (o WhatsApp recusa o envio) e misturá-los na lista era o bug
        // do canal-como-conversa. O campo `type` do /chats agora os separa.
        const kind = asString(c.type);
        if (kind === "channel" || kind === "broadcast" || jid.includes("@newsletter")) return null;
        const ts = asNumber(c.timestamp);
        return {
          externalChatId: jid,
          type: kind === "group" || jid.includes("@g.us") ? "group" : "individual",
          name: null,
          unreadCount: asNumber(c.count) ?? 0,
          lastMessageAt: ts ? astraTimestampToDate(ts) : null,
        };
      })
      .filter((c): c is ProviderChat => c !== null);
  }

  async getGroups(instanceId: string): Promise<ProviderGroup[]> {
    const sid = await this.requireSid(instanceId);
    // Falha aqui SOBE: quem chama decide (a sincronização loga e segue).
    // Engolir devolvia lista vazia, e "grupo sem participantes" ficava
    // indistinguível de "o AstraCalls caiu".
    const groups = await this.client.getGroups(sid);
    return groups
      .map((g): ProviderGroup | null => {
        const externalId = g.jid ?? g.id;
        if (!externalId) return null;
        const participants = (g.participants ?? []).map((p) => {
          const pid = p.jid ?? p.id ?? "";
          return {
            externalContactId: pid,
            phoneNumber: p.number ?? p.pn ?? phoneFromJid(pid) ?? "",
            name: null,
            isAdmin: p.isAdmin === true || p.role === "admin" || p.role === "superadmin",
            isSuperAdmin: p.isSuperAdmin === true || p.role === "superadmin",
          };
        });
        return {
          externalId,
          name: g.name ?? g.subject ?? "",
          description: g.topic ?? g.description ?? null,
          participantCount: participants.length,
          participants,
        };
      })
      .filter((g): g is ProviderGroup => g !== null);
  }

  async getContacts(instanceId: string): Promise<ProviderContact[]> {
    const sid = await this.requireSid(instanceId);
    const contacts = await this.client.getContacts(sid).catch(() => []);
    return contacts
      .map((c): ProviderContact | null => {
        const jid = c.jid;
        if (!jid) return null;
        return {
          externalId: jid,
          phoneNumber: c.number ?? phoneFromJid(jid) ?? "",
          name: c.fullName ?? c.pushName ?? c.firstName ?? c.businessName ?? null,
        };
      })
      .filter((c): c is ProviderContact => c !== null);
  }

  /**
   * Se o mapa aponta para uma sessão que não existe mais (Novo QR Code, ou
   * o arquivo lido no boot desatualizado) e existe outra com o nome desta
   * instância pareada, passa a usar essa. Não cria sessão.
   */
  async reconcileSid(instanceId: string): Promise<{ sid: string | null; remapped: boolean }> {
    const current = this.getOrCreateState(instanceId).sid ?? (await this.mapping.getSid(instanceId));
    let sessions: Array<{ id: string; name?: string; state?: string; paired?: boolean }> = [];
    try {
      const list = await this.client.listSessions();
      sessions = list.sessions ?? [];
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_sessoes_indisponiveis", error: String(err) });
      if (current) this.getOrCreateState(instanceId).sid = current;
      return { sid: current, remapped: false };
    }
    const picked = pickAstraSession(sessions, { instanceId, currentSid: current });
    if (!picked) return { sid: null, remapped: false };
    if (picked.remapped) {
      await this.mapping.set(instanceId, picked.id);
      this.logger.warn({
        instanceId,
        event: "astracalls_sessao_reconciliada",
        sidAnterior: current,
        sid: picked.id,
      });
    } else if (current && sessions.length > 0 && !sessions.some((session) => session.id === current)) {
      this.logger.warn({ instanceId, event: "astracalls_sessao_ausente", sid: current });
    }
    this.getOrCreateState(instanceId).sid = picked.id;
    return { sid: picked.id, remapped: picked.remapped };
  }

  /**
   * Garante que o AstraCalls chama a nossa URL e que o circuito de entrega
   * está fechado. Compara sem registrar a URL (ela carrega o segredo).
   * Imagem sem GET de webhook recebe POST de novo; o aviso de regravação
   * sai uma vez por processo, não a cada volta.
   *
   * URL igual NÃO significa webhook vivo: depois de 100 falhas seguidas o
   * AstraCalls grava `state: "disabled"` (`too many consecutive failures`)
   * e não religa sozinho. `POST /webhook` responde 200 e não zera esse
   * estado — o reset é `POST /webhooks/reenable` com corpo `{}`. O circuito
   * aberto (`open`) também para a entrega. Os dois se resolvem por essa
   * rota, sem logout e sem QR — a sessão do WhatsApp continua pareada.
   */
  async ensureWebhook(instanceId: string): Promise<void> {
    if (!this.webhookUrl) {
      if (!this.webhookMissingLogged) {
        this.webhookMissingLogged = true;
        this.logger.warn({ event: "astracalls_webhook_url_ausente", instanceId });
      }
      return;
    }
    let sid: string;
    try {
      sid = await this.requireSid(instanceId);
    } catch {
      return;
    }
    await this.syncWebhookUrl(instanceId, sid);
    await this.recoverWebhookCircuit(instanceId, sid);
  }

  private async syncWebhookUrl(instanceId: string, sid: string): Promise<void> {
    if (!this.webhookUrl) return;
    let currentUrl: string | null = null;
    let consulted = false;
    try {
      const payload = await this.client.getWebhook(sid);
      consulted = true;
      currentUrl = webhookUrlFromPayload(payload);
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_webhook_consulta_falhou", error: String(err) });
    }
    if (consulted && currentUrl === this.webhookUrl) {
      this.webhookReady.add(instanceId);
      return;
    }
    try {
      await this.client.setWebhook(sid, this.webhookUrl);
      const already = this.webhookReady.has(instanceId);
      this.webhookReady.add(instanceId);
      if (!already) {
        this.logger.info({
          instanceId,
          event: "astracalls_webhook_reregistrado",
          tinhaUrl: Boolean(currentUrl),
        });
      }
    } catch (err) {
      this.webhookReady.delete(instanceId);
      this.logger.warn({ instanceId, sid, event: "astracalls_webhook_set_failed", error: String(err) });
    }
  }

  /**
   * Religa o webhook quando o circuito está aberto ou desabilitado.
   * Falha aqui não derruba a releitura: a próxima volta tenta de novo.
   */
  private async recoverWebhookCircuit(instanceId: string, sid: string): Promise<void> {
    let payload: unknown | null = null;
    try {
      payload = await this.client.getWebhookStatus(sid);
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_webhook_status_falhou", error: String(err) });
      return;
    }
    if (payload == null) return;
    const circuit = readWebhookCircuit(payload);
    if (!circuit.needsReset) return;
    try {
      await this.client.reenableWebhooks(sid);
      this.logger.warn({
        instanceId,
        event: "astracalls_webhook_reativado",
        estado: circuit.state,
        motivo: circuit.disabledReason,
        falhasSeguidas: circuit.consecutiveFailures,
      });
    } catch (err) {
      this.logger.warn({
        instanceId,
        event: "astracalls_webhook_reativar_falhou",
        estado: circuit.state,
        motivo: circuit.disabledReason,
        falhasSeguidas: circuit.consecutiveFailures,
        error: String(err),
      });
    }
  }

  /** Avisa se a fila de falha do webhook desta sessão tem itens. Não reenvia. */
  async noteWebhookDlq(instanceId: string): Promise<void> {
    let sid: string;
    try {
      sid = await this.requireSid(instanceId);
    } catch {
      return;
    }
    let count: number | null = null;
    try {
      count = await this.client.countWebhookDlq(sid);
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_dlq_consulta_falhou", error: String(err) });
      return;
    }
    if (count == null || count <= 0) {
      this.lastDlqCount.set(instanceId, 0);
      return;
    }
    if (this.lastDlqCount.get(instanceId) === count) return;
    this.lastDlqCount.set(instanceId, count);
    this.logger.warn({ instanceId, event: "astracalls_dlq_pendente", quantidade: count });
  }

  /**
   * Lê conversas e mensagens guardadas no AstraCalls a partir de `since`.
   * Mensagem dentro da janela ao vivo volta sem `historical` (a API dispara
   * automação uma vez). O resto volta marcado como histórico. Não lança:
   * chat que a imagem não sabe listar é pulado e avisado, sem o JID.
   */
  async pullStoredMessages(
    instanceId: string,
    opts: { since: Date; now?: Date; liveWindowMs: number; maxChats: number; maxPages: number },
  ): Promise<{ messages: NormalizedMessage[]; edits: AstraEditEvent[]; truncated: boolean }> {
    let sid: string;
    try {
      sid = await this.requireSid(instanceId);
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_sem_sessao", error: String(err) });
      return { messages: [], edits: [], truncated: false };
    }
    const sinceMs = opts.since.getTime();
    const nowMs = (opts.now ?? new Date()).getTime();
    let rawChats: unknown;
    try {
      rawChats = await this.client.getChats(sid);
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_chats_indisponiveis", error: String(err) });
      return { messages: [], edits: [], truncated: false };
    }
    const chats = Array.isArray(rawChats) ? rawChats : unwrapAstraList(rawChats);
    const candidates: Array<{ jid: string; timestampMs: number | null }> = [];
    for (const chat of chats) {
      const record = asRecord(chat);
      if (!record) continue;
      const jid = asString(record.chat) ?? asString(record.id);
      if (!jid) continue;
      const normalized = normalizeJid(jid);
      if (chatIsIgnored(normalized, asString(record.type))) continue;
      const ts = chatActivityMs(record);
      if (ts != null && ts < sinceMs) continue;
      candidates.push({ jid, timestampMs: ts });
    }
    // O teto corta os MAIS RECENTES, não os primeiros da lista: a ordem do
    // AstraCalls não é contrato, e um chip com mais chats ativos que o teto
    // deixava os movimentados de fora.
    const picked = selectChatsByRecentActivity(candidates, opts.maxChats);
    const selected = picked.jids;
    let truncated = picked.truncated;
    const messages: NormalizedMessage[] = [];
    const edits: AstraEditEvent[] = [];
    const seen = new Set<string>();
    let failedChats = 0;
    for (const jid of selected) {
      const page = await this.readChatSince(instanceId, sid, jid, sinceMs, opts.maxPages);
      if (page.failed) failedChats += 1;
      if (page.truncated) truncated = true;
      for (const raw of page.items) {
        const data = prepareStoredMessage(raw);
        if (!data) continue;
        const ts = messageTimestampMs(data.timestamp);
        if (ts == null || ts < sinceMs) continue;
        // Edição guardada é atualização da ORIGINAL, como no webhook. Lida
        // como mensagem, ela virava uma linha nova (o id é o do registro de
        // edição, não o da original) e a edição perdida pelo webhook nunca
        // era recuperada.
        if (asBool(data.edited)) {
          const edit = parseAstraEdit(instanceId, data);
          if (edit?.newText) edits.push(edit);
          continue;
        }
        const historical = recoveredMessageIsHistorical(ts, nowMs, opts.liveWindowMs);
        const normalized = parseInboundMessage(
          instanceId,
          data,
          historical ? () => null : (item) => this.buildDownload(sid, item),
          { skipMedia: historical },
        );
        if (!normalized || seen.has(normalized.externalMessageId)) continue;
        seen.add(normalized.externalMessageId);
        normalized.historical = historical;
        messages.push(normalized);
      }
    }
    if (failedChats > 0) {
      this.logger.warn({
        instanceId,
        event: "astracalls_mensagens_indisponiveis",
        chats: failedChats,
      });
    }
    // A lista do AstraCalls vem da mais nova para a mais velha. Aplicadas
    // nessa ordem, duas edições da mesma mensagem terminariam no texto da
    // PRIMEIRA. Da mais velha para a mais nova, a última vence.
    edits.sort((a, b) => a.editedAt.getTime() - b.editedAt.getTime());
    return { messages, edits, truncated };
  }

  private async readChatSince(
    instanceId: string,
    sid: string,
    jid: string,
    sinceMs: number,
    maxPages: number,
  ): Promise<{ items: unknown[]; failed: boolean; truncated: boolean }> {
    const pageSize = 50;
    const items: unknown[] = [];
    try {
      for (let page = 0; page < maxPages; page += 1) {
        const body = await this.client.getChatMessages(sid, jid, {
          limit: pageSize,
          offset: page * pageSize,
          raw: true,
        });
        const list = unwrapAstraList(body);
        if (list.length === 0) break;
        items.push(...list);
        const oldest = asRecord(list[list.length - 1]);
        const oldestMs = oldest ? messageTimestampMs(oldest.timestamp) : null;
        if (list.length < pageSize || (oldestMs != null && oldestMs < sinceMs)) break;
        if (page === maxPages - 1) return { items, failed: false, truncated: true };
      }
      return { items, failed: false, truncated: false };
    } catch (err) {
      if (err instanceof AstraCallsHttpError && (err.status === 404 || err.status === 405)) {
        return { items, failed: true, truncated: false };
      }
      this.logger.warn({ instanceId, event: "astracalls_chat_mensagens_falhou", error: String(err) });
      return { items, failed: true, truncated: false };
    }
  }

  async shutdownAll(): Promise<void> {
    this.sse.stop();
    this.sseStarted = false;
    this.states.clear();
  }

  // ---------------------------------------------------------------------------
  // Recebimento: webhook (mensagens/receipt) e SSE (QR, auth, chamadas).
  // ---------------------------------------------------------------------------

  /**
   * Chamado pela rota de webhook da API. Nunca lança — só loga e ignora.
   * Espera o mapa sid→instância carregar: no boot o arquivo ainda está
   * sendo lido e, sem essa espera, todo evento caía em
   * `astracalls_webhook_unknown_session` e a mensagem se perdia.
   */
  handleWebhook(payload: unknown): void {
    void this.handleWebhookAsync(payload);
  }

  /** Último evento entregue pelo webhook desta instância, desde que a API subiu. */
  lastWebhookAt(instanceId: string): Date | null {
    const at = this.webhookSeenAt.get(instanceId);
    return at != null ? new Date(at) : null;
  }

  private async handleWebhookAsync(payload: unknown): Promise<void> {
    try {
      await this.mapping.preload();
    } catch (err) {
      this.logger.warn({ event: "astracalls_mapping_preload_failed", error: String(err) });
    }
    const envelope = asRecord(payload);
    if (!envelope) return;
    const sid = asString(envelope.session);
    const event = asString(envelope.event);
    const data = asRecord(envelope.data);
    if (!sid || !event) return;
    const instanceId = this.mapping.getInstanceIdSync(sid);
    if (!instanceId) {
      this.logger.warn({ sid, event: "astracalls_webhook_unknown_session", type: event });
      return;
    }
    // Entrega AO VIVO (webhook, ou o SSE se um dia espelhar mensagens). A
    // releitura não passa por aqui, então não finge que o webhook está vivo.
    this.webhookSeenAt.set(instanceId, Date.now());
    try {
      switch (event) {
        case "message": {
          if (!data) return;
          // Edição do cliente: chega no PRÓPRIO `message` com edited/editedId.
          // É atualização da ORIGINAL (achada por editedId), nunca linha nova —
          // e o endpoint já entrega o texto em claro (inclusive a edição
          // cifrada), então `message-edit-encrypted` nunca é emitido.
          if (asBool(data.edited)) {
            const edit = parseAstraEdit(instanceId, data);
            if (edit) {
              // O texto novo mora no `raw` (o `data.text` do topo vem vazio na
              // edição) — sem isto a mensagem editada era gravada em branco.
              // Diagnóstico sem conteúdo: se a extração falhar, os CAMINHOS das
              // chaves do raw permitem reconhecer o formato sem logar o texto.
              if (!edit.newText) {
                const raw = asRecord(data.raw);
                this.logger.warn({
                  instanceId,
                  event: "astracalls_edit_without_text",
                  editedId: edit.targetExternalMessageId,
                  rawKeys: raw ? Object.keys(raw) : [],
                });
              }
              this.emit("message-edited", edit);
            }
            return;
          }
          const normalized = parseInboundMessage(instanceId, data, (d) => this.buildDownload(sid, d));
          if (normalized) this.emit("message", normalized);
          return;
        }
        case "deleted": {
          // Contato apagou a mensagem para todos: atualiza a ORIGINAL por id.
          if (!data) return;
          const chat = asString(data.chat);
          const id = asString(data.id);
          if (chat && id) {
            this.emit("message-deleted", {
              instanceId,
              externalChatId: normalizeJid(chat),
              targetExternalMessageId: id,
            });
          }
          return;
        }
        case "reaction": {
          if (!data) return;
          const chat = asString(data.chat);
          const messageId = asString(data.messageId);
          const reactor = asString(data.reactor);
          if (!chat || !messageId || !reactor) return;
          const removed = asBool(data.removed);
          // fromMe = quem reagiu é o próprio número (compara pelo telefone real).
          const ownPhone = this.getOrCreateState(instanceId).phoneNumber;
          const reactorPhone = asString(data.reactorPhone);
          this.emit("message-reaction", {
            instanceId,
            externalChatId: normalizeJid(chat),
            targetExternalMessageId: messageId,
            emoji: removed ? "" : asString(data.emoji) ?? "",
            senderExternalId: normalizeJid(reactor),
            senderName: asString(data.reactorName),
            fromMe: !!ownPhone && reactorPhone === ownPhone,
          });
          return;
        }
        case "receipt": {
          // Confirmação de entrega/leitura → status da mensagem. `type` é o
          // nível: "" = enviado, delivered, read, played (áudio/vídeo tocado).
          if (!data) return;
          const chat = asString(data.chat);
          const status = this.mapReceiptStatus(asString(data.type));
          if (!chat || !status) return;
          const externalChatId = normalizeJid(chat);
          const ids = Array.isArray(data.ids) ? data.ids : [];
          for (const raw of ids) {
            const id = asString(raw);
            if (id) this.emit("message-status", { instanceId, externalChatId, externalMessageId: id, status });
          }
          return;
        }
        case "poll_vote": {
          // Voto decifrado pelo AstraCalls: `selectedNames` é a seleção ATUAL
          // completa do votante (o WhatsApp reenvia tudo a cada mudança).
          if (!data) return;
          const chat = asString(data.chat);
          const pollId = asString(data.pollMessageId);
          if (!chat || !pollId) return;
          const voter = asString(data.voter);
          this.emit("poll-vote", {
            instanceId,
            externalChatId: normalizeJid(chat),
            pollExternalMessageId: pollId,
            voterExternalId: voter ? normalizeJid(voter) : null,
            voterPhone: asString(data.voterPhone),
            voterName: asString(data.voterName) ?? asString(data.pushName),
            selectedNames: Array.isArray(data.selectedNames)
              ? data.selectedNames.map((n) => asString(n)).filter((n): n is string => !!n)
              : [],
            at: astraTimestampToDate(asNumber(data.timestamp)),
          });
          return;
        }
        case "group_participants": {
          // Alguém entrou, saiu ou virou admin: relê os grupos do número.
          // O payload não é traduzido participante a participante de
          // propósito — a lista do /groups é a fonte já normalizada, e uma
          // segunda leitura do mesmo dado divergiria dela.
          this.logger.info({ instanceId, event: "astracalls_group_participants" });
          this.requestGroupSync(instanceId);
          return;
        }
        default:
          this.logger.debug({ instanceId, event: "astracalls_webhook_ignored", type: event });
      }
    } catch (err) {
      this.logger.warn({ instanceId, event: "astracalls_webhook_handle_failed", error: String(err) });
    }
  }

  /** Nível de confirmação do WhatsApp → MessageStatus; null = ignorar. */
  private mapReceiptStatus(type: string | null): MessageStatus | null {
    switch (type) {
      case "":
        return "sent";
      case "delivered":
        return "delivered";
      case "read":
      case "played":
        return "read";
      default:
        return null;
    }
  }

  /**
   * Baixa a mídia recebida. Preferimos `base64`/`url` quando vierem no payload
   * (evita uma ida à rede); senão usamos a rota de mídia do AstraCalls
   * (`/messages/{id}/media`, bytes já decifrados — P0#1 resolvido), só para
   * tipos de mídia. Devolve null quando não há o que baixar (texto etc.).
   */
  private buildDownload(sid: string, data: Record<string, unknown>): (() => Promise<Buffer>) | null {
    const base64 = asString(data.base64);
    if (base64) {
      const clean = base64.replace(/^data:[^;]+;base64,/, "");
      return () => Promise.resolve(Buffer.from(clean, "base64"));
    }
    const url = asString(data.url) ?? asString(data.mediaUrl);
    if (url) {
      const apiKey = this.client.key;
      const sameHost = url.startsWith(this.client.baseUrl);
      return async () => {
        const response = await fetch(url, sameHost ? { headers: { "X-API-Key": apiKey } } : undefined);
        if (!response.ok) throw new Error(`Falha ao baixar mídia (HTTP ${response.status})`);
        return Buffer.from(await response.arrayBuffer());
      };
    }
    const type = messageTypeFromAstra(asString(data.type));
    const id = asString(data.id) ?? asString(data.messageId);
    const isMedia =
      type === "image" ||
      type === "audio" ||
      type === "video" ||
      type === "document" ||
      type === "sticker";
    if (isMedia && id) {
      return () => this.client.fetchMedia(sid, id);
    }
    return null;
  }

  private handleSseEvent(event: AstraSseEvent): void {
    const type = asString(event.type);
    if (!type) return;
    try {
      switch (type) {
        case "session-qr":
        case "auth-state":
          void this.handleAuthEvent(event);
          return;
        case "session-list":
          this.handleSessionList(event);
          return;
        case "incoming":
          // Chamada tocando.
          this.logCallEvent(event, type);
          this.emitCall(event, "ringing");
          return;
        case "call-status": {
          this.logCallEvent(event, type);
          const callStatus = (asString(event.status) ?? "").toLowerCase();
          if (callStatus === "connected") {
            this.emitCall(event, "accepted");
            return;
          }
          // Progresso da chamada de SAÍDA: o aparelho do cliente tocando é o
          // que separa "chamando" de "tocando". Na recebida, o "tocando" já
          // veio pelo `incoming`, e repeti-lo aqui não acrescenta nada.
          const callId = asString(event.id) ?? "";
          if (callStatus === "ringing" && this.outboundCallIds.has(callId)) {
            this.emitCall(event, "ringing", { remoteRinging: true });
          } else if (callId && !this.outboundCallIds.has(callId) && !this.activeCalls.has(callId)) {
            this.rememberPendingCallStatus(callId, event);
          }
          return;
        }
        case "call-ended": {
          this.logCallEvent(event, type);
          const callId = asString(event.id) ?? "";
          const accepted = this.activeCalls.get(callId)?.accepted ?? false;
          const rawReason = asString(event.reason);
          const { reason, recognized } = callEndReasonFromProvider({
            reason: rawReason,
            accepted,
            endedByUs: this.endedByUs.has(callId),
            direction:
              this.activeCalls.get(callId)?.direction ??
              (this.outboundCallIds.has(callId) ? "outbound" : undefined),
          });
          if (!recognized) {
            // Motivo que não conhecemos vira "Falha na ligação" na tela, e o
            // texto técnico fica AQUI — é o que se ensina ao mapeamento.
            this.logger.warn({ event: "astracalls_call_unknown_reason", callId, reason: rawReason });
          }
          // Atendida-e-encerrada vira `ended` (terminal, mas conta como
          // atendida no registro); recusada continua recusada; o resto é
          // "perdida" no filtro antigo, com o motivo refinando a linha.
          const status = accepted ? "ended" : reason === "rejected" ? "rejected" : "missed";
          this.emitCall(event, status, { endReason: reason });
          this.outboundCallIds.delete(callId);
          this.outboundCallOrigin.delete(callId);
          this.endedByUs.delete(callId);
          this.pendingCallStatus.delete(callId);
          return;
        }
        case "incoming-claimed":
          // Outra aba/instância assumiu a chamada — só registra.
          this.logger.debug({ event: "astracalls_call_claimed" });
          return;
        case "message": {
          // Via redundante: o SSE de hoje leva QR, auth e chamada, não
          // mensagem. Se uma versão passar a espelhar o webhook aqui, a
          // mensagem entra pelo mesmo parser — e o id deduplica com o POST.
          const sid = asString(event.sessionId) ?? asString(event.session);
          const data = asRecord(event.data) ?? asRecord(event.message);
          if (!sid || !data) return;
          this.handleWebhook({ session: sid, event: "message", data });
          return;
        }
        default:
          return;
      }
    } catch (err) {
      this.logger.warn({ event: "astracalls_sse_handle_failed", type, error: String(err) });
    }
  }

  /**
   * Teto de memória: `call-status` de chamada que nunca virou nossa (discagem
   * que falhou do nosso lado, evento de outro cliente do AstraCalls) não pode
   * se acumular para sempre. 200 cobre com folga as discagens em andamento.
   */
  private rememberPendingCallStatus(callId: string, event: AstraSseEvent): void {
    this.pendingCallStatus.delete(callId);
    this.pendingCallStatus.set(callId, event);
    while (this.pendingCallStatus.size > 200) {
      const oldest = this.pendingCallStatus.keys().next().value;
      if (oldest === undefined) break;
      this.pendingCallStatus.delete(oldest);
    }
  }

  private async handleAuthEvent(event: AstraSseEvent): Promise<void> {
    const sid = asString(event.sessionId);
    if (!sid) return;
    const instanceId = this.mapping.getInstanceIdSync(sid);
    if (!instanceId) return;
    const state = this.getOrCreateState(instanceId);
    const paired = asBool(event.paired);
    const authState = asString(event.state);
    const qr = asString(event.qr);

    if (paired || authState === "open") {
      state.qrDataUrl = null;
      this.setStatus(instanceId, "connected");
      return;
    }
    if (qr) {
      // O campo `qr` é a STRING do WhatsApp (URL de dispositivos vinculados);
      // rendemos em imagem para satisfazer QrCodeEvent.qrDataUrl.
      const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      state.qrDataUrl = dataUrl;
      this.setStatus(instanceId, "qr_required");
      this.emit("qr", { instanceId, qrDataUrl: dataUrl });
    }
  }

  private handleSessionList(event: AstraSseEvent): void {
    const sessions = Array.isArray(event.sessions) ? event.sessions : [];
    for (const raw of sessions) {
      const s = asRecord(raw);
      if (!s) continue;
      const sid = asString(s.id);
      if (!sid) continue;
      const instanceId = this.mapping.getInstanceIdSync(sid);
      if (!instanceId) continue;
      const state = this.getOrCreateState(instanceId);
      const jid = asString(s.jid);
      if (jid) state.phoneNumber = phoneFromJid(jid);
      this.setStatus(instanceId, this.mapSessionState(asString(s.state) ?? undefined));
    }
  }

  /** Traduz um evento de chamada do SSE em CallEvent e emite. */
  /**
   * Log estruturado de TODO evento de chamada que chega do AstraCalls, em
   * ordem, sem telefone nem nome: tipo, status, motivo cru e o id. É o rastro
   * que responde "o que o provedor mandou entre discar e atender" em minutos.
   */
  private logCallEvent(event: AstraSseEvent, type: string): void {
    this.logger.info({
      event: "call_progress",
      step: type,
      callId: asString(event.id),
      status: asString(event.status),
      reason: asString(event.reason),
      direction: this.outboundCallIds.has(asString(event.id) ?? "") ? "outbound" : undefined,
      keys: Object.keys(event).sort().join(","),
    });
  }

  private emitCall(
    event: AstraSseEvent,
    status: "ringing" | "accepted" | "ended" | "rejected" | "missed",
    extra?: { endReason?: CallEndReason; remoteRinging?: boolean },
  ): void {
    const sid = asString(event.sessionId);
    if (!sid) return;
    const instanceId = this.mapping.getInstanceIdSync(sid);
    if (!instanceId) return;
    const callId = asString(event.id) ?? "";

    // Peer pode chegar em campos diferentes conforme o evento; aceitamos todos.
    const peer =
      asString(event.peer) ??
      asString(event.from) ??
      asString(event.jid) ??
      asString(event.chat) ??
      "";
    let externalChatId = peer ? normalizeJid(peer) : "";
    let fromPhone =
      asString(event.phone) ??
      asString(event.callerPhone) ??
      asString(event.peerPhone) ??
      phoneFromJid(externalChatId);
    let isVideo = asBool(event.video);

    // Chamada que discamos a partir de uma conversa: ela vence o `peer`.
    const origin = callId ? this.outboundCallOrigin.get(callId) : undefined;
    if (origin) {
      externalChatId = origin.externalChatId;
      fromPhone = origin.phone || fromPhone;
    }

    // O evento não trouxe o peer (típico do call-ended): reusa a identidade
    // aprendida no início da chamada, para todos os eventos caírem no MESMO
    // ticket em vez de um novo (ou de id vazio).
    const cached = callId ? this.activeCalls.get(callId) : undefined;
    if (!externalChatId && cached) externalChatId = cached.externalChatId;
    // Fim que chegou antes de o startCall confirmar o id: o peer só existe no
    // `call-status` guardado.
    const pending = callId && !externalChatId ? this.pendingCallStatus.get(callId) : undefined;
    if (!externalChatId && pending) {
      const pendingPeer = asString(pending.peer) ?? asString(pending.from) ?? asString(pending.jid) ?? "";
      if (pendingPeer) externalChatId = normalizeJid(pendingPeer);
      if (!fromPhone) fromPhone = phoneFromJid(externalChatId);
    }
    if (!fromPhone && cached) fromPhone = cached.fromPhone;
    if (!isVideo && cached) isVideo = cached.isVideo;
    const fromExternalId = externalChatId || cached?.fromExternalId || null;

    // Sem nenhuma identidade (peer vazio e nada em cache): não há para quem
    // abrir ticket. Ignorar é melhor que criar uma conversa de id vazio.
    if (!externalChatId) {
      this.logger.warn({ instanceId, event: "astracalls_call_without_peer", callId, status });
      return;
    }

    // Direção: chamada recebida começa por `incoming` (status "ringing").
    // Sem `incoming` antes, é chamada que NÓS fizemos (outbound). Uma vez
    // sabida, fica no cache para os eventos seguintes (accept/ended) manterem.
    const direction: "inbound" | "outbound" =
      cached?.direction ??
      (this.outboundCallIds.has(callId) ? "outbound" : status === "ringing" ? "inbound" : "outbound");

    // Marca o instante em que atendeu, para calcular a duração no fim.
    const acceptedAtMs =
      cached?.acceptedAtMs ??
      (status === "accepted" ? (asNumber(event.startedAt) ?? Date.now()) : null);

    const accepted = status === "accepted" || (cached?.accepted ?? false);

    // Id da gravação. O AstraCalls NÃO manda um id nos eventos (confirmado no
    // tráfego real: incoming/call-status/call-ended não trazem campo de
    // gravação) — a gravação é buscada em `/recordings/{callId}`, ou seja, a
    // CHAVE é o próprio id da chamada. Só existe gravação de chamada ATENDIDA:
    // perdida/recusada não tem áudio. Aceitamos ainda um campo explícito, caso
    // uma versão futura passe a mandar.
    const recordingId =
      asString(event.recordingId) ??
      asString(event.recording_id) ??
      asString(event.recording) ??
      cached?.recordingId ??
      (accepted && callId ? callId : null);

    if (callId) {
      this.activeCalls.set(callId, {
        externalChatId,
        fromExternalId,
        fromPhone,
        isVideo,
        accepted,
        direction,
        recordingId,
        acceptedAtMs,
      });
    }

    const ts = asNumber(event.offeredAt) ?? asNumber(event.startedAt) ?? asNumber(event.endedAt);

    // Duração: o provider manda pronta, ou calculamos de atendida→encerrada.
    let durationSeconds = asNumber(event.duration) ?? asNumber(event.durationSeconds) ?? null;
    if (durationSeconds === null) {
      const durationMs = asNumber(event.durationMs);
      if (durationMs !== null) durationSeconds = Math.round(durationMs / 1000);
    }
    if (durationSeconds === null && acceptedAtMs && asNumber(event.endedAt)) {
      const endedAt = asNumber(event.endedAt);
      if (endedAt) durationSeconds = Math.max(0, Math.round((endedAt - acceptedAtMs) / 1000));
    }

    this.emit("call", {
      instanceId,
      callId,
      externalChatId,
      fromExternalId,
      fromPhone,
      isVideo,
      isGroup: externalChatId.includes("@g.us"),
      status,
      direction,
      recordingId,
      durationSeconds,
      endReason: extra?.endReason ?? null,
      ...(extra?.remoteRinging ? { remoteRinging: true } : {}),
      timestamp: astraTimestampToDate(ts),
    });

    // Chamada terminou: esquece a identidade para não vazar memória. Só os
    // estados TERMINAIS limpam — `accepted` chega no meio da chamada (atendida)
    // e precisa do cache até o `ended`/`rejected`/`missed` do encerramento.
    if (callId && (status === "rejected" || status === "missed" || status === "ended")) {
      this.activeCalls.delete(callId);
    }
  }

  private toResult(result: { id?: string; timestamp?: number }): MessageResult {
    return {
      externalMessageId: result.id ?? `local-${Date.now()}`,
      timestamp: astraTimestampToDate(result.timestamp ?? null),
    };
  }
}
