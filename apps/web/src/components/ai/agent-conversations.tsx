"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus, Save, Search, Users, X } from "lucide-react";
import type { AiAgentConversationCandidateDto, AiAgentConversationDto } from "@azvchat/shared";
import { ApiError, aiApi } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";
import { Button, Input, Spinner } from "@/components/ui";
import { Notice, Section, stoppedSessionsMessage } from "@/components/ai/ai-ui";

/**
 * Conversas escolhidas do agente: os grupos do piloto. Ligada a restrição, o
 * agente só atende as conversas desta lista (além de departamento e tipo de
 * conversa). A lista tem o próprio "Salvar" porque não é versão do agente:
 * vale na hora, como os departamentos, e não se mistura com o formulário.
 *
 * A busca mostra só o que quem configura enxerga, e as conversas da lista
 * fora do alcance dele aparecem como contagem e nunca são tocadas ao gravar.
 */
type Selected = Pick<AiAgentConversationDto, "conversationId" | "title" | "type" | "instanceName" | "departmentName" | "anyHour"> &
  Partial<Pick<AiAgentConversationDto, "addedAt" | "addedBy">>;

function sameList(a: Selected[], b: Selected[]): boolean {
  // A marca "a qualquer hora" também conta como mudança a salvar.
  const ids = (list: Selected[]) =>
    list
      .map((item) => `${item.conversationId}:${item.anyHour ? 1 : 0}`)
      .sort()
      .join(",");
  return ids(a) === ids(b);
}

