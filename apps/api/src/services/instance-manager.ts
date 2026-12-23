import type { PrismaClient, Prisma } from "@azvchat/database";
import type {
  ProviderContact,
  ProviderChat,
  ProviderGroup,
  PollVotes,
} from "@azvchat/shared";
import {
  CALL_END_REASON_LABELS,
  RealtimeEvents,
  messageSideEffectsAllowed,
  readMessageSecret,
  withTeamMemberMark,
  type CallEvent,
  type CallIncomingPayload,
  type NormalizedMessage,
} from "@azvchat/shared";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import { decryptEditedText } from "@azvchat/whatsapp";
import type { Server } from "socket.io";
import type { Logger } from "pino";
import { conversationAudience, instanceAudience } from "../realtime/socket.js";
import { emitConversationUpdated } from "../lib/conversation-events.js";
import { serializeConversation, serializeMessage, serializePinnedItems } from "../lib/serialize.js";
import { resolveCallerIdentity } from "../lib/call-identity.js";
import { handleCrmClientReply } from "../lib/crm-follow-up.js";
import { resolveConversationPersonName } from "../lib/person-profile.js";
import { pinnedItemsIfMessagePinned, unpinMessageIfPinned } from "../lib/pinned-items.js";
import { extensionFromMime, type MediaStorage } from "../lib/media-storage.js";
import { handleInboundMessage, handleOutboundMessage } from "../lib/follow-up-engine.js";
import { handleBroadcastInbound } from "../lib/broadcast.js";
import { findTeamMemberByPhone, type TeamMember } from "../lib/team-phone.js";
import type { MessageIngestService } from "./message-ingest.js";
import type { AuditService } from "../modules/audit/service.js";
import type { AutomationEngine } from "./automation/engine.js";
import type { AzevedoOsClient } from "./azevedo-os-client.js";
import { GroupSyncCoordinator } from "./group-sync.js";

/** Intervalo entre downloads de foto para não sobrecarregar o WhatsApp. */
const AVATAR_FETCH_DELAY_MS = 300;
/** Máximo de fotos buscadas por rodada de backfill. */
const AVATAR_BACKFILL_LIMIT = 300;
/** Máximo de participantes consultados por abertura de grupo. */
const PARTICIPANT_AVATAR_LIMIT = 80;
/** Textos exibidos para cada desfecho de chamada. */
const CALL_LABELS: Record<string, (isVideo: boolean) => string> = {
  ringing: (isVideo) => (isVideo ? "Chamada de vídeo recebida" : "Chamada de voz recebida"),
  accepted: (isVideo) => (isVideo ? "Chamada de vídeo atendida" : "Chamada de voz atendida"),
  // Encerrada depois de atendida = atendida (chamada completa), não perdida.
  ended: (isVideo) => (isVideo ? "Chamada de vídeo atendida" : "Chamada de voz atendida"),
  rejected: (isVideo) => (isVideo ? "Chamada de vídeo recusada" : "Chamada de voz recusada"),
  missed: (isVideo) => (isVideo ? "Chamada de vídeo perdida" : "Chamada de voz perdida"),
};

/**
 * Rótulo da linha de chamada na conversa. A chamada de SAÍDA tem o motivo do
 * fim no texto ("não atendeu", "ocupado"), porque é o que muda o próximo passo
 * de quem ligou; a recebida mantém os rótulos de sempre.
 */
function callLabel(event: CallEvent): string {
  if (event.direction === "outbound") {
    const kind = event.isVideo ? "Chamada de vídeo" : "Chamada de voz";
    if (event.status === "accepted" || event.status === "ended") return `${kind} realizada`;
    if (event.status === "ringing") return `${kind} realizada (chamando)`;
    const reason = event.endReason ? CALL_END_REASON_LABELS[event.endReason].toLowerCase() : "não atendida";
    return `${kind} realizada: ${reason}`;
  }
  return (CALL_LABELS[event.status] ?? CALL_LABELS.ringing)?.(event.isVideo) ?? "Chamada";
}

/** Revalida a foto de um participante no máximo a cada 7 dias. */
const PARTICIPANT_AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Orquestra o ciclo de vida das instâncias de WhatsApp:
 * - liga eventos do provider a persistência e tempo real;
 * - retoma sessões após restart do backend;
 * - mantém cache instanceId -> organizationId.
 *
 * Consome EXCLUSIVAMENTE a interface WhatsAppProvider.
 */
export class InstanceManager {
  private readonly orgByInstance = new Map<string, string>();
  /**
   * Sincronização de grupos pedida daqui (ver `services/group-sync.ts`): o
   * provider do AstraCalls não manda grupo nenhum sozinho, e sem isto grupo
   * criado depois da troca de provider ficava sem participantes e sem "@".
   */
  private readonly groupSync = new GroupSyncCoordinator((instanceId) =>
    this.withOrg(instanceId, (organizationId) => this.fetchAndSyncGroups(instanceId, organizationId)),
  );
  /** Conversas sem foto disponível — evita repetir download a cada evento. */
  private readonly avatarsUnavailable = new Set<string>();
  private avatarSyncRunning = false;
  /**
   * Importação histórica não manda `message:new` (isso tocaria o aviso e
   * piscaria o título para cada mensagem antiga). Um `conversation:updated`
   * por conversa, depois que o lote acalma, atualiza a prévia da lista.
   */
  private readonly historicalRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** AstraCalls: ao conectar, puxa o histórico que o webhook não entregou. */
  private onConnectedHook: ((instanceId: string) => void) | null = null;

  setOnConnected(hook: (instanceId: string) => void): void {
    this.onConnectedHook = hook;
  }

  constructor(
    private readonly prisma: PrismaClient,
    private readonly provider: WhatsAppProvider,
    private readonly ingest: MessageIngestService,
    private readonly io: Server,
    private readonly audit: AuditService,
    private readonly storage: MediaStorage,
    private readonly logger: Logger,
    /** Motor de automações (construtor visual de fluxos) — acionado logo depois que a mensagem é gravada. */
    private readonly automation: AutomationEngine,
    /**
     * Só para o motor de Follow-up Automático resolver `{{empresa.*}}` nas
     * mensagens que ele manda sozinho — nada aqui muda o que já existia.
     */
    private readonly azevedoOs: AzevedoOsClient,
    /**
     * Motor do atendimento por IA. Opcional para os testes que sobem o
     * instance-manager sem IA; em produção é sempre passado. Avisado DEPOIS
     * da publicação em tempo real: a mensagem já está no banco e na tela
     * antes de qualquer agente pensar em responder.
     */
    private readonly aiRuntime?: {
      onInboundMessage(input: { organizationId: string; conversationId: string; messageId: string }): void;
      /** Alguém da equipe escreveu pelo celular: a IA para (ver `lib/team-phone.ts`). */
      onTeamMemberMessage?(input: {
        organizationId: string;
        conversationId: string;
        userId: string;
        userName: string;
      }): Promise<void>;
      /** A equipe respondeu pelo aparelho do próprio chip: a IA para (ver `lib/own-sends.ts`). */
      onOwnDeviceMessage?(input: { organizationId: string; conversationId: string }): Promise<void>;
    },
    /**
     * Motor dos disparos em massa. Opcional pelo mesmo motivo do `aiRuntime`
     * (testes que sobem o instance-manager sem ele). A ingestão NÃO sabe o
     * que é campanha: ela só avisa que chegou mensagem, e quem decide se
     * aquilo é resposta a um disparo é `handleBroadcastInbound`.
     */
    private readonly broadcast?: {
      handleReply(input: {
        organizationId: string;
        campaignId: string;
        conversationId: string;
        phone: string;
        contactName: string | null;
      }): Promise<void>;
    },
    /**
     * Maya no WhatsApp (`services/maya-whatsapp.ts`). Opcional pelo mesmo
     * motivo dos dois acima. Ela mesma decide se a mensagem é com ela (grupo
     * e número configurados); daqui só sai o aviso de que chegou mensagem.
     */
    private readonly maya?: {
      ehOGrupo(conversation: { type: string; externalChatId: string; title: string; customTitle: string | null }): boolean;
      onInboundMessage(input: {
        conversation: {
          id: string;
          organizationId: string;
          whatsappInstanceId: string;
          externalChatId: string;
          type: string;
          title: string;
          customTitle: string | null;
          archivedAt: Date | null;
        };
        senderPhone: string | null;
        content: string | null;
        audio?: {
          id: string;
          type: string;
          content: string | null;
          mediaUrl: string | null;
          mimeType: string | null;
          filename: string | null;
          metadata: unknown;
        } | null;
      }): void;
    },
    /**
     * Registro do que o próprio AZVCHAT acabou de enviar (`lib/own-sends.ts`).
     * Sem ele, mensagem de saída que chega pelo recebimento não para a IA:
     * não haveria como separar a resposta digitada no aparelho do chip do
     * eco do que a própria IA mandou, e errar para o lado de parar
     * derrubaria a IA a cada resposta dela.
     */
    private readonly ownSends?: {
      isOwnSend(instanceId: string, chatId: string, externalMessageId: string): Promise<boolean>;
    },
  ) {}

