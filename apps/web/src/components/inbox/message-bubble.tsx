"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Ban,
  BarChart3,
  Check,
  CheckCheck,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  CornerUpLeft,
  Download,
  FileText,
  Forward,
  MapPin,
  Maximize2,
  MoreVertical,
  Pencil,
  Phone,
  PhoneMissed,
  Pin,
  PinOff,
  Smile,
  Trash2,
  User,
  Video,
  XCircle,
  Bot,
  GraduationCap,
} from "lucide-react";
import {
  EDIT_CONTENT_UNAVAILABLE_HINT,
  isAiMessage,
  EDIT_CONTENT_UNAVAILABLE_LABEL,
  isEditContentUnavailable,
  isEditableMessageType,
  MEDIA_PURGE_REASON_LABELS,
  readMediaPurgeReason,
  isWithinEditWindow,
  AI_ATTACHMENT_INSIGHT_TITLES,
  quotedPreviewText,
  readAiAttachmentInsight,
  readMessageVersions,
  readAiCorrection,
} from "@azvchat/shared";
import { api, fetchMediaBlobUrl } from "@/lib/api";
import { tallyPollVotes } from "@azvchat/shared";
import { useAuth } from "@/lib/auth-context";
import {
  audioOriginalExtension,
  documentKindLabel,
  downloadMessageAudio,
  downloadMessageMedia,
  type AudioDownloadFormat,
} from "@/lib/media-download";
import { cn, formatPhone } from "@/lib/utils";
import type { MessageDto } from "@/lib/types";
import { Spinner } from "@/components/ui";
import { AudioPlayer } from "./audio-player";
import { AiCorrectionModal } from "@/components/ai/ai-correction-modal";
import { FormattedText, makeMentionResolver } from "./formatted-text";

/** Emojis oferecidos no acesso rápido de reação. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

/**
 * Só aparece na bolha ENVIADA, que é verde claro com letra escura — por isso
 * os tons são escuros. O azul do WhatsApp (`#53bdeb`) daria 1,92:1 sobre esse
 * fundo, abaixo do 3:1 de ícone; o `sky-600` dá 3,69:1 e continua lendo como
 * "o check azul".
 */
function StatusIcon({ status }: { status: MessageDto["status"] }) {
  if (status === "pending") return <Clock className="h-3 w-3" />;
  if (status === "sent") return <Check className="h-3 w-3" />;
  if (status === "delivered") return <CheckCheck className="h-3 w-3" />;
  if (status === "read") return <CheckCheck className="h-3 w-3 text-sky-600" />;
  return <XCircle className="h-3 w-3 text-red-600" />;
}

/**
 * Cor determinística por remetente para distinguir participantes do grupo.
 *
 * É paleta CATEGÓRICA, não a cor da marca: aqui a cor só separa uma pessoa da
 * outra. Os dois tons roxos que existiam (`#4f46e5` e `#9333ea`) saíram junto
 * com o indigo do tema e viraram teal e rosa — matizes que continuam
 * distinguíveis entre si e não puxam a leitura para o verde da marca.
 */
const SENDER_COLORS = ["#0f766e", "#0891b2", "#16a34a", "#d97706", "#dc2626", "#be123c", "#0284c7", "#ca8a04"];
function senderColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return SENDER_COLORS[Math.abs(hash) % SENDER_COLORS.length] ?? "#0f766e";
}

/**
 * Marca "editada" ao lado do horário, no estilo do WhatsApp — discreta, sem
 * ocupar linha própria.
 *
 * Diferente do aplicativo, ela abre o que a mensagem dizia ANTES: o cliente
 * que corrige um valor, um CNPJ ou uma competência costuma corrigir
 * justamente o dado que a atendente já usou, e ver a versão anterior é o que
 * permite achar o que foi feito com o dado errado. Com várias edições, a
 * lista vem inteira, da mais antiga para a mais recente.
 *
 * É um botão (e não só hover) porque em telefone e tablet não existe passar
 * o mouse: o toque dá foco, e o `focus-within` do balão abre a lista igual.
 */