export function AgentConversations({ agentId, onSaved }: { agentId: string; onSaved?: () => void }) {
  const [loading, setLoading] = useState(true);
  const [onlySelected, setOnlySelected] = useState(false);
  const [savedOnlySelected, setSavedOnlySelected] = useState(false);
  const [selected, setSelected] = useState<Selected[]>([]);
  const [saved, setSaved] = useState<Selected[]>([]);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [search, setSearch] = useState("");
  const [type, setType] = useState<"group" | "individual" | "any">("group");
  const [candidates, setCandidates] = useState<AiAgentConversationCandidateDto[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await aiApi.agentConversations(agentId);
      setOnlySelected(data.onlySelectedConversations);
      setSavedOnlySelected(data.onlySelectedConversations);
      setSelected(data.conversations);
      setSaved(data.conversations);
      setHiddenCount(data.hiddenCount);
    } catch (err) {
      setFeedback({ ok: false, message: err instanceof ApiError ? err.message : "Não foi possível carregar as conversas do agente" });
    } finally {
      setLoading(false);
    }
  }, [agentId]);
  useEffect(() => void load(), [load]);

  // Busca com uma pequena espera, para não consultar a cada tecla.
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      aiApi
        .agentConversationCandidates(agentId, search, type)
        .then((data) => alive && setCandidates(data))
        .catch(() => alive && setCandidates([]));
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [agentId, search, type]);

  const selectedIds = useMemo(() => new Set(selected.map((item) => item.conversationId)), [selected]);
  const visibleCandidates = (candidates ?? []).filter((candidate) => !selectedIds.has(candidate.conversationId));
  const dirty = onlySelected !== savedOnlySelected || !sameList(selected, saved);

  function add(candidate: AiAgentConversationCandidateDto) {
    setSelected((list) => [
      {
        conversationId: candidate.conversationId,
        title: candidate.title,
        type: candidate.type,
        instanceName: candidate.instanceName,
        departmentName: candidate.departmentName,
        anyHour: false,
      },
      ...list,
    ]);
  }

  function toggleAnyHour(conversationId: string, anyHour: boolean) {
    setSelected((list) => list.map((item) => (item.conversationId === conversationId ? { ...item, anyHour } : item)));
  }

  function remove(conversationId: string) {
    setSelected((list) => list.filter((item) => item.conversationId !== conversationId));
  }

  async function save() {
    const removing = saved.some((item) => !selectedIds.has(item.conversationId));
    const narrowing = onlySelected && (removing || !savedOnlySelected);
    if (
      narrowing &&
      !window.confirm(
        "Se o agente estiver atendendo alguma conversa que ficou de fora, a IA para de responder nela e a conversa vai para a fila humana, sem nenhuma mensagem ao cliente. Salvar?",
      )
    ) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const result = await aiApi.saveAgentConversations(agentId, {
        onlySelectedConversations: onlySelected,
        conversationIds: selected.map((item) => item.conversationId),
        anyHourConversationIds: selected.filter((item) => item.anyHour).map((item) => item.conversationId),
      });
      setOnlySelected(result.onlySelectedConversations);
      setSavedOnlySelected(result.onlySelectedConversations);
      setSelected(result.conversations);
      setSaved(result.conversations);
      setHiddenCount(result.hiddenCount);
      const stopped = stoppedSessionsMessage(result.stoppedSessions);
      setFeedback({ ok: true, message: `Conversas do agente salvas.${stopped ? ` ${stopped}` : ""}` });
      onSaved?.();
    } catch (err) {
      setFeedback({ ok: false, message: err instanceof ApiError ? err.message : "Não foi possível salvar as conversas" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      title="Conversas do piloto"
      description="Para pôr o agente em poucos grupos escolhidos, sem ligá-lo no departamento inteiro. Ligada a opção abaixo, ele só atende as conversas desta lista. A lista vale na hora, sem gerar versão."
      aside={
        <Button size="sm" disabled={busy || !dirty} onClick={() => void save()}>
          <Save className="h-4 w-4" /> {busy ? "Salvando…" : "Salvar conversas"}
        </Button>
      }
    >
      {loading ? (
        <div className="flex justify-center py-6">
          <Spinner className="h-6 w-6" />
        </div>
      ) : (
        <>
          {feedback && <Notice tone={feedback.ok ? "ok" : "error"}>{feedback.message}</Notice>}
          <label className="flex cursor-pointer items-start gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={onlySelected}
              onChange={(event) => setOnlySelected(event.target.checked)}
            />
            <span>
              Atender só as conversas escolhidas
              <span className="block text-xs text-slate-400">
                Desligada, a lista é ignorada e o agente atende conforme departamento, tipo de conversa e automação.
                Ligada com a lista vazia, ele não atende nenhuma conversa.
              </span>
            </span>
          </label>

          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Escolhidas ({selected.length + hiddenCount})
            </p>
            {selected.length === 0 && hiddenCount === 0 ? (
              <p className="text-xs text-slate-400">Nenhuma conversa escolhida ainda. Use a busca abaixo para adicionar.</p>
            ) : (
              <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
                {selected.map((item) => (
                  <li key={item.conversationId} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm text-slate-800">{item.title}</p>
                      <p className="truncate text-[11px] text-slate-400">
                        {[
                          item.type === "group" ? "Grupo" : "Individual",
                          item.instanceName,
                          item.departmentName ?? "Sem departamento",
                          item.addedAt ? `adicionada em ${formatDateTime(item.addedAt)}` : "ainda não salva",
                          item.addedBy?.name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <label
                        className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600"
                        title="O agente atende esta conversa a qualquer hora, mesmo com o horário dele limitado ao expediente"
                      >
                        <input
                          type="checkbox"
                          checked={item.anyHour}
                          onChange={(event) => toggleAnyHour(item.conversationId, event.target.checked)}
                        />
                        A qualquer hora
                      </label>
                      <Button variant="outline" size="sm" onClick={() => remove(item.conversationId)} title="Tirar da lista">
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  </li>
                ))}
                {hiddenCount > 0 && (
                  <li className="px-3 py-2 text-xs text-slate-400">
                    Mais {hiddenCount} conversa(s) que você não enxerga. Elas ficam na lista como estão.
                  </li>
                )}
              </ul>
            )}
          </div>

          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Adicionar conversa</p>
            <div className="mb-2 flex flex-wrap gap-2">
              <div className="relative min-w-[14rem] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                <Input
                  className="pl-8"
                  placeholder="Buscar pelo nome da conversa"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <select
                className="rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-700"
                value={type}
                onChange={(event) => setType(event.target.value as typeof type)}
                aria-label="Tipo de conversa"
              >
                <option value="group">Grupos</option>
                <option value="individual">Individuais</option>
                <option value="any">Todas</option>
              </select>
            </div>
            {candidates === null ? (
              <div className="flex justify-center py-3">
                <Spinner className="h-5 w-5" />
              </div>
            ) : visibleCandidates.length === 0 ? (
              <p className="text-xs text-slate-400">Nenhuma conversa encontrada.</p>
            ) : (
              <ul className="thin-scroll max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200">
                {visibleCandidates.map((candidate) => (
                  <li key={candidate.conversationId} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <p className="flex items-center gap-1.5 truncate text-sm text-slate-800">
                        {candidate.type === "group" && <Users className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                        {candidate.title}
                      </p>
                      <p className="truncate text-[11px] text-slate-400">
                        {[candidate.instanceName, candidate.departmentName ?? "Sem departamento"].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => add(candidate)}>
                      <Plus className="h-4 w-4" /> Adicionar
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <p className="text-xs text-slate-400">
            &quot;A qualquer hora&quot; deixa o agente responder aquela conversa fora do expediente, mesmo com o horário
            dele limitado ao expediente (por exemplo, um grupo de teste). Vale com a opção acima ligada ou não.
          </p>
          {onlySelected && (
            <Notice tone="info">
              A conversa escolhida também precisa estar num departamento marcado no agente (ou sem departamento) e
              ter uma automação de IA que entre nela.
            </Notice>
          )}
        </>
      )}
    </Section>
  );
}