  /** Pacote de dependências que o motor de follow-up pede. */
  private followUpDeps() {
    return { prisma: this.prisma, io: this.io, logger: this.logger, provider: this.provider, azevedoOs: this.azevedoOs };
  }

  wireProviderEvents(): void {
    this.provider.on("status", (event) => {
      void this.handleStatus(event.instanceId, event.status, event.phoneNumber ?? null, event.reason);
    });

    this.provider.on("qr", (event) => {
      void this.withOrg(event.instanceId, (organizationId) => {
        this.io.to(instanceAudience(organizationId, event.instanceId)).emit(RealtimeEvents.InstanceQr, {
          instanceId: event.instanceId,
          qrDataUrl: event.qrDataUrl,
        });
      });
    });

    this.provider.on("message", (message) => {
      void this.acceptProviderMessage(message);
    });
    this.provider.on("message-status", (update) => {
      void this.withOrg(update.instanceId, async (organizationId) => {
        const conversation = await this.prisma.conversation.findUnique({
          where: {
            whatsappInstanceId_externalChatId: {
              whatsappInstanceId: update.instanceId,
              externalChatId: update.externalChatId,
            },
          },
          select: {
            id: true,
            whatsappInstanceId: true,
            departmentId: true,
            assignedUserId: true,
          },
        });
        if (!conversation) return;
        const message = await this.prisma.message.findUnique({
          where: {
            conversationId_externalMessageId: {
              conversationId: conversation.id,
              externalMessageId: update.externalMessageId,
            },
          },
          select: { id: true, status: true },
        });
        if (!message) return;
        // Nunca regride status (read -> delivered).
        const order = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 4 } as const;
        if (order[update.status] <= order[message.status as keyof typeof order]) return;
        await this.prisma.message.update({
          where: { id: message.id },
          data: { status: update.status },
        });
        this.io.to(conversationAudience(organizationId, conversation)).emit(RealtimeEvents.MessageStatus, {
          conversationId: conversation.id,
          messageId: message.id,
          status: update.status,
        });
      });
    });

    this.provider.on("message-reaction", (reaction) => {
      void this.withOrg(reaction.instanceId, async (organizationId) => {
        const conversation = await this.prisma.conversation.findUnique({
          where: {
            whatsappInstanceId_externalChatId: {
              whatsappInstanceId: reaction.instanceId,
              externalChatId: reaction.externalChatId,
            },
          },
          select: {
            id: true,
            whatsappInstanceId: true,
            departmentId: true,
            assignedUserId: true,
          },
        });
        if (!conversation) return;
        const message = await this.prisma.message.findUnique({
          where: {
            conversationId_externalMessageId: {
              conversationId: conversation.id,
              externalMessageId: reaction.targetExternalMessageId,
            },
          },
          select: { id: true },
        });
        if (!message) return;

        if (reaction.emoji) {
          await this.prisma.messageReaction.upsert({
            where: {
              messageId_senderExternalId: {
                messageId: message.id,
                senderExternalId: reaction.senderExternalId,
              },
            },
            update: { emoji: reaction.emoji, senderName: reaction.senderName },
            create: {
              messageId: message.id,
              emoji: reaction.emoji,
              senderExternalId: reaction.senderExternalId,
              senderName: reaction.senderName,
              fromMe: reaction.fromMe,
            },
          });
        } else {
          // Emoji vazio = reação removida
          await this.prisma.messageReaction.deleteMany({
            where: { messageId: message.id, senderExternalId: reaction.senderExternalId },
          });
        }

        const reactions = await this.prisma.messageReaction.findMany({
          where: { messageId: message.id },
        });
        this.io
          .to(conversationAudience(organizationId, conversation))
          .emit(RealtimeEvents.MessageReaction, {
          conversationId: conversation.id,
          messageId: message.id,
          reactions: reactions.map((entry) => ({
            emoji: entry.emoji,
            senderName: entry.senderName,
            fromMe: entry.fromMe,
          })),
        });
      });
    });

    // Voto em enquete — atualiza os votos gravados na PRÓPRIA mensagem da
    // enquete (metadata.votes), sem linha nova. O AstraCalls já entrega o voto
    // decifrado; guardamos UMA entrada por votante (a seleção atual dele
    // substitui a anterior) e emitimos message:updated para a tela reapurar.
    this.provider.on("poll-vote", (event) => {
      void this.withOrg(event.instanceId, async (organizationId) => {
        const conversation = await this.prisma.conversation.findUnique({
          where: {
            whatsappInstanceId_externalChatId: {
              whatsappInstanceId: event.instanceId,
              externalChatId: event.externalChatId,
            },
          },
          select: { id: true, whatsappInstanceId: true, departmentId: true, assignedUserId: true },
        });
        if (!conversation) return;
        const message = await this.prisma.message.findUnique({
          where: {
            conversationId_externalMessageId: {
              conversationId: conversation.id,
              externalMessageId: event.pollExternalMessageId,
            },
          },
          select: { id: true, metadata: true },
        });
        // Enquete anterior à conexão (ou nunca sincronizada): sem a mensagem
        // não há onde guardar o voto. Ignora em silêncio.
        if (!message) return;

        const metadata = (message.metadata as Record<string, unknown> | null) ?? {};
        const votes = { ...((metadata.votes as PollVotes | undefined) ?? {}) };
        // Chave por PESSOA: telefone quando há, senão o JID — é o que faz o
        // voto novo do mesmo votante substituir o antigo em vez de somar.
        const voterKey = event.voterPhone ?? event.voterExternalId;
        if (!voterKey) return;
        votes[voterKey] = {
          names: event.selectedNames,
          voterName: event.voterName,
          at: event.at.toISOString(),
        };

        const updated = await this.prisma.message.update({
          where: { id: message.id },
          data: { metadata: { ...metadata, votes } as unknown as Prisma.InputJsonValue },
        });
        this.io
          .to(conversationAudience(organizationId, conversation))
          .emit(RealtimeEvents.MessageUpdated, serializeMessage(updated));
      });
    });

