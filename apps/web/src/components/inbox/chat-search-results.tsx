"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MessageDto } from "@/lib/types";
import { searchSnippet, splitHighlight } from "@/lib/chat-search";
import { formatDateTime } from "@/lib/utils";

/**
 * Lista de resultados da busca dentro da conversa.
 *
 * Cada linha mostra um trecho CENTRADO no termo buscado (e não mais o começo
 * da mensagem), e passar o mouse ou chegar pelo teclado abre a mensagem
 * INTEIRA ao lado. Foi pedido da equipe: a mesma cobrança vai para várias
 * empresas com o mesmo começo de frase, e o que diferencia uma da outra fica
 * no meio ou no fim — sem ver, a atendente abria resultado por resultado.
 *
 * O balão é desenhado num portal, com posição fixa: a lista tem rolagem
 * própria (`overflow-y-auto`), e um balão posicionado dentro dela seria
 * cortado pela borda.
 */

const PREVIEW_WIDTH = 448; // ~28rem: largura de leitura confortável
const GAP = 6;
const HIDE_DELAY_MS = 120;

function senderLabel(message: MessageDto): string {
  return message.senderName ?? (message.direction === "outbound" ? "Você" : "Cliente");
}

function messageText(message: MessageDto): string {
  return message.content ?? message.filename ?? `[${message.type}]`;
}

function Highlighted({ text, term }: { text: string; term: string }) {
  return (
    <>
      {splitHighlight(text, term).map((part, index) =>
        part.match ? (
          <mark key={index} className="rounded-sm bg-brand-100 px-0.5 font-semibold text-brand-700">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

interface PreviewState {
  message: MessageDto;
  top: number;
  left: number;
  maxHeight: number;
  placeAbove: boolean;
}

export function ChatSearchResults({
  results,
  term,
  onSelect,
}: {
  results: MessageDto[];
  term: string;
  onSelect: (message: MessageDto) => void;
}) {
  const previewId = useId();
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  const cancelHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  }, []);

  // Atraso curto para o mouse conseguir sair da linha e entrar no balão (a
  // mensagem longa rola dentro dele) sem o balão sumir no caminho.
  const scheduleHide = useCallback(() => {
    cancelHide();
    hideTimer.current = setTimeout(() => setPreview(null), HIDE_DELAY_MS);
  }, [cancelHide]);

  const show = useCallback(
    (message: MessageDto, target: HTMLElement) => {
      cancelHide();
      const rect = target.getBoundingClientRect();
      const width = Math.min(PREVIEW_WIDTH, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const below = window.innerHeight - rect.bottom - GAP - 8;
      const above = rect.top - GAP - 8;
      // Abaixo da linha por padrão; acima só quando embaixo não cabe e em
      // cima cabe mais (linha perto do fim da tela).
      const placeAbove = below < 160 && above > below;
      setPreview({
        message,
        left,
        top: placeAbove ? rect.top - GAP : rect.bottom + GAP,
        maxHeight: Math.max(120, Math.min(320, placeAbove ? above : below)),
        placeAbove,
      });
    },
    [cancelHide],
  );

  // Nova busca ou lista trocada: o balão aberto pode ser de um resultado que
  // não está mais na tela.
  useEffect(() => {
    setPreview(null);
  }, [results]);

  // Rolar a página move a linha e deixaria o balão solto no lugar antigo.
  // A rolagem DENTRO do balão (mensagem longa) é a exceção: é a pessoa lendo.
  useEffect(() => {
    if (!preview) return;
    const close = () => setPreview(null);
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && previewRef.current?.contains(event.target)) return;
      setPreview(null);
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [preview]);

  useEffect(() => cancelHide, [cancelHide]);

  if (results.length === 0) {
    return <p className="py-2 text-center text-xs text-slate-400">Nenhuma mensagem encontrada.</p>;
  }

  return (
    <>
      {results.map((result) => {
        const active = preview?.message.id === result.id;
        return (
          <button
            key={result.id}
            type="button"
            onClick={() => {
              setPreview(null);
              onSelect(result);
            }}
            onMouseEnter={(event) => show(result, event.currentTarget)}
            onMouseLeave={scheduleHide}
            onFocus={(event) => show(result, event.currentTarget)}
            onBlur={scheduleHide}
            onKeyDown={(event) => {
              if (event.key === "Escape" && active) {
                event.stopPropagation();
                setPreview(null);
              }
            }}
            aria-describedby={active ? previewId : undefined}
            className="block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
          >
            <p className="text-[11px] font-medium text-slate-500">
              {senderLabel(result)} · {formatDateTime(result.timestamp)}
            </p>
            <p className="line-clamp-2 break-words text-xs text-slate-700">
              <Highlighted text={searchSnippet(messageText(result), term)} term={term} />
            </p>
          </button>
        );
      })}

      {preview &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={previewRef}
            id={previewId}
            role="tooltip"
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            style={{
              position: "fixed",
              left: preview.left,
              top: preview.top,
              width: Math.min(PREVIEW_WIDTH, window.innerWidth - 16),
              maxHeight: preview.maxHeight,
              transform: preview.placeAbove ? "translateY(-100%)" : undefined,
            }}
            className="thin-scroll z-50 overflow-y-auto rounded-lg border border-brand-400 bg-white px-3 py-2.5 shadow-xl"
          >
            <p className="mb-1 text-[11px] font-medium text-slate-500">
              {senderLabel(preview.message)} · {formatDateTime(preview.message.timestamp)}
            </p>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-800">
              <Highlighted text={messageText(preview.message)} term={term} />
            </p>
            <p className="mt-2 border-t border-slate-100 pt-1.5 text-[10px] text-slate-400">
              Clique no resultado para abrir este trecho da conversa.
            </p>
          </div>,
          document.body,
        )}
    </>
  );
}
