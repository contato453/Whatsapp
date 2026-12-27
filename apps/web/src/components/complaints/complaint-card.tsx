"use client";

import { useState } from "react";
import Link from "next/link";
import {
  COMPLAINT_AREA_LABELS,
  COMPLAINT_IMPACT_LABELS,
  COMPLAINT_REVIEW_STATUS_LABELS,
  COMPLAINT_SEVERITY_LABELS,
  COMPLAINT_SITUATION_LABELS,
  type ComplaintDto,
} from "@azvchat/shared";
import { Badge, Button, Card } from "@/components/ui";
import { complaintsApi } from "@/lib/api";
import { cn } from "@/lib/utils";
import { dateTime } from "./complaint-ui";

/**
 * Uma reclamação, com a conferência da equipe. Só mostra os botões a quem pode
 * conferir a área; mudar de área exige conferir as duas (a API recusa de novo).
 */
export function ComplaintCard({
  item,
  canReview,
  canMove,
  onChanged,
}: {
  item: ComplaintDto;
  canReview: boolean;
  canMove: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(input: Parameters<typeof complaintsApi.review>[1]): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await complaintsApi.review(item.id, input);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível salvar.");
    } finally {
      setBusy(false);
    }
  }

  const discarded = item.reviewStatus === "discarded";
  const heavy = item.severity === "pesada";
  const other = item.area === "cs" ? "financeiro" : "cs";

  return (
    <Card className={cn("p-4", discarded && "opacity-60")}>
      <div className="flex flex-wrap items-center gap-1.5">
        <h3 className="mr-1 text-sm font-semibold text-slate-900">{item.companyName}</h3>
        <Badge className={heavy ? "bg-red-100 text-red-800" : "bg-amber-100 text-amber-900"}>
          {COMPLAINT_SEVERITY_LABELS[item.severity]}
        </Badge>
        <Badge className={item.situation === "resolvida" ? "bg-green-100 text-green-800" : undefined}>
          {COMPLAINT_SITUATION_LABELS[item.situation]}
        </Badge>
        <Badge>{COMPLAINT_REVIEW_STATUS_LABELS[item.reviewStatus]}</Badge>
        {item.areaUncertain ? (
          <Badge title="A IA ficou em dúvida se é da CS ou do Financeiro">Conferir a área</Badge>
        ) : null}
        <span className="ml-auto text-xs text-slate-500">{dateTime(item.occurredAt)}</span>
      </div>

      <p className="mt-2 text-sm text-slate-800">{item.reason}</p>
      <blockquote className="mt-2 border-l-2 border-slate-200 pl-3 text-sm italic text-slate-600">
        “{item.excerpt}”{item.fromAudio ? " (áudio transcrito)" : ""}
      </blockquote>
      <p className="mt-2 text-xs text-slate-500">
        {[
          COMPLAINT_IMPACT_LABELS[item.impact],
          item.complainantName ? `Quem reclamou: ${item.complainantName}` : null,
          item.handledByName ? `Atendido por: ${item.handledByName}` : "Ninguém respondeu até a leitura",
          item.repeatCount > 0 ? `Insistiu ${item.repeatCount} ${item.repeatCount === 1 ? "vez" : "vezes"}` : null,
          item.instanceName,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {item.outcome ? <p className="mt-1 text-xs text-slate-600">Como foi tratada: {item.outcome}</p> : null}
      {item.reviewedByName ? (
        <p className="mt-1 text-xs text-slate-500">
          {COMPLAINT_REVIEW_STATUS_LABELS[item.reviewStatus]} por {item.reviewedByName}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canReview ? (
          <>
            {item.reviewStatus !== "confirmed" ? (
              <Button size="sm" disabled={busy} onClick={() => void change({ reviewStatus: "confirmed" })}>
                Confirmar
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void change({ reviewStatus: discarded ? "pending" : "discarded" })}
            >
              {discarded ? "Desfazer descarte" : "Não é reclamação"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void change({ situation: item.situation === "aberta" ? "resolvida" : "aberta" })}
            >
              {item.situation === "aberta" ? "Marcar resolvida" : "Reabrir"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void change({ severity: heavy ? "leve" : "pesada" })}
            >
              Mudar para {COMPLAINT_SEVERITY_LABELS[heavy ? "leve" : "pesada"].toLowerCase()}
            </Button>
            {canMove ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void change({ area: other })}>
                Mover para {COMPLAINT_AREA_LABELS[other]}
              </Button>
            ) : null}
          </>
        ) : null}
        {item.conversationId ? (
          <Link
            href={`/inbox/${item.conversationId}`}
            className="ml-auto text-xs font-medium text-brand-700 hover:underline"
          >
            Abrir conversa
          </Link>
        ) : null}
      </div>
      {error ? <p className="mt-2 text-xs text-red-600">{error}</p> : null}
    </Card>
  );
}