    // Chamada de voz/vídeo — vira um registro dentro da conversa
    this.provider.on("call", (event) => {
      void this.withOrg(event.instanceId, async (organizationId) => {
        // Quem nunca escreveu e só ligou também precisa aparecer na fila,
        // então a conversa é criada na primeira chamada.
        const caller = event.fromExternalId
          ? await this.prisma.contact.findFirst({
              where: {
                whatsappInstanceId: event.instanceId,
                externalId: event.fromExternalId,
              },
              select: { name: true, pushName: true, phoneNumber: true },
            })
          : null;
        const callerName = caller?.name ?? caller?.pushName ?? null;
        const conversation = await this.ingest.ensureConversation(
          {
            instanceId: event.instanceId,
            externalChatId: event.externalChatId,
            isGroup: event.isGroup,
            callerName,
            callerPhone: event.fromPhone,
          },
          organizationId,
        );

        const label = callLabel(event);
        // Mesma chamada emite vários eventos (tocando → atendida/perdida):
        // usamos o id da chamada para atualizar em vez de duplicar.
        const existing = await this.prisma.message.findUnique({
          where: {
            conversationId_externalMessageId: {
              conversationId: conversation.id,
              externalMessageId: `call:${event.callId}`,
            },
          },
          select: { id: true, metadata: true },
        });

        // Metadados da chamada para o registro de Ligações: status, vídeo,
        // duração e o id da gravação (quando a conta grava). Só sobrescreve o
        // que veio — um evento posterior sem gravação não apaga a já conhecida.
        const callMetadata: Record<string, unknown> = {
          // No REGISTRO, chamada encerrada depois de atendida fica como
          // "accepted" (atendida): é o rótulo e o filtro do histórico. O
          // `ended` é sinal de TEMPO REAL (encerrar a tela), não estado do log.
          callStatus: event.status === "ended" ? "accepted" : event.status,
          isVideo: event.isVideo,
        };
        if (event.durationSeconds != null) callMetadata.durationSeconds = event.durationSeconds;
        // Motivo do fim, guardado como CÓDIGO (`call-progress.ts`). Só nos
        // estados terminais: o progresso não pode apagar um motivo já gravado.
        if (event.endReason) callMetadata.callEndReason = event.endReason;
        if (event.recordingId) callMetadata.recordingId = event.recordingId;
        const direction: "inbound" | "outbound" = event.direction ?? "inbound";

        const message = existing
          ? await this.prisma.message.update({
              where: { id: existing.id },
              data: {
                content: label,
                direction,
                // Preserva chaves anteriores (ex.: gravação vista antes) e
                // atualiza com as novas.
                metadata: {
                  ...((existing.metadata as Record<string, unknown> | null) ?? {}),
                  ...callMetadata,
                } as Prisma.InputJsonValue,
              },
            })
          : await this.prisma.message.create({
              data: {
                organizationId,
                conversationId: conversation.id,
                externalMessageId: `call:${event.callId}`,
                direction,
                type: "call",
                content: label,
                metadata: callMetadata as Prisma.InputJsonValue,
                senderExternalId: event.fromExternalId,
                timestamp: event.timestamp,
                status: "delivered",
              },
            });

        await this.prisma.conversation.update({
          where: { id: conversation.id },
          data: {
            lastMessageAt: event.timestamp,
            lastMessagePreview: label,
            // Chamada recebida é contato do cliente: devolve para a fila,
            // igual a uma mensagem nova. Arquivada não volta — mesma regra
            // da mensagem: o chip de backup também recebe chamadas.
            ...((conversation.status === "resolved" || conversation.status === "waiting_client") &&
            !conversation.archivedAt
              ? { status: "open" as const }
              : {}),
          },
        });

        const full = await this.prisma.conversation.findUnique({
          where: { id: conversation.id },
          include: {
            assignedUser: true,
            department: true,
            instance: true,
            tags: { include: { tag: true } },
          },
        });
        const room = conversationAudience(organizationId, full ?? conversation);
        const personName = full
          ? await resolveConversationPersonName(this.prisma, organizationId, full)
          : null;
        if (existing) {
          this.io.to(room).emit(RealtimeEvents.MessageUpdated, serializeMessage(message));
        } else if (full) {
          this.io.to(room).emit(RealtimeEvents.MessageNew, {
            conversation: serializeConversation(full, personName),
            message: serializeMessage(message),
          });
        }
        if (full) {
          this.io
            .to(room)
            .emit(RealtimeEvents.ConversationUpdated, serializeConversation(full, personName));
        }

        // Estado ao vivo da chamada para o painel do discador (tocando →
        // atendida → encerrada). Sempre emitido, inclusive nas transições que
        // não são "ringing" — é como o painel de uma chamada de SAÍDA descobre
        // que o outro lado atendeu ou desligou.
        this.io.to(room).emit(RealtimeEvents.CallStatus, {
          callId: event.callId,
          conversationId: conversation.id,
          status: event.status,
          endReason: event.endReason ?? null,
          ...(event.remoteRinging ? { remoteRinging: true } : {}),
        });

        // Está tocando agora: avisa o responsável em qualquer tela do sistema.
        // O sistema nunca atende nem rejeita — o telefone segue tocando.
        // Só chamada RECEBIDA: o "tocando" da chamada que nós discamos é
        // progresso para quem ligou, não um telefone tocando para a equipe.
        if (!existing && event.status === "ringing" && event.direction !== "outbound") {
          // A identidade é resolvida AQUI, no backend, para a tela receber
          // pronto — nada de consulta de agenda espalhada por componente.
          // São só consultas locais indexadas: não seguram o aviso.
          //
          // E falha na resolução NUNCA derruba o aviso: a chamada toca por
          // poucos segundos, e um aviso anônimo agora vale mais do que um
          // aviso perfeito que não chega. Sem nome, a tela mostra o rótulo
          // neutro — que é o degrau "nada encontrado" da própria regra.
          const ref = full ?? conversation;
          const identity = await resolveCallerIdentity(this.prisma, {
            organizationId,
            whatsappInstanceId: event.instanceId,
            callerExternalId: event.fromExternalId,
            callerPhone: event.fromPhone,
            conversation: {
              id: ref.id,
              title: ref.title,
              customTitle: ref.customTitle,
              externalChatId: ref.externalChatId,
              hasAvatar: ref.profilePicture != null,
            },
            isGroup: event.isGroup,
            contact: caller,
          }).catch((err) => {
            // Sem telefone nem conteúdo no log — só o suficiente para achar.
            this.logger.warn({
              instanceId: event.instanceId,
              conversationId: conversation.id,
              event: "call_identity_failed",
              error: String(err),
            });
            return { name: callerName, phone: event.fromPhone, groups: [], avatar: null };
          });
          const payload: CallIncomingPayload = {
            conversationId: conversation.id,
            callId: event.callId,
            conversationTitle:
              full?.customTitle ?? full?.title ?? conversation.customTitle ?? conversation.title,
            callerName: identity.name,
            callerPhone: identity.phone,
            callerGroups: identity.groups,
            callerAvatar: identity.avatar,
            isVideo: event.isVideo,
            isGroup: event.isGroup,
            assignedUserId: full?.assignedUserId ?? conversation.assignedUserId,
            instanceId: event.instanceId,
            instanceName: full?.instance?.name ?? null,
            at: event.timestamp.toISOString(),
          };
          this.io.to(room).emit(RealtimeEvents.CallIncoming, payload);
          // Rastro para diagnosticar "a chamada tocou e o aviso não veio":
          // sem telefone e sem nome no log, só o suficiente para achar.
          this.logger.info({
            instanceId: event.instanceId,
            conversationId: conversation.id,
            event: "call_incoming_emitted",
            identified: identity.name != null,
          });
        }
      });
    });

    // Cliente apagou uma mensagem para todos
    this.provider.on("message-deleted", (event) => {
      void this.withOrg(event.instanceId, async (organizationId) => {
        const message = await this.findMessageByExternalId(
          event.instanceId,
          event.externalChatId,
          event.targetExternalMessageId,
        );
        if (!message || message.deletedAt) return;
        const updated = await this.prisma.message.update({
          where: { id: message.id },
          data: { deletedAt: new Date(), content: null },
        });
        this.io
          .to(conversationAudience(organizationId, message.conversation))
          .emit(RealtimeEvents.MessageUpdated, serializeMessage(updated));
        // Cliente apagou uma mensagem fixada: desafixa sozinha, senão a
        // faixa continuaria mostrando uma referência que a conversa já não
        // tem mais.
        const freedByDelete = await unpinMessageIfPinned(
          this.prisma,
          message.conversationId,
          message.id,
        );
        if (freedByDelete) {
          this.io
            .to(conversationAudience(organizationId, message.conversation))
            .emit(RealtimeEvents.PinnedItems, {
              conversationId: message.conversationId,
              items: serializePinnedItems(freedByDelete),
            });
        }
      });
    });

    // Cliente editou o texto (ou a legenda) de uma mensagem.
    //
    // Quem atualiza é o pipeline de ingestão, e não este handler: edição é
    // ATUALIZAÇÃO da mensagem original, então ela tem que passar pelo mesmo
    // lugar que grava mensagem, com a mesma chave
    // (conversationId, externalMessageId) e a mesma idempotência. O evento
    // chega pelos dois canais do Baileys e pode repetir — `applyEdit`
    // devolve null quando não há o que fazer, e aí nada é publicado.
    this.provider.on("message-edited", (event) => {
      void this.acceptProviderEdit(event);
    });

