"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AI_CORRECTION_ANSWER_MAX_CHARS,
  AI_CORRECTION_QUESTION_MAX_CHARS,
  type AiCorrectionContextDto,
} from "@azvchat/shared";
import { ApiError, aiApi } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";
import { Button, Field, Modal, Spinner, Textarea } from "@/components/ui";
import { Notice, Toggle } from "./ai-ui";

/**
 * "Corrigir resposta": a equipe escreve a resposta certa para uma mensagem
 * que a IA mandou, e ela vira pergunta e resposta na base do agente.
 *
 * O texto da IA aparece só para LER (é o que o cliente recebeu, e nada aqui
 * muda isso); a resposta certa começa preenchida com ele, porque o caso comum
 * é ajustar um trecho, não reescrever do zero. A pergunta começa com as
 * mensagens do cliente logo antes da resposta, e quem corrige pode reescrever
 * para o jeito que outros clientes perguntariam a mesma coisa.
 *
 * Vai num portal: a bolha fica dentro da lista rolável da conversa, e o modal
 * não pode herdar o recorte nem os eventos de mouse dela.
 */
export function AiCorrectionModal({ messageId, onClose }: { messageId: string; onClose: () => void }) {
  const [context, setContext] = useState<AiCorrectionContextDto | null>(null);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [active, setActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    aiApi
      .correctionContext(messageId)
      .then((data) => {
        if (!alive) return;
        setContext(data);
        setQuestion(data.correction?.question ?? data.suggestedQuestion);
        setAnswer(data.correction?.answer ?? data.aiAnswer);
        setActive(data.correction?.active ?? true);
      })
      .catch((err) => {
        if (alive) setError(err instanceof ApiError ? err.message : "Não foi possível abrir a correção");
      });
    return () => {
      alive = false;
    };
  }, [messageId]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const correction = await aiApi.saveCorrection(messageId, { question, answer, active });
      setContext((current) => (current ? { ...current, correction } : current));
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Não foi possível salvar a correção");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm("Excluir esta correção? A IA deixa de usar o que foi ensinado aqui.")) return;
    setBusy(true);
    setError(null);
    try {
      await aiApi.deleteCorrection(messageId);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Não foi possível excluir a correção");
      setBusy(false);
    }
  }

  const unchanged = context && !context.correction && answer.trim() === context.aiAnswer.trim();

  const body = (
    <Modal open onClose={onClose} title="Corrigir resposta da IA" wide>
      {!context && !error ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-4">
          {context && (
            <>
              <p className="text-sm text-slate-500">
                A correção entra na base de conhecimento
                {context.agent ? (
                  <>
                    {" "}
                    do agente <span className="font-medium text-slate-700">{context.agent.name}</span>
                  </>
                ) : null}{" "}
                e vale para as próximas respostas. Nada é enviado ao cliente.
              </p>
              {context.correction && (
                <p className="text-xs text-slate-500">
                  Corrigida por {context.correction.createdBy?.name ?? "alguém da equipe"} em{" "}
                  {formatDateTime(context.correction.createdAt)}
                  {context.correction.updatedAt !== context.correction.createdAt && (
                    <> · última alteração em {formatDateTime(context.correction.updatedAt)}</>
                  )}
                </p>
              )}
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">O que a IA respondeu</p>
                <p className="whitespace-pre-wrap text-sm text-slate-700">{context.aiAnswer || "(mensagem sem texto)"}</p>
              </div>
              <Field label="Pergunta do cliente">
                <Textarea
                  rows={3}
                  maxLength={AI_CORRECTION_QUESTION_MAX_CHARS}
                  value={question}
                  placeholder="Ex.: Qual o prazo para entregar a DCTFWeb?"
                  onChange={(event) => {
                    setQuestion(event.target.value);
                    setSaved(false);
                  }}
                />
              </Field>
              <p className="-mt-2 text-[11px] text-slate-400">
                Escreva do jeito que um cliente perguntaria. É por ela que a IA acha a resposta certa da próxima vez.
              </p>
              <Field label="Resposta certa">
                <Textarea
                  rows={6}
                  maxLength={AI_CORRECTION_ANSWER_MAX_CHARS}
                  value={answer}
                  onChange={(event) => {
                    setAnswer(event.target.value);
                    setSaved(false);
                  }}
                />
              </Field>
              <Toggle
                checked={active}
                onChange={(checked) => {
                  setActive(checked);
                  setSaved(false);
                }}
                label="Usar esta correção"
                hint="Desligada, a correção fica guardada, mas a IA não a consulta."
              />
            </>
          )}
          {error && <Notice tone="error">{error}</Notice>}
          {saved && <Notice tone="ok">Correção salva. A IA passa a usá-la nas próximas respostas.</Notice>}
          {unchanged && <Notice tone="info">A resposta certa ainda está igual à que a IA mandou.</Notice>}
          <div className="flex items-center justify-between gap-2">
            <div>
              {context?.correction && (
                <Button variant="ghost" disabled={busy} onClick={() => void remove()}>
                  <span className="text-red-600">Excluir correção</span>
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={onClose}>
                {saved ? "Fechar" : "Cancelar"}
              </Button>
              <Button
                disabled={busy || !context || question.trim().length < 3 || answer.trim().length < 2}
                onClick={() => void save()}
              >
                {busy ? "Salvando…" : "Salvar correção"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );

  return typeof document === "undefined" ? null : createPortal(body, document.body);
}
