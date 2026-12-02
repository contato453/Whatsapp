"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ImagePlus, Mic, Trash2 } from "lucide-react";
import {
  BROADCAST_IMAGE_MIME_TYPES,
  BROADCAST_LIMITS,
  BROADCAST_MEDIA_TYPE_LABELS,
  type BroadcastCampaignMediaDto,
  type BroadcastMediaType,
} from "@azvchat/shared";
import { broadcastApi } from "@/lib/api";
import { AudioRecorder } from "@/components/inbox/audio-recorder";
import { Button, Spinner } from "@/components/ui";

/**
 * O ANEXO DA CAMPANHA na tela: uma imagem do computador OU uma mensagem de
 * voz gravada no microfone, nunca as duas.
 *
 * O anexo só sobe quando a campanha é SALVA (o formulário chama
 * `uploadMedia` depois de criar ou atualizar): na criação a campanha ainda
 * não existe, e subir antes deixaria arquivo órfão de toda campanha que
 * alguém começou e desistiu. Enquanto isso ele vive aqui, como rascunho.
 */

/** O que o formulário guarda sobre o anexo até salvar. */
export type CampaignMediaDraft =
  | { kind: "saved"; media: BroadcastCampaignMediaDto }
  | { kind: "new"; type: BroadcastMediaType; file: File; previewUrl: string }
  | null;

export function draftMediaType(draft: CampaignMediaDraft): BroadcastMediaType | null {
  if (!draft) return null;
  return draft.kind === "saved" ? draft.media.type : draft.type;
}

export function CampaignMediaPicker({
  campaignId,
  value,
  onChange,
  disabled,
}: {
  /** Campanha já salva — só para carregar o anexo gravado. */
  campaignId?: string;
  value: CampaignMediaDraft;
  onChange: (next: CampaignMediaDraft) => void;
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  // A URL temporária da prévia é revogada quando o rascunho troca ou some.
  useEffect(() => {
    return () => {
      if (value?.kind === "new") URL.revokeObjectURL(value.previewUrl);
    };
  }, [value]);

  function escolherImagem(file: File | undefined) {
    setError(null);
    if (!file) return;
    if (!(BROADCAST_IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
      setError("Use uma imagem JPG, PNG ou WebP.");
      return;
    }
    onChange({ kind: "new", type: "image", file, previewUrl: URL.createObjectURL(file) });
  }

  function usarGravacao(file: File) {
    setError(null);
    onChange({ kind: "new", type: "audio", file, previewUrl: URL.createObjectURL(file) });
  }

  if (value) {
    return (
      <div className="space-y-2">
        <div className="flex items-start gap-3 rounded-lg border border-slate-200 bg-white p-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-xs font-medium text-slate-700">
              {BROADCAST_MEDIA_TYPE_LABELS[draftMediaType(value)!]}
              {value.kind === "new" && (
                <span className="ml-1.5 font-normal text-slate-500">— sobe ao salvar</span>
              )}
            </p>
            {value.kind === "new" ? (
              value.type === "image" ? (
                <img src={value.previewUrl} alt="Imagem da campanha" className="max-h-48 rounded-md" />
              ) : (
                <audio controls src={value.previewUrl} className="h-9 w-full max-w-sm" />
              )
            ) : campaignId ? (
              <CampaignMediaPreview campaignId={campaignId} media={value.media} />
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            title="Remover anexo"
            onClick={() => onChange(null)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
        {draftMediaType(value) === "audio" && (
          <p className="text-[11px] text-slate-500">
            Chega como mensagem de voz, logo depois do texto — o WhatsApp não aceita legenda em
            áudio. Até {Math.floor(BROADCAST_LIMITS.MAX_VOICE_NOTE_SECONDS / 60)} minutos.
          </p>
        )}
        {draftMediaType(value) === "image" && (
          <p className="text-[11px] text-slate-500">
            O texto (e as variações) vai como legenda da imagem, numa mensagem só.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
        >
          <ImagePlus className="h-3.5 w-3.5" />
          Escolher imagem
        </Button>
        <input
          ref={inputRef}
          type="file"
          accept={BROADCAST_IMAGE_MIME_TYPES.join(",")}
          className="hidden"
          onChange={(event) => {
            escolherImagem(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <AudioRecorder
          disabled={disabled}
          idleLabel="Gravar mensagem de voz"
          sendLabel="Usar este áudio"
          onSend={usarGravacao}
        />
      </div>
      {error && (
        <p className="flex items-center gap-1.5 text-xs text-red-600">
          <AlertTriangle className="h-3.5 w-3.5" />
          {error}
        </p>
      )}
    </div>
  );
}

/** O anexo JÁ SALVO, buscado pela rota autenticada. */
export function CampaignMediaPreview({
  campaignId,
  media,
}: {
  campaignId: string;
  media: BroadcastCampaignMediaDto;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let ativo = true;
    let criada: string | null = null;
    setUrl(null);
    setFailed(false);
    broadcastApi.campaigns
      .mediaBlobUrl(campaignId)
      .then((blobUrl) => {
        criada = blobUrl;
        if (ativo) setUrl(blobUrl);
        else URL.revokeObjectURL(blobUrl);
      })
      .catch(() => ativo && setFailed(true));
    return () => {
      ativo = false;
      if (criada) URL.revokeObjectURL(criada);
    };
    // O tipo e a duração mudam quando o anexo é trocado — é o sinal de rebuscar.
  }, [campaignId, media.type, media.seconds, media.filename]);

  if (failed) return <p className="text-xs text-red-600">Não foi possível carregar o anexo.</p>;
  if (!url) return <Spinner />;
  if (media.type === "image") {
    return <img src={url} alt="Imagem da campanha" className="max-h-48 rounded-md" />;
  }
  return (
    <div className="flex items-center gap-2">
      <Mic className="h-3.5 w-3.5 shrink-0 text-slate-400" />
      <audio controls src={url} className="h-9 w-full max-w-sm" />
    </div>
  );
}