    /**
     * Edição CIFRADA. O WhatsApp trocou o mecanismo: em vez do texto novo em
     * claro, manda um envelope cuja chave é derivada do `messageSecret` da
     * mensagem ORIGINAL. O provider reconhece e repassa; abrir é aqui,
     * porque o segredo mora no banco, junto da mensagem que ele protege.
     *
     * Mensagem que chegou antes de passarmos a guardar o segredo não tem
     * como ser aberta — é o desenho do protocolo, não um defeito nosso, e
     * por isso o caso é registrado no log e ignorado sem bolha de erro.
     */
    this.provider.on("message-edit-encrypted", (event) => {
      void this.withOrg(event.instanceId, async (organizationId) => {
        const original = await this.findMessageByExternalId(
          event.instanceId,
          event.externalChatId,
          event.targetExternalMessageId,
        );
        if (!original || original.deletedAt) return;
        const secret = readMessageSecret(original.metadata);
        if (!secret) {
          this.logger.info({
            instanceId: event.instanceId,
            messageId: original.id,
            event: "message_edit_secret_missing",
          });
          await this.publishEditUnavailable(organizationId, event);
          return;
        }
        // O WhatsApp endereça a mesma pessoa de DUAS formas — pelo telefone
        // (`@s.whatsapp.net`) e pelo identificador interno (`@lid`) — e a
        // chave da edição é derivada do JID que O APARELHO DELE usou, que
        // não é necessariamente o que chega para nós. O telefone entra na
        // lista porque o aparelho conhece o próprio número e tende a usá-lo,
        // enquanto o `@lid` é como nós o enxergamos.
        //
        // Testar é seguro: a etiqueta do AES-GCM só confere com a chave
        // exata, então nenhuma combinação errada produz texto plausível. O
        // log registra a vencedora, e é ela que vai permitir enxugar isto.
        // Os identificadores que vêm na CHAVE do pacote entram primeiro:
        // são os que o WhatsApp de fato usa, nos dois formatos (telefone e
        // interno). Depois vêm os que gravamos, que podem estar defasados.
        const identificadores = [
          ...event.keyCandidates,
          original.senderExternalId,
          event.targetRemoteJid,
          event.originalSenderExternalId,
          event.editorExternalId,
          event.externalChatId,
        ].filter((value): value is string => Boolean(value));
        const [contatos, participantes, perfis, instancia] = await Promise.all([
          this.prisma.contact.findMany({
            where: { whatsappInstanceId: event.instanceId, externalId: { in: identificadores } },
            select: { phoneNumber: true },
          }),
          this.prisma.groupParticipant.findMany({
            where: { externalContactId: { in: identificadores } },
            select: { phoneNumber: true },
            take: 5,
          }),
          this.prisma.personProfile.findMany({
            where: { organizationId, externalId: { in: identificadores } },
            select: { phoneNumber: true },
          }),
          this.prisma.whatsAppInstance.findUnique({
            where: { id: event.instanceId },
            select: { phoneNumber: true },
          }),
        ]);
        const comoTelefone = (phone: string | null | undefined): string =>
          phone ? `${phone.replace(/\D/g, "")}@s.whatsapp.net` : "";
        // Todo identificador que o sistema conhece daquela pessoa e do
        // próprio chip, nos DOIS formatos. Testar todos contra todos custa
        // um HMAC por par e remove a adivinhação: só a chave certa passa
        // pela etiqueta do AES-GCM.
        const telefones = [
          original.senderPhone,
          ...contatos.map((c) => c.phoneNumber),
          ...participantes.map((p) => p.phoneNumber),
          ...perfis.map((p) => p.phoneNumber),
          instancia?.phoneNumber ?? null,
        ].map(comoTelefone);
        const pessoais = [...identificadores, ...telefones];
        const nossos: string[] = [];
        const decrypted = decryptEditedText({
          encPayload: event.encPayload,
          encIv: event.encIv,
          messageSecret: Buffer.from(secret, "base64"),
          targetExternalMessageId: event.targetExternalMessageId,
          originalSenderCandidates: [...pessoais, ...nossos],
          editorCandidates: [event.editorExternalId, ...pessoais, ...nossos],
        });
        if (!decrypted) {
          this.logger.warn({
            instanceId: event.instanceId,
            messageId: original.id,
            event: "message_edit_decrypt_failed",
            // Nomes de campo e comprimento, nunca o conteúdo: é o que
            // permite ver se o segredo veio inteiro e quais JIDs tentamos.
            secretBytes: Buffer.from(secret, "base64").length,
            candidates: [...new Set([...pessoais, ...nossos, event.editorExternalId])].filter(
              (value) => value.length > 0,
            ),
            targetId: event.targetExternalMessageId,
          });
          // Não conseguimos o texto novo, mas a atendente PRECISA saber que
          // o que está na tela envelheceu. Silêncio aqui é o defeito
          // original de volta, na sua forma mais perigosa.
          await this.publishEditUnavailable(organizationId, event);
          // Segunda via: o servidor guarda a mensagem no estado ATUAL, então
          // pedir o reenvio traz o texto novo em claro. Se vier, a ingestão
          // reconhece o conteúdo diferente e aplica a edição sozinha.
          await this.provider.requestMessageResend(event.instanceId, event.externalChatId, {
            externalMessageId: event.targetExternalMessageId,
            fromMe: false,
            participantExternalId: original.senderExternalId,
          });
          return;
        }
        // Abriu, mas sem texto reconhecível dentro: a chave estava certa e o
        // conteúdo veio num formato que ainda não sabemos ler. Registrar os
        // CAMINHOS das chaves resolve isso na próxima, e tratar como falha
        // de chave foi o que escondeu o problema por várias rodadas.
        if (!decrypted.text) {
          this.logger.warn({
            instanceId: event.instanceId,
            messageId: original.id,
            event: "message_edit_opened_without_text",
            useCase: decrypted.useCase,
            plaintextKeys: decrypted.plaintextKeys,
          });
          await this.publishEditUnavailable(organizationId, event);
          return;
        }
        this.logger.info({
          instanceId: event.instanceId,
          messageId: original.id,
          event: "message_edit_decrypted",
          // A combinação vencedora: é ela que permite encolher a busca
          // depois, em vez de manter a varredura para sempre.
          usedAad: decrypted.usedAad,
          useCase: decrypted.useCase,
          originalSenderJid: decrypted.originalSenderJid,
          editorJid: decrypted.editorJid,
          attempts: decrypted.attempts,
        });
        const newText = decrypted.text;
        const result = await this.ingest.applyEdit({
          instanceId: event.instanceId,
          externalChatId: event.externalChatId,
          targetExternalMessageId: event.targetExternalMessageId,
          newContent: newText,
          editedAt: event.editedAt,
        });
        if (!result) return;
        this.io
          .to(conversationAudience(organizationId, result.conversation))
          .emit(RealtimeEvents.MessageUpdated, serializeMessage(result.message));
        // Mesmo motivo do canal em claro: mensagem fixada mostra o
        // conteúdo na própria faixa, e a edição cifrada também precisa
        // aparecer ali sem reload.
        const refreshedByEdit = await pinnedItemsIfMessagePinned(
          this.prisma,
          result.conversation.id,
          result.message.id,
        );
        if (refreshedByEdit) {
          this.io
            .to(conversationAudience(organizationId, result.conversation))
            .emit(RealtimeEvents.PinnedItems, {
              conversationId: result.conversation.id,
              items: serializePinnedItems(refreshedByEdit),
            });
        }
        const conversation = await this.prisma.conversation.findUnique({
          where: { id: result.conversation.id },
          include: {
            assignedUser: true,
            department: true,
            instance: true,
            tags: { include: { tag: true } },
          },
        });
        if (!conversation) return;
        const personName = await resolveConversationPersonName(
          this.prisma,
          organizationId,
          conversation,
        );
        this.io
          .to(conversationAudience(organizationId, conversation))
          .emit(RealtimeEvents.ConversationUpdated, serializeConversation(conversation, personName));
      });
    });

    this.provider.on("chats-sync", (event) => {
      void this.withOrg(event.instanceId, (organizationId) =>
        this.syncChats(event.instanceId, organizationId, event.chats),
      );
    });

    this.provider.on("contacts-sync", (event) => {
      void this.withOrg(event.instanceId, (organizationId) =>
        this.syncContacts(event.instanceId, organizationId, event.contacts),
      );
    });

