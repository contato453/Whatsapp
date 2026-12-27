"use client";

import { useCallback, useEffect, useState } from "react";
import {
  COMPLAINT_FAILURE_LABELS,
  COMPLAINT_LIMITS,
  COMPLAINT_RUN_KIND_LABELS,
  COMPLAINT_RUN_STATUS_LABELS,
  type ComplaintRunDto,
} from "@azvchat/shared";
import { Button, Card, Field, Input } from "@/components/ui";
import { complaintsApi } from "@/lib/api";
import { dateTime, dayKey } from "./complaint-ui";

/** Leituras feitas e o teste sobre um período passado (só administrador). */
export function ComplaintRuns({ onSeeTest }: { onSeeTest: (from: string, to: string) => void }) {
  const [runs, setRuns] = useState<ComplaintRunDto[]>([]);
  const [from, setFrom] = useState(dayKey(7));
  const [to, setTo] = useState(dayKey(1));
  const [error, setError] = useState<string | null>(null);
  const reading = runs.some((run) => run.status === "running");

  const load = useCallback(async () => {
    try {
      setRuns(await complaintsApi.runs());
    } catch {
      // A próxima volta tenta de novo; a lista antiga continua na tela.
    }
  }, []);

  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (!reading) return;
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [reading, load]);

  async function start(): Promise<void> {
    setError(null);
    try {
      await complaintsApi.startTest({ from, to });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível começar o teste.");
    }
  }

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <h2 className="text-sm font-semibold text-slate-900">Testar com um período passado</h2>
        <p className="mt-1 text-xs text-slate-500">
          Lê as conversas do período e mostra o resultado só aqui. Nada vai para o WhatsApp. Usa o crédito da
          OpenAI e para sozinho em US$ {COMPLAINT_LIMITS.testCostCapUsd.toFixed(2).replace(".", ",")}. Um teste
          novo apaga o anterior.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <Field label="De">
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </Field>
          <Field label="Até">
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </Field>
          <Button disabled={reading || !from || !to} onClick={() => void start()}>
            {reading ? "Lendo..." : "Começar teste"}
          </Button>
          <Button variant="outline" onClick={() => onSeeTest(from, to)}>
            Ver resultado do teste
          </Button>
        </div>
        {error ? <p className="mt-2 text-xs text-red-600">{error}</p> : null}
      </Card>

      <Card className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-slate-500">
            <tr>
              {["Início", "Tipo", "Situação", "Conversas", "Reclamações", "Custo"].map((title) => (
                <th key={title} className="px-4 py-2 font-medium">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id} className="border-t border-slate-100 align-top text-slate-700">
                <td className="whitespace-nowrap px-4 py-2">{dateTime(run.startedAt)}</td>
                <td className="px-4 py-2">{COMPLAINT_RUN_KIND_LABELS[run.kind]}</td>
                <td className="px-4 py-2">
                  {COMPLAINT_RUN_STATUS_LABELS[run.status]}
                  {run.failureReason ? (
                    <span className="block text-xs text-slate-500">{COMPLAINT_FAILURE_LABELS[run.failureReason]}</span>
                  ) : null}
                </td>
                <td className="px-4 py-2">
                  {run.processedCount} de {run.conversationCount}
                </td>
                <td className="px-4 py-2">{run.complaintCount}</td>
                <td className="whitespace-nowrap px-4 py-2">
                  US$ {(run.costMicros / 1_000_000).toFixed(3).replace(".", ",")}
                </td>
              </tr>
            ))}
            {runs.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-xs text-slate-500">
                  Nenhuma leitura ainda.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