function EditedMark({ message, outbound }: { message: MessageDto; outbound: boolean }) {
  const versions = useMemo(() => readMessageVersions(message.metadata), [message.metadata]);
  // O cliente editou e o WhatsApp não entregou o texto novo. O aviso é
  // âmbar e não some no meio da linha do horário: o risco aqui não é
  // estético, é a atendente usar um valor que já foi corrigido.
  if (isEditContentUnavailable(message.metadata)) {
    return (
      <span className="group/edited relative flex">
        <button
          type="button"
          className="flex items-center gap-1 rounded bg-amber-100 px-1 font-medium not-italic text-amber-800"
          aria-label={EDIT_CONTENT_UNAVAILABLE_HINT}
        >
          <AlertTriangle className="h-3 w-3" /> {EDIT_CONTENT_UNAVAILABLE_LABEL}
        </button>
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full right-0 z-50 mb-1 w-64 max-w-[70vw] rounded-md bg-slate-800 p-2 text-left text-[11px] font-normal not-italic text-white opacity-0 shadow-lg transition-opacity duration-150 group-focus-within/edited:opacity-100 group-hover/edited:opacity-100 motion-reduce:transition-none"
        >
          {EDIT_CONTENT_UNAVAILABLE_HINT}
        </span>
      </span>
    );
  }
  if (versions.length === 0) {
    return <span className="italic">editada</span>;
  }
  return (
    <span className="group/edited relative flex">
      <button
        type="button"
        className={cn(
          "italic underline decoration-dotted underline-offset-2",
          outbound ? "text-chat-sent-meta" : "text-slate-400",
        )}
        aria-label={`Editada ${versions.length} ${versions.length === 1 ? "vez" : "vezes"}. Ver o conteúdo anterior.`}
      >
        editada
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full right-0 z-50 mb-1 w-64 max-w-[70vw] space-y-1.5 rounded-md bg-slate-800 p-2 text-left text-[11px] font-normal not-italic text-white opacity-0 shadow-lg transition-opacity duration-150 group-focus-within/edited:opacity-100 group-hover/edited:opacity-100 motion-reduce:transition-none"
      >
        <span className="block font-medium text-slate-300">
          {versions.length === 1 ? "Conteúdo anterior" : "Versões anteriores"}
        </span>
        {versions.map((version, index) => (
          <span key={`${version.at}-${index}`} className="block">
            <span className="block text-slate-400">
              {new Date(version.at).toLocaleString("pt-BR", {
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
            <span className="block whitespace-pre-wrap break-words">
              {version.content ?? "(sem texto)"}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * Enquete com apuração e voto. As opções mostram a contagem e uma barra
 * proporcional; clicar vota pelo número conectado (a seleção completa vai para
 * o WhatsApp, que substitui o voto anterior). Só dá para votar em enquete
 * RECEBIDA — o WhatsApp não deixa votar na própria; a enviada fica só como
 * placar. Os votos chegam decifrados pelo AstraCalls e atualizam em tempo real.
 */
function PollContent({ message, outbound }: { message: MessageDto; outbound: boolean }) {
  const options = useMemo(() => message.metadata?.pollOptions ?? [], [message.metadata?.pollOptions]);
  const selectableCount = message.metadata?.selectableCount ?? 1;
  const multi = selectableCount !== 1;
  const canVote = !outbound; // não se vota na própria enquete
  const tally = useMemo(
    () => tallyPollVotes(options, message.metadata?.votes),
    [options, message.metadata?.votes],
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  async function cast(next: string[]) {
    setSelected(next);
    setSaving(true);
    setError(false);
    try {
      await api.post(`/conversations/${message.conversationId}/polls/${message.id}/vote`, {
        selectedNames: next,
      });
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  function toggle(option: string) {
    if (!canVote || saving) return;
    if (multi) {
      const has = selected.includes(option);
      const next = has
        ? selected.filter((o) => o !== option)
        : [...selected, option].slice(0, selectableCount);
      void cast(next);
    } else {
      void cast(selected.includes(option) ? [] : [option]);
    }
  }

  const total = tally.totalVoters;
  return (
    <div className="min-w-[240px] space-y-1.5">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        <BarChart3 className="h-4 w-4" /> {message.content ?? "Enquete"}
      </p>
      <div className="space-y-1">
        {tally.options.map(({ option, count, voters }) => {
          const pct = total > 0 ? Math.round((count / total) * 100) : 0;
          const isSel = selected.includes(option);
          return (
            <button
              key={option}
              type="button"
              onClick={() => toggle(option)}
              disabled={!canVote || saving}
              title={voters.length ? voters.join(", ") : undefined}
              className={cn(
                "relative w-full overflow-hidden rounded-md border px-2 py-1 text-left text-xs transition-colors",
                canVote ? "cursor-pointer" : "cursor-default",
                outbound ? "border-black/10" : "border-slate-200",
                isSel
                  ? outbound
                    ? "bg-white/80"
                    : "bg-brand-50"
                  : outbound
                    ? "bg-white/40"
                    : "bg-slate-50",
                canVote && !isSel && (outbound ? "hover:bg-white/60" : "hover:bg-slate-100"),
              )}
            >
              <span
                className="absolute inset-y-0 left-0 bg-brand-500/15"
                style={{ width: `${pct}%` }}
                aria-hidden
              />
              <span className="relative flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  {canVote ? (
                    isSel ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-brand-600" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 shrink-0 opacity-40" />
                    )
                  ) : null}
                  <span className="break-words">{option}</span>
                </span>
                <span className="shrink-0 tabular-nums opacity-70">{count}</span>
              </span>
            </button>
          );
        })}
      </div>
      <p className={cn("text-[10px]", outbound ? "text-chat-sent-meta" : "text-slate-400")}>
        {error
          ? "Falha ao votar — tente de novo"
          : saving
            ? "Enviando voto…"
            : total === 0
              ? "Nenhum voto ainda"
              : `${total} ${total === 1 ? "voto" : "votos"}${multi ? " · escolha múltipla" : ""}`}
      </p>
    </div>
  );
}

/**
 * O QUE A IA ENTENDEU DO ANEXO, abaixo da mídia.
 *
 * A leitura só existe quando o atendimento por IA passou pela conversa (ver
 * `services/ai/attachments.ts`), e aparecer aqui não é enfeite: o resumo que a
 * IA deixa na nota interna, e a resposta que ela já mandou ao cliente, saem
 * deste texto. Sem ele na tela, a equipe teria de abrir o arquivo para conferir
 * se a IA entendeu certo — e leitura automática erra nome, número e valor.
 *
 * Só o SUCESSO é exibido: "não deu para ler" é informação do motor (que já
 * pediu ao cliente para escrever), e um aviso em cada anexo de conversa sem IA
 * seria ruído em cima do que a equipe abre sozinha. Recolhido por padrão, para
 * o texto de um PDF não empurrar a conversa inteira.
 */
function AttachmentInsight({ message, outbound }: { message: MessageDto; outbound: boolean }) {
  const insight = readAiAttachmentInsight(message.metadata);
  if (!insight || insight.status !== "ok" || !insight.text) return null;
  return (
    <details className="max-w-[18rem]">
      <summary
        className={cn(
          "flex cursor-pointer items-center gap-1 text-[10px] font-semibold uppercase tracking-wide",
          outbound ? "text-chat-sent-meta" : "text-slate-400",
        )}
      >
        <Bot className="h-3 w-3" /> {AI_ATTACHMENT_INSIGHT_TITLES[insight.kind]}
      </summary>
      <p
        className={cn(
          "mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-2 text-xs",
          outbound ? "border-chat-sent-meta/40 text-chat-sent-text" : "border-slate-200 text-slate-600",
        )}
      >
        {insight.text}
      </p>
    </details>
  );
}

function MediaContent({
  message,
  outbound,
  onOpenMedia,
  conversationTitle,
}: {
  message: MessageDto;
  outbound: boolean;
  /** Abre a lightbox de tela cheia — quem gerencia é a Inbox. */
  onOpenMedia?: (message: MessageDto) => void;
  /**
   * Nome exibido da conversa — entra no nome do arquivo de áudio baixado. Vem
   * do DTO, onde `customTitle` já venceu `title`.
   */
  conversationTitle?: string | null;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const isVisual = message.type === "image" || message.type === "sticker";
  const isAudio = message.type === "audio";
  const isVideo = message.type === "video";

  useEffect(() => {
    if (!message.hasMedia) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    if (isVisual || isAudio || isVideo) {
      fetchMediaBlobUrl(message.id)
        .then((blobUrl) => {
          if (cancelled) {
            URL.revokeObjectURL(blobUrl);
            return;
          }
          objectUrl = blobUrl;
          setUrl(blobUrl);
        })
        .catch(() => setFailed(true));
    }
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [message.id, message.hasMedia, isVisual, isAudio, isVideo]);

  if (!message.hasMedia) {
    // Arquivo apagado de propósito pela guarda de mídia (chips de backup e
    // vídeos velhos; services/media-retention.ts na API): dizer isso, senão a bolha parece
    // defeito e alguém vai investigar um arquivo que não volta.
    const purgeReason = readMediaPurgeReason(message.metadata);
    if (purgeReason) {
      return <p className="text-xs italic opacity-70">{MEDIA_PURGE_REASON_LABELS[purgeReason]}</p>;
    }
    return (
      <p className="text-xs italic opacity-70">
        {message.type === "image" ? "Imagem indisponível" : "Mídia indisponível"}
      </p>
    );
  }

  async function download() {
    setDownloadFailed(false);
    setDownloading(true);
    try {
      // Mesmo caminho autenticado da exibição — link comum não envia o
      // header Authorization, então o navegador só salva depois do fetch.
      await downloadMessageMedia(message);
    } catch {
      // O 401 já redirecionou para o login dentro do client; o que sobra é
      // arquivo que sumiu do storage ou falha de rede.
      setDownloadFailed(true);
    } finally {
      setDownloading(false);
    }
  }

  // Nem a ingestão nem o metadata guardam largura/altura da mídia (ver
  // CLAUDE.md), então não há dimensão real para reservar aqui — só um
  // palpite, que erraria tanto quanto o problema que veio resolver. Quem
  // corrige a bolha crescendo depois do carregamento (e empurrando a
  // rolagem presa ao fim) é o `ResizeObserver` de `message-scroll.ts`,
  // que reage ao tamanho de verdade em vez de adivinhar.
  if (isVisual) {
    if (failed) return <p className="text-xs italic opacity-70">Falha ao carregar imagem</p>;
    if (!url) return <div className="h-40 w-52 animate-pulse rounded-lg bg-slate-200/60" />;
    return (
      <div className="space-y-1.5">
        <button
          type="button"
          onClick={() => onOpenMedia?.(message)}
          aria-label={message.type === "sticker" ? "Ampliar figurinha" : "Ampliar imagem"}
          className="block cursor-zoom-in"
        >
          <img src={url} alt="Imagem" className="max-h-72 max-w-full rounded-lg" />
        </button>
        <AttachmentInsight message={message} outbound={outbound} />
      </div>
    );
  }
  if (isAudio) {
    if (failed) return <p className="text-xs italic opacity-70">Falha ao carregar áudio</p>;
    if (!url) return <div className="h-10 w-56 animate-pulse rounded-lg bg-slate-200/60" />;
    return (
      <div className="space-y-1.5">
        <AudioPlayer
          src={url}
          outbound={outbound}
          durationSeconds={message.metadata?.durationSeconds}
          onDownload={(format: AudioDownloadFormat) =>
            downloadMessageAudio(message, conversationTitle ?? null, format)
          }
          originalExtension={audioOriginalExtension(message.mimeType)}
        />
        <AttachmentInsight message={message} outbound={outbound} />
      </div>
    );
  }
  if (isVideo) {
    if (failed) return <p className="text-xs italic opacity-70">Falha ao carregar vídeo</p>;
    if (!url) return <div className="h-40 w-52 animate-pulse rounded-lg bg-slate-200/60" />;
    return (
      <div className="relative">
        <video controls src={url} className="max-h-72 max-w-full rounded-lg" />
        {/* O clique no vídeo fica com os controles nativos; ampliar ganha
            botão próprio para não disputar o play. */}
        <button
          type="button"
          onClick={() => onOpenMedia?.(message)}
          title="Ampliar vídeo"
          aria-label="Ampliar vídeo"
          className="absolute right-1.5 top-1.5 rounded-full bg-slate-900/60 p-1.5 text-white transition-colors hover:bg-slate-900/80"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }
  // Documentos e demais tipos: cartão com o que existe (nome e tipo — tamanho
  // não é gravado pela ingestão) e botão de baixar com estado próprio.
  const kindLabel = documentKindLabel(message.mimeType);
  return (
    <div className="w-full min-w-0 rounded-lg bg-black/5 px-3 py-2">
      <div className="flex items-center gap-2.5">
        <FileText className="h-8 w-8 shrink-0 opacity-60" />
        <div className="min-w-0 flex-1">
          {/* Nome longo sem espaços (bem comum em anexo) não pode empurrar a
              bolha para fora da tela: corta com reticências; o nome inteiro
              fica acessível ao passar o mouse. */}
          <p className="truncate text-sm font-medium" title={message.filename ?? "Documento"}>
            {message.filename ?? "Documento"}
          </p>
          {kindLabel && (
            <p className="truncate text-xs opacity-60" title={kindLabel}>
              {kindLabel}
            </p>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={() => void download()}
        disabled={downloading}
        className="mt-1.5 flex items-center gap-1.5 text-xs font-medium underline-offset-2 transition-opacity hover:underline disabled:opacity-60"
      >
        {downloading ? (
          <Spinner className="h-3 w-3" />
        ) : (
          <Download className="h-3 w-3" />
        )}
        {downloading ? "Baixando..." : "Baixar"}
      </button>
      {downloadFailed && (
        <p className="mt-1 text-xs italic opacity-80">Falha ao baixar o arquivo. Tente novamente.</p>
      )}
      <div className="mt-1.5">
        <AttachmentInsight message={message} outbound={outbound} />
      </div>
    </div>
  );
}

/** Agrupa reações iguais para exibir "👍 2". */
function groupReactions(message: MessageDto) {
  const map = new Map<string, { count: number; names: string[]; mine: boolean }>();
  for (const reaction of message.reactions) {
    const entry = map.get(reaction.emoji) ?? { count: 0, names: [], mine: false };
    entry.count += 1;
    if (reaction.senderName) entry.names.push(reaction.senderName);
    if (reaction.fromMe) entry.mine = true;
    map.set(reaction.emoji, entry);
  }
  return [...map.entries()];
}

export function MessageBubble({
  message,
  isGroup,
  showSender,
  pinned,
  canPin,
  onReact,
  onReply,
  onForward,
  onEdit,
  onDelete,
  onPin,
  onUnpin,
  onOpenMedia,
  onQuotedClick,
  senderAvatar,
  mentionNames,
  conversationTitle,
}: {
  message: MessageDto;
  isGroup: boolean;
  showSender: boolean;
  /** Está entre as fixadas da conversa agora — desenha a marca discreta na
   * bolha, para quem rola a conversa entender por que ela está no topo. */
  pinned: boolean;
  /** Mesma chave (`message.pin`) que decide o item do menu — esconder e
   * recusar andam sempre juntos. */
  canPin: boolean;
  onReact: (message: MessageDto, emoji: string) => void;
  onReply: (message: MessageDto) => void;
  onForward: (message: MessageDto) => void;
  onEdit: (message: MessageDto) => void;
  onDelete: (message: MessageDto) => void;
  onPin: (message: MessageDto) => void;
  onUnpin: (message: MessageDto) => void;
  /** Clique em imagem/vídeo/figurinha — abre a lightbox de tela cheia. */
  onOpenMedia?: (message: MessageDto) => void;
  /**
   * Clique no bloco de citação — navega até a mensagem original. Só é
   * oferecido quando a original existe no banco (`quoted.id`); citação de
   * mensagem anterior à conexão do número fica visível, mas sem link.
   */
  onQuotedClick?: (quotedMessageId: string) => void;
  /** Foto de quem enviou — exibida ao lado das mensagens recebidas */
  senderAvatar?: ReactNode;
  /**
   * Nome de cada participante do grupo por dígitos do identificador, para
   * trocar o número marcado pelo nome. Sem ele a marcação continua sendo
   * exibida como veio — nunca como JID cru.
   */
  mentionNames?: Map<string, string>;
  /**
   * Nome exibido da conversa, usado para nomear o arquivo no download de áudio
   * (a equipe anexa esse arquivo em e-mail e em processo, e o id da mensagem
   * obrigaria a renomear à mão).
   */
  conversationTitle?: string | null;
}) {
  const outbound = message.direction === "outbound";
  // A lista de marcados é da mensagem; o cadastro de nomes é do grupo. Só a
  // combinação dos dois vira nome na tela.
  const resolveMention = useMemo(
    () => makeMentionResolver(message.metadata?.mentions ?? [], mentionNames ?? new Map()),
    [message.metadata?.mentions, mentionNames],
  );
  const senderKey = message.senderExternalId ?? message.senderPhone ?? "?";
  const senderLabel =
    message.senderName ?? (message.senderPhone ? formatPhone(message.senderPhone) : "Desconhecido");
  const [menuOpen, setMenuOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const reactions = groupReactions(message);
  const { can } = useAuth();
  // Treinar a IA é a chave própria (`ai.knowledge.manage`) ou a ampla de
  // configurar agentes — a mesma régua da rota, para o item sumir quando a
  // API recusaria.
  const canCorrect =
    outbound && !message.deletedAt && isAiMessage(message.metadata) && (can("ai.knowledge.manage") || can("ai.agent.manage"));
  const correction = isAiMessage(message.metadata) ? readAiCorrection(message.metadata) : null;

  useEffect(() => {
    if (!menuOpen && !emojiOpen) return;
    const close = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
        setEmojiOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen, emojiOpen]);

  return (
    <div
      ref={containerRef}
      className={cn("group relative flex items-end gap-1", outbound ? "justify-end" : "justify-start")}
    >
      {/* Foto de quem enviou (mensagens recebidas); espaçador nas seguintes
          do mesmo remetente para manter o alinhamento das bolhas. */}
      {!outbound && (
        <div className="mb-0.5 w-8 shrink-0">{showSender ? senderAvatar : null}</div>
      )}

      {/* Ações aparecem ao passar o mouse */}
      {outbound && (
        <MessageActions
          side="left"
          message={message}
          pinned={pinned}
          canPin={canPin}
          menuOpen={menuOpen}
          emojiOpen={emojiOpen}
          setMenuOpen={setMenuOpen}
          setEmojiOpen={setEmojiOpen}
          onReact={onReact}
          onReply={onReply}
          onForward={onForward}
          onEdit={onEdit}
          onDelete={onDelete}
          onPin={onPin}
          onUnpin={onUnpin}
          onCorrect={canCorrect ? () => setCorrecting(true) : undefined}
        />
      )}

      <div
        className={cn(
          "max-w-[75%] overflow-hidden rounded-2xl px-3.5 py-2 shadow-sm",
          outbound
            ? "rounded-br-md bg-chat-sent text-chat-sent-text"
            : "rounded-bl-md border border-slate-200 bg-white text-slate-900",
        )}
      >
        {/* Identificação do participante em grupos (quando identificável) */}
        {isGroup && !outbound && showSender && (message.senderName || message.senderPhone) && (
          <p
            className="mb-0.5 flex items-center gap-1 text-xs font-semibold"
            style={{ color: senderColor(senderKey) }}
          >
            <User className="h-3 w-3" />
            {senderLabel}
            {message.senderPhone && message.senderName && (
              <span className="font-normal opacity-60">{formatPhone(message.senderPhone)}</span>
            )}
          </p>
        )}
        {outbound && message.senderName && showSender && (
          <p className="mb-0.5 flex items-center gap-1 text-xs font-semibold text-chat-sent-meta">
            {/* Mensagem gerada pela IA: o ícone diz de onde saiu, e o nome é o
                do agente. A origem mora em `metadata.origem` (nunca deduzida
                do texto), para a auditoria e a tela concordarem. */}
            {isAiMessage(message.metadata) && <Bot className="h-3 w-3" aria-label="Enviada pela IA" />}
            {message.senderName}
            {isAiMessage(message.metadata) && <span className="font-normal opacity-60">· IA</span>}
          </p>
        )}

        {/* Pré-visualização da mensagem citada. Vira botão quando a original
            existe no banco (clicar navega até ela); sem a original o bloco
            continua aparecendo com o resumo guardado — citação nunca some. */}
        {message.quoted &&
          (() => {
            const quotedId = message.quoted.id;
            const inner = (
              <>
                <p className="font-semibold">{message.quoted.senderName ?? "Mensagem"}</p>
                <p className="line-clamp-2">
                  {quotedPreviewText(message.quoted.content, message.quoted.type)}
                </p>
              </>
            );
            const tone = outbound
              ? "border-brand-600 text-chat-sent-meta"
              : "border-brand-400 text-slate-500";
            return quotedId && onQuotedClick ? (
              <button
                type="button"
                onClick={() => onQuotedClick(quotedId)}
                title="Ir até a mensagem original"
                className={cn(
                  "mb-1.5 block w-full cursor-pointer rounded-r border-l-2 py-0.5 pl-2 text-left text-xs transition-colors hover:bg-black/5",
                  tone,
                )}
              >
                {inner}
              </button>
            ) : (
              <div className={cn("mb-1.5 border-l-2 py-0.5 pl-2 text-xs", tone)}>{inner}</div>
            );
          })()}

        {message.deletedAt ? (
          <p
            className={cn(
              "flex items-center gap-1.5 text-sm italic",
              outbound ? "text-chat-sent-meta" : "text-slate-400",
            )}
          >
            <Ban className="h-3.5 w-3.5" /> Esta mensagem foi apagada
          </p>
        ) : message.type === "call" ? (
          <p
            className={cn(
              "flex items-center gap-1.5 text-sm",
              message.metadata?.callStatus === "missed" ||
                message.metadata?.callStatus === "rejected"
                ? "text-red-600"
                : "text-slate-700",
            )}
          >
            {message.metadata?.isVideo ? (
              <Video className="h-4 w-4" />
            ) : message.metadata?.callStatus === "missed" ||
              message.metadata?.callStatus === "rejected" ? (
              <PhoneMissed className="h-4 w-4" />
            ) : (
              <Phone className="h-4 w-4" />
            )}
            {message.content ?? "Chamada"}
          </p>
        ) : message.type === "poll" ? (
          <PollContent message={message} outbound={outbound} />
        ) : message.type === "location" ? (
          <p className="flex items-center gap-1.5 text-sm">
            <MapPin className="h-4 w-4" /> {message.content ?? "Localização"}
          </p>
        ) : message.type === "text" ? (
          <FormattedText
            text={message.content ?? ""}
            resolveMention={resolveMention}
            className="whitespace-pre-wrap break-words text-sm"
          />
        ) : (
          <div className="space-y-1.5">
            <MediaContent
              message={message}
              outbound={outbound}
              onOpenMedia={onOpenMedia}
              conversationTitle={conversationTitle}
            />
            {message.content && (
              <FormattedText
                text={message.content}
                resolveMention={resolveMention}
                className="whitespace-pre-wrap break-words text-sm"
              />
            )}
          </div>
        )}

        {/* A bolha enviada é o verde claro do WhatsApp com letra escura, então
            aqui o horário e o check também são escuros. O tom vem do token
            `chat-sent-meta`, medido em 4,83:1 sobre esse fundo — o cinza do
            próprio WhatsApp daria 4,19:1, e o horário tem 10px. */}
        <p
          className={cn(
            "mt-1 flex items-center justify-end gap-1 text-[10px]",
            outbound ? "text-chat-sent-meta" : "text-slate-400",
          )}
        >
          {/* Marca discreta: por que esta bolha está destacada lá em cima. */}
          {pinned && !message.deletedAt && (
            <Pin className="h-3 w-3 shrink-0" aria-label="Mensagem fixada" />
          )}
          {message.editedAt && !message.deletedAt && (
            <EditedMark message={message} outbound={outbound} />
          )}
          {new Date(message.timestamp).toLocaleTimeString("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
          })}
          {outbound && !message.deletedAt && <StatusIcon status={message.status} />}
        </p>

        {/* Recibo da correção: a equipe vê que esta resposta já ensinou a IA,
            e por quem. A mensagem do cliente continua a mesma. */}
        {correction && !message.deletedAt && (
          <button
            type="button"
            disabled={!canCorrect}
            onClick={() => setCorrecting(true)}
            title={canCorrect ? "Ver ou editar a correção" : undefined}
            className="mt-1 flex items-center gap-1 rounded-full border border-black/10 bg-white/60 px-2 py-0.5 text-[10px] text-chat-sent-meta enabled:hover:bg-white"
          >
            <GraduationCap className="h-3 w-3" />
            Corrigida por {correction.byName} em{" "}
            {new Date(correction.at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
          </button>
        )}

        {/* Reações */}
        {reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {reactions.map(([emoji, info]) => (
              <button
                key={emoji}
                onClick={() => onReact(message, info.mine ? "" : emoji)}
                title={info.names.join(", ")}
                className={cn(
                  "flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[11px] transition-colors",
                  info.mine
                    ? "border-brand-400 bg-brand-50 text-brand-700"
                    : outbound
                      ? "border-black/10 bg-white/60 text-slate-600"
                      : "border-slate-200 bg-slate-50 text-slate-600",
                )}
              >
                <span>{emoji}</span>
                {info.count > 1 && <span className="font-medium">{info.count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      {!outbound && (
        <MessageActions
          side="right"
          message={message}
          pinned={pinned}
          canPin={canPin}
          menuOpen={menuOpen}
          emojiOpen={emojiOpen}
          setMenuOpen={setMenuOpen}
          setEmojiOpen={setEmojiOpen}
          onReact={onReact}
          onReply={onReply}
          onForward={onForward}
          onEdit={onEdit}
          onDelete={onDelete}
          onPin={onPin}
          onUnpin={onUnpin}
        />
      )}
      {correcting && <AiCorrectionModal messageId={message.id} onClose={() => setCorrecting(false)} />}
    </div>
  );
}

function MessageActions({
  side,
  message,
  pinned,
  canPin,
  menuOpen,
  emojiOpen,
  setMenuOpen,
  setEmojiOpen,
  onReact,
  onReply,
  onForward,
  onEdit,
  onDelete,
  onPin,
  onUnpin,
  onCorrect,
}: {
  side: "left" | "right";
  message: MessageDto;
  pinned: boolean;
  canPin: boolean;
  menuOpen: boolean;
  emojiOpen: boolean;
  setMenuOpen: (value: boolean) => void;
  setEmojiOpen: (value: boolean) => void;
  onReact: (message: MessageDto, emoji: string) => void;
  onReply: (message: MessageDto) => void;
  onForward: (message: MessageDto) => void;
  onEdit: (message: MessageDto) => void;
  onDelete: (message: MessageDto) => void;
  onPin: (message: MessageDto) => void;
  onUnpin: (message: MessageDto) => void;
  /** Só existe em resposta da IA e para quem pode treiná-la. */
  onCorrect?: () => void;
}) {
  const { can } = useAuth();
  const outbound = message.direction === "outbound";
  // A regra de quem pode ser editada é do WhatsApp e mora no shared: tipo com
  // texto (mídia entra pela legenda) e dentro da janela de poucos minutos.
  // Oferecer o botão fora disso faria o servidor recusar e a Inbox mostrar
  // um texto que o cliente nunca recebeu.
  // Às condições do WhatsApp somam-se as chaves do catálogo: o botão precisa
  // sumir exatamente quando a API recusa, senão desligar a chave produziria
  // um item de menu que só dá erro.
  const canEdit =
    can("message.edit_sent") &&
    outbound &&
    !message.deletedAt &&
    isEditableMessageType(message.type) &&
    isWithinEditWindow(message.timestamp);
  const canDelete = can("message.delete_sent") && outbound && !message.deletedAt;

  if (message.deletedAt) return null;

  return (
    <div
      className={cn(
        "relative flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100",
        (menuOpen || emojiOpen) && "opacity-100",
      )}
    >
      <button
        onClick={() => {
          setEmojiOpen(!emojiOpen);
          setMenuOpen(false);
        }}
        title="Reagir"
        className="rounded-full p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-600"
      >
        <Smile className="h-4 w-4" />
      </button>
      <button
        onClick={() => {
          setMenuOpen(!menuOpen);
          setEmojiOpen(false);
        }}
        title="Mais ações"
        className="rounded-full p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-600"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {emojiOpen && (
        <div
          className={cn(
            "absolute bottom-full z-20 mb-1 flex gap-0.5 rounded-full border border-slate-200 bg-white p-1 shadow-lg",
            side === "left" ? "left-0" : "right-0",
          )}
        >
          {QUICK_REACTIONS.map((emoji) => (
            <button
              key={emoji}
              onClick={() => {
                onReact(message, emoji);
                setEmojiOpen(false);
              }}
              className="rounded-full px-1 text-lg transition-transform hover:scale-125"
            >
              {emoji}
            </button>
          ))}
        </div>
      )}

      {menuOpen && (
        <div
          className={cn(
            "absolute bottom-full z-20 mb-1 w-44 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg",
            side === "left" ? "left-0" : "right-0",
          )}
        >
          <button
            onClick={() => {
              onReply(message);
              setMenuOpen(false);
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
          >
            <CornerUpLeft className="h-3.5 w-3.5" /> Responder
          </button>
          <button
            onClick={() => {
              onForward(message);
              setMenuOpen(false);
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
          >
            <Forward className="h-3.5 w-3.5" /> Encaminhar
          </button>
          {message.content && (
            <button
              onClick={() => {
                void navigator.clipboard.writeText(message.content ?? "");
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <Copy className="h-3.5 w-3.5" /> Copiar texto
            </button>
          )}
          {canPin &&
            (pinned ? (
              <button
                onClick={() => {
                  onUnpin(message);
                  setMenuOpen(false);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
              >
                <PinOff className="h-3.5 w-3.5" /> Desafixar
              </button>
            ) : (
              <button
                onClick={() => {
                  onPin(message);
                  setMenuOpen(false);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
              >
                <Pin className="h-3.5 w-3.5" /> Fixar
              </button>
            ))}
          {onCorrect && (
            <button
              onClick={() => {
                onCorrect();
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <GraduationCap className="h-3.5 w-3.5" /> Corrigir resposta
            </button>
          )}
          {canEdit && (
            <button
              onClick={() => {
                onEdit(message);
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <Pencil className="h-3.5 w-3.5" /> Editar
            </button>
          )}
          {canDelete && (
            <button
              onClick={() => {
                onDelete(message);
                setMenuOpen(false);
              }}
              className="flex w-full items-center gap-2 border-t border-slate-100 px-3 py-1.5 text-left text-xs text-red-600 hover:bg-red-50"
            >
              <Trash2 className="h-3.5 w-3.5" /> Apagar para todos
            </button>
          )}
        </div>
      )}
    </div>
  );
}