    this.provider.on("groups-sync", (event) => {
      void this.withOrg(event.instanceId, (organizationId) =>
        this.syncGroups(event.instanceId, organizationId, event.groups),
      );
    });
  }


  /**
   * Grava uma mensagem vinda do provider (webhook, SSE ou o verificador do
   * AstraCalls). Devolve se a linha é nova: o verificador só avisa quando
   * recuperou algo que o webhook não tinha entregue.
   */
  /**
   * Aplica uma edição feita pelo cliente e publica o resultado. Vem do evento
   * `message-edited` (ao vivo) e da recuperação do AstraCalls, que espera
   * cada edição terminar antes da próxima: duas edições da mesma mensagem em
   * paralelo poderiam gravar fora de ordem.
   */
  async acceptProviderEdit(event: {
    instanceId: string;
    externalChatId: string;
    targetExternalMessageId: string;
    newText: string;
    editedAt: Date | null;
  }): Promise<void> {
    await this.withOrg(event.instanceId, async (organizationId) => {
      const result = await this.ingest.applyEdit({
        instanceId: event.instanceId,
        externalChatId: event.externalChatId,
        targetExternalMessageId: event.targetExternalMessageId,
        newContent: event.newText,
        editedAt: event.editedAt,
      });
      if (!result) return;
      this.io
        .to(conversationAudience(organizationId, result.conversation))
        .emit(RealtimeEvents.MessageUpdated, serializeMessage(result.message));
      // Mensagem fixada mostra o conteúdo na própria faixa: sem isto, a
      // edição do cliente ficaria invisível ali até alguém recarregar.
      const refreshedByEdit = await pinnedItemsIfMessagePinned(
        this.prisma,
        result.conversation.id,
        result.message.id,
      );
      if (refreshedByEdit) {
        this.io
          .to(conversationAudience(organizationId, result.conversation))
          .emit(RealtimeEvents.PinnedItems, {
            conversationId: result.conversation.id,
            items: serializePinnedItems(refreshedByEdit),
          });
      }
      // A prévia da lista pode ter mudado junto: quem está com a Inbox
      // aberta precisa ver a linha acompanhar o texto novo.
      const conversation = await this.prisma.conversation.findUnique({
        where: { id: result.conversation.id },
        include: {
          assignedUser: true,
          department: true,
          instance: true,
          tags: { include: { tag: true } },
        },
      });
      if (!conversation) return;
      const personName = await resolveConversationPersonName(
        this.prisma,
        organizationId,
        conversation,
      );
      this.io
        .to(conversationAudience(organizationId, conversation))
        .emit(RealtimeEvents.ConversationUpdated, serializeConversation(conversation, personName));
    });
  }

  async acceptProviderMessage(message: NormalizedMessage): Promise<boolean> {
    let created = false;
    await this.withOrg(message.instanceId, async (organizationId) => {
      created = await this.handleProviderMessage(message, organizationId);
    });
    return created;
  }

  private async handleProviderMessage(
    message: NormalizedMessage,
    organizationId: string,
  ): Promise<boolean> {
        // A partir daqui a mensagem já foi GRAVADA (ou `ingest` decidiu, com
        // log próprio, que não havia o que gravar) — o que resta é publicar
        // em tempo real. Um try/catch dedicado, e não só o `catch` genérico
        // de `withOrg`, porque aqui já sabemos o chat e o id externo da
        // mensagem: uma falha nesta etapa NÃO perde a mensagem (ela já está
        // no banco, aparece ao recarregar), mas sem o contexto certo no log
        // a equipe não teria como diferenciar "sumiu de vez" de "só não
        // chegou ao vivo".
        try {
          const result = await this.ingest.ingest(message, { organizationId });
          // O nome que o WhatsApp envia junto da mensagem (pushName) costuma
          // ser a melhor fonte para identificar participantes de grupo.
          if (message.chatType === "group" && message.senderExternalId && message.senderName) {
            void this.enrichParticipant(
              message.instanceId,
              message.externalChatId,
              message.senderExternalId,
              message.senderName,
              message.senderPhone,
            );
          }
          if (message.chatType === "group") {
            void this.ensureGroupKnown(message.instanceId, message.externalChatId);
          }
          // Mensagem que já existia e voltou com texto diferente: é a edição
          // que o reenvio do servidor revelou. Publica a atualização, e não
          // uma bolha nova.
          if (result?.edited) {
            const [conversa, atualizada] = await Promise.all([
              this.prisma.conversation.findUnique({
                where: { id: result.conversationId },
                select: {
                  id: true,
                  whatsappInstanceId: true,
                  departmentId: true,
                  assignedUserId: true,
                },
              }),
              this.prisma.message.findUnique({ where: { id: result.messageId } }),
            ]);
            if (conversa && atualizada) {
              this.io
                .to(conversationAudience(organizationId, conversa))
                .emit(RealtimeEvents.MessageUpdated, serializeMessage(atualizada));
              // Terceiro canal de edição (reenvio pedido ao servidor): mesmo
              // cuidado dos outros dois — mensagem fixada acompanha o texto
              // novo na faixa, sem reload.
              const refreshedByEdit = await pinnedItemsIfMessagePinned(
                this.prisma,
                conversa.id,
                atualizada.id,
              );
              if (refreshedByEdit) {
                this.io
                  .to(conversationAudience(organizationId, conversa))
                  .emit(RealtimeEvents.PinnedItems, {
                    conversationId: conversa.id,
                    items: serializePinnedItems(refreshedByEdit),
                  });
              }
            }
            return false;
          }
          if (!result?.isNewMessage) return false;
          const [conversation, persisted] = await Promise.all([
            this.prisma.conversation.findUnique({
              where: { id: result.conversationId },
              include: {
                assignedUser: true,
                department: true,
                instance: true,
                tags: { include: { tag: true } },
              },
            }),
            this.prisma.message.findUnique({ where: { id: result.messageId } }),
          ]);
          if (!conversation || !persisted) return false;
          // Histórica: grava e atualiza a lista, sem som e sem automação.
          // message:new tocaria o aviso para cada mensagem antiga importada.
          if (!messageSideEffectsAllowed(message, true)) {
            this.scheduleHistoricalListRefresh(organizationId, result.conversationId);
            return true;
          }
          // Follow-up automático: cliente respondendo cancela a régua em
          // andamento; mensagem de SAÍDA que chegou por aqui (outro
          // aparelho ligado à mesma conta, não o composer — que hoje já
          // cria a mensagem direto e nunca passa por `ingest()`) reinicia a
          // contagem, exatamente como reiniciaria se tivesse saído daqui.
          // Nunca derruba a publicação em tempo real: é aviso, não requisito.
          // DISPAROS: a resposta do contato marca a entrega (é a taxa de
          // resposta, a única métrica que diz se a campanha funcionou) e,
          // quando a mensagem é "SAIR"/"PARAR", descadastra o número na hora
          // — em TODA campanha da organização. Receber depois de pedir para
          // sair é o que vira denúncia, e denúncia derruba o chip mais rápido
          // que volume. Engole a própria falha: mensagem de cliente não pode
          // se perder porque o módulo de campanha tropeçou.
          if (message.direction === "inbound") {
            try {
              const efeito = await handleBroadcastInbound(this.prisma, {
                organizationId: conversation.organizationId,
                conversationId: result.conversationId,
                content: persisted.content,
              });
              if (efeito.delivery && this.broadcast) {
                await this.broadcast.handleReply({
                  organizationId: conversation.organizationId,
                  campaignId: efeito.delivery.campaignId,
                  conversationId: result.conversationId,
                  phone: efeito.delivery.phone,
                  contactName: efeito.delivery.contactName,
                });
              }
            } catch (err) {
              this.logger.warn({
                conversationId: result.conversationId,
                event: "broadcast_inbound_hook_failed",
                error: String(err),
              });
            }
          }
          try {
            if (message.direction === "inbound") {
              await handleInboundMessage(this.followUpDeps(), result.conversationId);
            } else {
              await handleOutboundMessage(this.followUpDeps(), result.conversationId);
            }
          } catch (err) {
            this.logger.warn({
              conversationId: result.conversationId,
              event: "follow_up_message_hook_failed",
              error: String(err),
            });
          }
          // Conversa individual leva o nome da PESSOA no título — o DTO da
          // mensagem não pode sobrescrever o nome corrigido na lista.
          const personName = await resolveConversationPersonName(
            this.prisma,
            organizationId,
            conversation,
          );
          const room = conversationAudience(organizationId, conversation);
          this.io.to(room).emit(RealtimeEvents.MessageNew, {
            conversation: serializeConversation(conversation, personName),
            message: serializeMessage(persisted),
          });
          this.io
            .to(room)
            .emit(RealtimeEvents.ConversationUpdated, serializeConversation(conversation, personName));

          // Motor de automações (construtor visual de fluxos): só mensagem de
          // ENTRADA nova aciona gatilho — a mensagem que a própria equipe
          // manda (ou que a automação acabou de mandar) nunca reabre a
          // checagem de fluxo. `handleIncomingMessage` nunca lança, mesma
          // regra do `ingest()`.
          // O grupo da Maya é dela: fluxo de automação e IA de atendimento
          // ficam de fora, senão duas IAs respondem a mesma pergunta.
          const grupoDaMaya = this.maya?.ehOGrupo(conversation) ?? false;

          if (message.direction === "inbound" && !grupoDaMaya) {
            void this.automation.handleIncomingMessage({
              organizationId,
              conversationId: conversation.id,
              content: persisted.content,
            });
          }

          // Mensagem RECEBIDA que veio do celular de alguém da EQUIPE (o
          // WhatsApp pessoal do cadastro bateu com o remetente): no WhatsApp
          // ela é igual à do cliente, e a IA respondia por cima da atendente.
          // Aqui ela vira o que é — gente assumindo — e não turno de IA. A
          // marca na mensagem é o que faz o histórico dos turnos seguintes
          // lê-la como fala de atendente. Falhar aqui nunca derruba a
          // mensagem, que já está no banco e na tela.
          let teamMember: TeamMember | null = null;
          if (persisted.direction === "inbound" && !grupoDaMaya) {
            try {
              teamMember = await findTeamMemberByPhone(
                this.prisma,
                organizationId,
                persisted.senderPhone ?? message.senderPhone ?? message.senderExternalId ?? null,
              );
              if (teamMember) {
                await this.prisma.message.update({
                  where: { id: persisted.id },
                  data: {
                    metadata: withTeamMemberMark(persisted.metadata, {
                      userId: teamMember.id,
                      name: teamMember.name,
                    }) as Prisma.InputJsonValue,
                  },
                });
                if (!conversation.archivedAt) {
                  await this.aiRuntime?.onTeamMemberMessage?.({
                    organizationId,
                    conversationId: conversation.id,
                    userId: teamMember.id,
                    userName: teamMember.name,
                  });
                }
              }
            } catch (err) {
              this.logger.warn({
                conversationId: conversation.id,
                event: "team_member_message_hook_failed",
                error: String(err),
              });
            }
          }

          // Mensagem de SAÍDA nova que chegou pelo recebimento: ou alguém da
          // equipe respondeu direto no aparelho onde está o chip, ou é o eco
          // de algo que o AZVCHAT mandou e ainda não terminou de gravar. Só
          // a primeira tira a IA da conversa, como a resposta pelo composer
          // tira. Ligação não conta (é registro de chamada, não resposta), e
          // a decisão roda em paralelo porque pode esperar o envio em
          // andamento terminar: a publicação acima não espera por ela.
          if (
            persisted.direction === "outbound" &&
            persisted.type !== "call" &&
            persisted.externalMessageId &&
            !conversation.archivedAt &&
            !grupoDaMaya &&
            this.ownSends &&
            this.aiRuntime?.onOwnDeviceMessage
          ) {
            const ownSends = this.ownSends;
            const onOwnDeviceMessage = this.aiRuntime.onOwnDeviceMessage.bind(this.aiRuntime);
            const externalMessageId = persisted.externalMessageId;
            void (async () => {
              try {
                const ours = await ownSends.isOwnSend(
                  conversation.whatsappInstanceId,
                  conversation.externalChatId,
                  externalMessageId,
                );
                if (ours) return;
                await onOwnDeviceMessage({ organizationId, conversationId: conversation.id });
              } catch (err) {
                this.logger.warn({
                  conversationId: conversation.id,
                  event: "own_device_message_hook_failed",
                  error: String(err),
                });
              }
            })();
          }

          // Só mensagem RECEBIDA aciona a IA — o eco do que a equipe (ou a
          // própria IA) enviou nunca vira turno, e a da equipe pelo celular
          // também não. O motor tem fila e debounce próprios e nunca lança.
          if (persisted.direction === "inbound" && !teamMember && !conversation.archivedAt && !grupoDaMaya) {
            this.aiRuntime?.onInboundMessage({
              organizationId,
              conversationId: conversation.id,
              messageId: persisted.id,
            });
          }

          // Maya no WhatsApp: só mensagem RECEBIDA, e o próprio serviço filtra
          // grupo e número. Nunca lança nem espera (fila própria). O telefone
          // gravado vem primeiro porque a ingestão completa o número de quem
          // chega como LID a partir dos participantes do grupo.
          if (persisted.direction === "inbound") {
            this.maya?.onInboundMessage({
              conversation,
              senderPhone: persisted.senderPhone ?? message.senderPhone ?? null,
              content: persisted.type === "text" ? persisted.content : null,
              audio: persisted.type === "audio" ? persisted : null,
            });
          }

          // CRM: o cliente respondeu. Marca a última interação nas
          // oportunidades abertas desta conversa e INTERROMPE o follow-up que
          // estava a caminho — mandar "ainda tem interesse?" depois de a
          // pessoa responder é o erro que faz o cliente perder a confiança no
          // escritório. Só mensagem RECEBIDA passa por aqui; a equipe
          // respondendo não cancela nada, porque a régua existe justamente
          // enquanto o cliente não responde. Nunca lança (ver a função).
          if (persisted.direction === "inbound") {
            await handleCrmClientReply(
              { prisma: this.prisma, io: this.io, logger: this.logger },
              organizationId,
              conversation.id,
              persisted.timestamp,
            );
          }
          return true;
        } catch (err) {
          this.logger.error({
            instanceId: message.instanceId,
            externalChatId: message.externalChatId,
            externalMessageId: message.externalMessageId,
            type: message.type,
            event: "message_realtime_publish_failed",
            error: String(err),
          });
          return false;
        }
  }

  /** Uma atualização de lista por conversa, depois que o lote histórico acalma. */
  private scheduleHistoricalListRefresh(organizationId: string, conversationId: string): void {
    const previous = this.historicalRefreshTimers.get(conversationId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.historicalRefreshTimers.delete(conversationId);
      void emitConversationUpdated(this.prisma, this.io, conversationId, organizationId).catch((err: unknown) => {
        this.logger.warn({
          conversationId,
          event: "astracalls_historico_lista_falhou",
          error: String(err),
        });
      });
    }, 1500);
    if (typeof timer.unref === "function") timer.unref();
    this.historicalRefreshTimers.set(conversationId, timer);
  }

  /**
   * Completa nome/telefone de um participante de grupo a partir dos dados
   * que chegam nas mensagens — o WhatsApp não entrega esses campos na
   * listagem de participantes quando o grupo usa identificadores internos.
   */
  private async enrichParticipant(
    instanceId: string,
    externalChatId: string,
    externalContactId: string,
    name: string,
    phone: string | null,
  ): Promise<void> {
    try {
      const group = await this.prisma.whatsAppGroup.findUnique({
        where: {
          whatsappInstanceId_externalId: {
            whatsappInstanceId: instanceId,
            externalId: externalChatId,
          },
        },
        select: { id: true },
      });
      if (!group) return;
      const participant = await this.prisma.groupParticipant.findUnique({
        where: {
          groupId_externalContactId: { groupId: group.id, externalContactId },
        },
        select: { id: true, name: true, phoneNumber: true },
      });
      if (!participant) return;
      const needsName = !participant.name || participant.name !== name;
      const needsPhone = !participant.phoneNumber && !!phone;
      if (!needsName && !needsPhone) return;
      await this.prisma.groupParticipant.update({
        where: { id: participant.id },
        data: {
          ...(needsName ? { name } : {}),
          ...(needsPhone && phone ? { phoneNumber: phone } : {}),
        },
      });
    } catch (err) {
      this.logger.debug({ event: "participant_enrich_failed", error: String(err) });
    }
  }

  /** Localiza uma mensagem persistida a partir do id externo do WhatsApp. */
  /**
   * Marca a mensagem como editada sem texto novo e publica, para a Inbox
   * avisar na hora que o conteúdo exibido envelheceu.
   */
  private async publishEditUnavailable(
    organizationId: string,
    event: {
      instanceId: string;
      externalChatId: string;
      targetExternalMessageId: string;
      editedAt: Date | null;
    },
  ): Promise<void> {
    const marked = await this.ingest.markEditUnavailable({
      instanceId: event.instanceId,
      externalChatId: event.externalChatId,
      targetExternalMessageId: event.targetExternalMessageId,
      editedAt: event.editedAt,
    });
    if (!marked) return;
    this.io
      .to(conversationAudience(organizationId, marked.conversation))
      .emit(RealtimeEvents.MessageUpdated, serializeMessage(marked.message));
  }

  private async findMessageByExternalId(
    instanceId: string,
    externalChatId: string,
    externalMessageId: string,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: {
        whatsappInstanceId_externalChatId: {
          whatsappInstanceId: instanceId,
          externalChatId,
        },
      },
      select: {
        id: true,
        whatsappInstanceId: true,
        departmentId: true,
        assignedUserId: true,
      },
    });
    if (!conversation) return null;
    const message = await this.prisma.message.findUnique({
      where: {
        conversationId_externalMessageId: {
          conversationId: conversation.id,
          externalMessageId,
        },
      },
    });
    // A conversa vai junto porque quem emite precisa dela para calcular
    // a audiência (número, departamento e responsável).
    return message ? { ...message, conversation } : null;
  }

  /** Retoma sessões que estavam ativas antes do último shutdown/deploy. */
  async resumeSessions(): Promise<void> {
    const instances = await this.prisma.whatsAppInstance.findMany({
      where: { status: { not: "disconnected" } },
    });
    for (const instance of instances) {
      this.orgByInstance.set(instance.id, instance.organizationId);
      this.logger.info({ instanceId: instance.id, event: "session_resume" });
      try {
        await this.provider.connect(instance.id);
      } catch (err) {
        this.logger.error({ instanceId: instance.id, event: "session_resume_failed", error: String(err) });
        await this.prisma.whatsAppInstance.update({
          where: { id: instance.id },
          data: { status: "error" },
        });
      }
    }
  }

  registerInstance(instanceId: string, organizationId: string): void {
    this.orgByInstance.set(instanceId, organizationId);
  }

  private async withOrg(
    instanceId: string,
    handler: (organizationId: string) => void | Promise<void>,
  ): Promise<void> {
    try {
      let organizationId = this.orgByInstance.get(instanceId);
      if (!organizationId) {
        const instance = await this.prisma.whatsAppInstance.findUnique({
          where: { id: instanceId },
          select: { organizationId: true },
        });
        if (!instance) return;
        organizationId = instance.organizationId;
        this.orgByInstance.set(instanceId, organizationId);
      }
      await handler(organizationId);
    } catch (err) {
      this.logger.error({ instanceId, event: "provider_event_failed", error: String(err) });
    }
  }

  private async handleStatus(
    instanceId: string,
    status: "disconnected" | "connecting" | "qr_required" | "connected" | "reconnecting" | "error",
    phoneNumber: string | null,
    reason?: string,
  ): Promise<void> {
    await this.withOrg(instanceId, async (organizationId) => {
      const now = new Date();
      await this.prisma.whatsAppInstance.update({
        where: { id: instanceId },
        data: {
          status,
          ...(phoneNumber ? { phoneNumber } : {}),
          ...(status === "connected" ? { lastConnectionAt: now } : {}),
          ...(status === "disconnected" || status === "error"
            ? { lastDisconnectionAt: now }
            : {}),
        },
      });
      this.audit.record({
        organizationId,
        action: status === "connected" ? "whatsapp.connected" : `whatsapp.status.${status}`,
        entityType: "WhatsAppInstance",
        entityId: instanceId,
        metadata: reason ? { reason } : undefined,
      });
      this.io.to(instanceAudience(organizationId, instanceId)).emit(RealtimeEvents.InstanceStatus, {
        instanceId,
        status,
        phoneNumber,
        reason,
      });

      if (status === "connected") {
        // Aguarda a sincronização inicial de chats/grupos antes de buscar fotos.
        setTimeout(() => {
          void this.backfillAvatars(instanceId, organizationId);
        }, 15_000);
        this.onConnectedHook?.(instanceId);
      }
    });
  }

  /**
   * Baixa e armazena a foto de perfil de uma conversa (contato ou grupo).
   * Retorna true se a foto foi atualizada.
   */
  async syncConversationAvatar(
    conversation: { id: string; whatsappInstanceId: string; externalChatId: string },
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    if (!options.force && this.avatarsUnavailable.has(conversation.id)) return false;
    try {
      // Um erro aqui é temporário (o provider retorna null quando é
      // definitivo) — cai no catch e será tentado de novo depois.
      const picture = await this.provider.getProfilePicture(
        conversation.whatsappInstanceId,
        conversation.externalChatId,
      );
      if (!picture) {
        this.avatarsUnavailable.add(conversation.id);
        return false;
      }
      const key = await this.storage.save(picture.data, {
        instanceId: conversation.whatsappInstanceId,
        extension: extensionFromMime(picture.mimeType) ?? "jpg",
      });
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { profilePicture: key },
      });
      this.avatarsUnavailable.delete(conversation.id);
      return true;
    } catch (err) {
      // Falha temporária: não marca como indisponível para tentar de novo.
      this.logger.debug({
        conversationId: conversation.id,
        event: "avatar_sync_retry_later",
        error: String(err),
      });
      return false;
    }
  }

  /** Limpa a marcação de "sem foto" para forçar nova consulta. */
  async resetAvatarChecks(conversationId: string, groupId?: string): Promise<void> {
    this.avatarsUnavailable.delete(conversationId);
    if (groupId) {
      await this.prisma.groupParticipant.updateMany({
        where: { groupId },
        data: { avatarCheckedAt: null },
      });
    }
  }

  /**
   * Busca as fotos dos participantes de um grupo sob demanda (quando a
   * conversa é aberta). Só consulta quem ainda não foi verificado ou cuja
   * verificação está antiga, e avisa o frontend ao terminar.
   */
  async syncParticipantAvatars(conversationId: string, organizationId: string): Promise<void> {
    try {
      const group = await this.prisma.whatsAppGroup.findFirst({
        where: { conversationId, organizationId },
        select: {
          id: true,
          whatsappInstanceId: true,
          conversation: {
            select: {
              whatsappInstanceId: true,
              departmentId: true,
              assignedUserId: true,
            },
          },
        },
      });
      if (!group) return;

      const staleBefore = new Date(Date.now() - PARTICIPANT_AVATAR_TTL_MS);
      const pending = await this.prisma.groupParticipant.findMany({
        where: {
          groupId: group.id,
          OR: [{ avatarCheckedAt: null }, { avatarCheckedAt: { lt: staleBefore } }],
        },
        select: { id: true, externalContactId: true, phoneNumber: true },
        take: PARTICIPANT_AVATAR_LIMIT,
      });
      if (pending.length === 0) return;

      let updated = 0;
      let withoutPicture = 0;
      let transientFailures = 0;
      for (const participant of pending) {
        try {
          let picture = await this.provider.getProfilePicture(
            group.whatsappInstanceId,
            participant.externalContactId,
          );
          // Identificador anônimo costuma não responder à consulta de foto.
          // Com o telefone conhecido, tentamos de novo pelo JID de telefone.
          if (!picture && participant.externalContactId.endsWith("@lid") && participant.phoneNumber) {
            picture = await this.provider.getProfilePicture(
              group.whatsappInstanceId,
              `${participant.phoneNumber}@s.whatsapp.net`,
            );
          }
          if (picture) {
            const key = await this.storage.save(picture.data, {
              instanceId: group.whatsappInstanceId,
              extension: extensionFromMime(picture.mimeType) ?? "jpg",
            });
            await this.prisma.groupParticipant.update({
              where: { id: participant.id },
              data: { avatarUrl: key, avatarCheckedAt: new Date() },
            });
            updated += 1;
          } else {
            // Sem foto ou privacidade: registra a verificação para não insistir.
            await this.prisma.groupParticipant.update({
              where: { id: participant.id },
              data: { avatarCheckedAt: new Date() },
            });
            withoutPicture += 1;
          }
        } catch {
          // Falha temporária: NÃO marca como verificado — tenta de novo
          // na próxima vez que o grupo for aberto.
          transientFailures += 1;
        }
        await new Promise((resolve) => setTimeout(resolve, AVATAR_FETCH_DELAY_MS));
      }

      this.logger.info({
        conversationId,
        event: "participant_avatars_synced",
        checked: pending.length,
        updated,
        withoutPicture,
        transientFailures,
      });
      if (updated > 0) {
        this.io
          .to(
            conversationAudience(
              organizationId,
              group.conversation ?? {
                whatsappInstanceId: group.whatsappInstanceId,
                departmentId: null,
                assignedUserId: null,
              },
            ),
          )
          .emit(RealtimeEvents.GroupParticipants, { conversationId });
      }
    } catch (err) {
      this.logger.warn({
        conversationId,
        event: "participant_avatars_failed",
        error: String(err),
      });
    }
  }

  /**
   * Preenche as fotos das conversas que ainda não têm — roda quando a
   * instância conecta e após sincronizações, em ritmo controlado para não
   * sobrecarregar o WhatsApp.
   */
  private async backfillAvatars(instanceId: string, organizationId: string): Promise<void> {
    if (this.avatarSyncRunning) return;
    this.avatarSyncRunning = true;
    try {
      const pending = await this.prisma.conversation.findMany({
        where: {
          whatsappInstanceId: instanceId,
          profilePicture: null,
          id: { notIn: [...this.avatarsUnavailable] },
        },
        select: { id: true, whatsappInstanceId: true, externalChatId: true },
        orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } },
        take: AVATAR_BACKFILL_LIMIT,
      });
      if (pending.length === 0) return;

      this.logger.info({ instanceId, event: "avatar_backfill_started", count: pending.length });
      let updated = 0;
      for (const conversation of pending) {
        const changed = await this.syncConversationAvatar(conversation);
        if (changed) {
          updated += 1;
          const full = await this.prisma.conversation.findUnique({
            where: { id: conversation.id },
            include: {
              assignedUser: true,
              department: true,
              instance: true,
              tags: { include: { tag: true } },
            },
          });
          if (full) {
            this.io
              .to(conversationAudience(organizationId, full))
              .emit(
                RealtimeEvents.ConversationUpdated,
                serializeConversation(
                  full,
                  await resolveConversationPersonName(this.prisma, organizationId, full),
                ),
              );
          }
        }
        await new Promise((resolve) => setTimeout(resolve, AVATAR_FETCH_DELAY_MS));
      }
      this.logger.info({ instanceId, event: "avatar_backfill_finished", updated });
    } catch (err) {
      this.logger.warn({ instanceId, event: "avatar_backfill_failed", error: String(err) });
    } finally {
      this.avatarSyncRunning = false;
    }
  }

  /** Padrões do número aplicados às conversas que nascem nele. */
  private async instanceDefaults(
    instanceId: string,
  ): Promise<{ departmentId: string | null; isBackup: boolean }> {
    const instance = await this.prisma.whatsAppInstance.findUnique({
      where: { id: instanceId },
      select: { departmentId: true, isBackup: true },
    });
    return {
      departmentId: instance?.departmentId ?? null,
      isBackup: instance?.isBackup ?? false,
    };
  }

  private async syncChats(
    instanceId: string,
    organizationId: string,
    chats: ProviderChat[],
  ): Promise<void> {
    const { departmentId, isBackup } = await this.instanceDefaults(instanceId);
    for (const chat of chats) {
      const title = chat.name ?? chat.externalChatId.split("@")[0] ?? chat.externalChatId;
      await this.prisma.conversation.upsert({
        where: {
          whatsappInstanceId_externalChatId: {
            whatsappInstanceId: instanceId,
            externalChatId: chat.externalChatId,
          },
        },
        // O update NUNCA toca em archivedAt: o sync não desarquiva o que a
        // equipe arquivou, nem arquiva retroativamente o que já existia.
        update: {
          ...(chat.name ? { title: chat.name } : {}),
          ...(chat.lastMessageAt ? { lastMessageAt: chat.lastMessageAt } : {}),
        },
        create: {
          organizationId,
          whatsappInstanceId: instanceId,
          externalChatId: chat.externalChatId,
          type: chat.type,
          title,
          departmentId,
          status: "open",
          // Número de backup: a carga inicial de chats também nasce
          // arquivada, senão a primeira conexão do chip encheria a Inbox.
          ...(isBackup ? { archivedAt: new Date() } : {}),
          // O não lido que vem do WhatsApp não é copiado: aqui a leitura é
          // por usuário, e um número do celular de outra pessoa não diz o que
          // cada atendente já leu. Conversa sincronizada nasce por ler para
          // todo mundo, que é o estado seguro.
          lastMessageAt: chat.lastMessageAt,
        },
      });
    }
    this.logger.info({ instanceId, event: "chats_synced", count: chats.length });
    void this.backfillAvatars(instanceId, organizationId);
  }

  private async syncContacts(
    instanceId: string,
    organizationId: string,
    contacts: ProviderContact[],
  ): Promise<void> {
    for (const contact of contacts) {
      await this.prisma.contact.upsert({
        where: {
          whatsappInstanceId_externalId: {
            whatsappInstanceId: instanceId,
            externalId: contact.externalId,
          },
        },
        update: {
          ...(contact.name ? { name: contact.name } : {}),
          // Mesmo motivo dos participantes: o telefone pode só aparecer
          // numa sincronização posterior à criação do contato.
          ...(contact.phoneNumber ? { phoneNumber: contact.phoneNumber } : {}),
        },
        create: {
          organizationId,
          whatsappInstanceId: instanceId,
          externalId: contact.externalId,
          phoneNumber: contact.phoneNumber || null,
          name: contact.name,
        },
      });
    }
    this.logger.info({ instanceId, event: "contacts_synced", count: contacts.length });
  }

  /**
   * Grupo que manda mensagem e ainda não tem registro (criado agora, ou depois
   * que o número passou a rodar num provider que não sincroniza sozinho):
   * busca os grupos do número. Sem isto a conversa existe, mas o painel não
   * mostra quem está nela e o "@" não tem ninguém para marcar.
   */
  private async ensureGroupKnown(instanceId: string, externalChatId: string): Promise<void> {
    try {
      const known = await this.prisma.whatsAppGroup.findUnique({
        where: { whatsappInstanceId_externalId: { whatsappInstanceId: instanceId, externalId: externalChatId } },
        select: { id: true },
      });
      if (known) return;
      const pending = this.groupSync.requestForMissingGroup(instanceId, externalChatId);
      if (pending) {
        this.logger.info({ instanceId, event: "group_unknown_sync_requested" });
        await pending;
      }
    } catch (err) {
      this.logger.warn({ instanceId, event: "group_unknown_check_failed", error: String(err) });
    }
  }

  /**
   * Sincroniza agora os grupos do número (botão de atualizar do painel).
   * Espera terminar: quem chama quer ler o resultado logo em seguida.
   */
  async refreshGroups(instanceId: string): Promise<void> {
    await this.groupSync.request(instanceId);
  }

  private async fetchAndSyncGroups(instanceId: string, organizationId: string): Promise<void> {
    try {
      const groups = await this.provider.getGroups(instanceId);
      if (groups.length === 0) {
        this.logger.info({ instanceId, event: "groups_sync_empty" });
        return;
      }
      await this.syncGroups(instanceId, organizationId, groups);
    } catch (err) {
      this.logger.warn({ instanceId, event: "groups_sync_failed", error: String(err) });
    }
  }

  private async syncGroups(
    instanceId: string,
    organizationId: string,
    groups: ProviderGroup[],
  ): Promise<void> {
    const { departmentId, isBackup } = await this.instanceDefaults(instanceId);
    // O que já existia, para avisar a tela só do que mudou: grupo que acabou
    // de ganhar registro, ou cujo número de participantes mudou. Sem o aviso,
    // a conversa aberta continuaria dizendo "participantes ainda não
    // sincronizados" até alguém recarregar a página.
    const before = new Map(
      (
        await this.prisma.whatsAppGroup.findMany({
          where: { whatsappInstanceId: instanceId },
          select: { externalId: true, participantCount: true },
        })
      ).map((group) => [group.externalId, group.participantCount]),
    );
    for (const group of groups) {
      // Grupo é entidade de primeira classe: garante conversa + registro do grupo.
      const conversation = await this.prisma.conversation.upsert({
        where: {
          whatsappInstanceId_externalChatId: {
            whatsappInstanceId: instanceId,
            externalChatId: group.externalId,
          },
        },
        // O update não toca em archivedAt: sync não desarquiva nem arquiva
        // retroativamente — mesma regra do sync de chats.
        update: { title: group.name, type: "group" },
        create: {
          organizationId,
          whatsappInstanceId: instanceId,
          externalChatId: group.externalId,
          type: "group",
          title: group.name,
          departmentId,
          status: "open",
          // Número de backup: grupo sincronizado também nasce arquivado.
          ...(isBackup ? { archivedAt: new Date() } : {}),
        },
      });

      const record = await this.prisma.whatsAppGroup.upsert({
        where: {
          whatsappInstanceId_externalId: {
            whatsappInstanceId: instanceId,
            externalId: group.externalId,
          },
        },
        update: {
          name: group.name,
          description: group.description,
          participantCount: group.participantCount,
          conversationId: conversation.id,
        },
        create: {
          organizationId,
          whatsappInstanceId: instanceId,
          externalId: group.externalId,
          name: group.name,
          description: group.description,
          participantCount: group.participantCount,
          conversationId: conversation.id,
        },
      });

      for (const participant of group.participants) {
        await this.prisma.groupParticipant.upsert({
          where: {
            groupId_externalContactId: {
              groupId: record.id,
              externalContactId: participant.externalContactId,
            },
          },
          update: {
            isAdmin: participant.isAdmin,
            isSuperAdmin: participant.isSuperAdmin,
            ...(participant.name ? { name: participant.name } : {}),
            // O telefone precisa ser atualizado, e não só gravado na criação:
            // em grupos "@lid" ele costuma chegar em uma sincronização
            // posterior à que criou o participante.
            ...(participant.phoneNumber ? { phoneNumber: participant.phoneNumber } : {}),
          },
          create: {
            groupId: record.id,
            externalContactId: participant.externalContactId,
            phoneNumber: participant.phoneNumber,
            name: participant.name,
            isAdmin: participant.isAdmin,
            isSuperAdmin: participant.isSuperAdmin,
          },
        });
      }

      if (before.get(group.externalId) !== group.participantCount) {
        this.io
          .to(conversationAudience(organizationId, conversation))
          .emit(RealtimeEvents.GroupParticipants, { conversationId: conversation.id });
      }
    }
    this.logger.info({ instanceId, event: "groups_synced", count: groups.length });
    void this.backfillAvatars(instanceId, organizationId);
  }
}
