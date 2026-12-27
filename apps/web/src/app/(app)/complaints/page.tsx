"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MessageSquareWarning } from "lucide-react";
import {
  COMPLAINT_AREA_LABELS,
  COMPLAINT_REVIEW_STATUSES,
  COMPLAINT_REVIEW_STATUS_LABELS,
  COMPLAINT_SEVERITIES,
  COMPLAINT_SEVERITY_LABELS,
  COMPLAINT_SITUATIONS,
  COMPLAINT_SITUATION_LABELS,
  compareComplaints,
  type ComplaintAccessDto,
  type ComplaintArea,
  type ComplaintDto,
  type ComplaintSummaryDto,
} from "@azvchat/shared";
import { Card, EmptyState, Field, Input, MultiSelect, Spinner } from "@/components/ui";
import { ComplaintCard } from "@/components/complaints/complaint-card";
import { ComplaintRuns } from "@/components/complaints/complaint-runs";
import { ComplaintSettings } from "@/components/complaints/complaint-settings";
import { dayKey } from "@/components/complaints/complaint-ui";
import { complaintsApi } from "@/lib/api";
import { useComplaintAccess } from "@/lib/use-complaint-access";
import { cn } from "@/lib/utils";

/**
 * RECLAMAÇÕES achadas pelo agente revisor, para a equipe conferir.
 *
 * CS e Financeiro nunca se misturam: uma área por vez, e só as que a pessoa
 * vê. O link do relatório no WhatsApp abre aqui com área e período prontos.
 */
type View = ComplaintArea | "runs" | "settings";

const isDay = (value: string | null): value is string => /^\d{4}-\d{2}-\d{2}$/.test(value ?? "");

export default function ComplaintsPage() {
  const { access, loading } = useComplaintAccess();
  if (loading) return <Spinner className="mx-auto mt-10 h-6 w-6" />;
  if (!access) {
    return (
      <div className="p-6">
        <EmptyState title="Área restrita" description="Seu perfil não tem acesso a esta tela." />
      </div>
    );
  }
  return <Complaints access={access} />;
}

function Complaints({ access }: { access: ComplaintAccessDto }) {
  // Lido uma vez, na montagem: o endereço só semeia o recorte.
  const [initial] = useState(() => new URLSearchParams(window.location.search));
  const wanted = access.areas.find((area) => area === initial.get("area"));
  const [view, setView] = useState<View>(wanted ?? access.areas[0] ?? "cs");
  const [from, setFrom] = useState(isDay(initial.get("from")) ? (initial.get("from") as string) : dayKey(30));
  const [to, setTo] = useState(isDay(initial.get("to")) ? (initial.get("to") as string) : dayKey());
  const [test, setTest] = useState(false);

  const tabs: Array<{ id: View; label: string }> = [
    ...access.areas.map((area) => ({ id: area as View, label: COMPLAINT_AREA_LABELS[area] })),
    ...(access.canConfigure
      ? [
          { id: "runs" as const, label: "Leituras e teste" },
          { id: "settings" as const, label: "Configurações" },
        ]
      : []),
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl p-6">
        <h1 className="flex items-center gap-2 text-xl font-semibold text-slate-900">
          <MessageSquareWarning className="h-5 w-5 text-brand-600" /> Reclamações
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          A inteligência artificial lê as conversas de madrugada e separa as reclamações. Confira cada uma antes de
          tratar como certa.
        </p>

        <nav className="mt-5 flex flex-wrap gap-1 border-b border-slate-200">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setView(tab.id)}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                view === tab.id
                  ? "border-brand-550 text-brand-700"
                  : "border-transparent text-slate-500 hover:text-slate-700",
              )}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        <div className="mt-5 pb-10">
          {view === "runs" ? (
            <ComplaintRuns
              onSeeTest={(start, end) => {
                setFrom(start);
                setTo(end);
                setTest(true);
                setView(access.areas[0] ?? "cs");
              }}
            />
          ) : view === "settings" ? (
            <ComplaintSettings />
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <Field label="De">
                  <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
                </Field>
                <Field label="Até">
                  <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
                </Field>
                {access.canConfigure ? (
                  <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
                    <input type="checkbox" checked={test} onChange={(event) => setTest(event.target.checked)} />
                    Ver só o teste
                  </label>
                ) : null}
              </div>
              <AreaView key={view} area={view} from={from} to={to} test={test} access={access} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function AreaView({
  area,
  from,
  to,
  test,
  access,
}: {
  area: ComplaintArea;
  from: string;
  to: string;
  test: boolean;
  access: ComplaintAccessDto;
}) {
  const [data, setData] = useState<{ complaints: ComplaintDto[]; summary: ComplaintSummaryDto } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [severity, setSeverity] = useState<string[]>([]);
  const [situation, setSituation] = useState<string[]>([]);
  const [review, setReview] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (!from || !to) return;
    try {
      setData(await complaintsApi.list({ area, from, to, test }));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível carregar.");
    }
  }, [area, from, to, test]);
  useEffect(() => void load(), [load]);

  const visible = useMemo(() => {
    const fits = (marked: string[], value: string) => marked.length === 0 || marked.includes(value);
    return (data?.complaints ?? [])
      .filter(
        (item) =>
          fits(severity, item.severity) && fits(situation, item.situation) && fits(review, item.reviewStatus),
      )
      .sort(
        (a, b) =>
          Number(a.reviewStatus === "discarded") - Number(b.reviewStatus === "discarded") || compareComplaints(a, b),
      );
  }, [data, severity, situation, review]);

  if (error) return <p className="mt-6 text-sm text-red-600">{error}</p>;
  if (!data) return <Spinner className="mx-auto mt-10 h-6 w-6" />;
  const { summary } = data;

  return (
    <div className="mt-4 space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Total", summary.total],
          ["Pesadas", summary.heavy],
          ["Em aberto", summary.open],
          ["Confirmadas", summary.confirmed],
        ].map(([label, value]) => (
          <Card key={label} className="p-4">
            <p className="text-xs text-slate-500">{label}</p>
            <p className="mt-1 text-2xl font-semibold text-slate-900">{value}</p>
          </Card>
        ))}
      </div>
      {summary.companies.length > 0 ? (
        <Card className="p-4">
          <h2 className="text-sm font-semibold text-slate-900">Empresas com mais reclamações</h2>
          <ol className="mt-2 list-inside list-decimal space-y-1 text-sm text-slate-700">
            {summary.companies.map((company) => (
              <li key={company.name}>
                {company.name}: {company.total}
                {company.heavy > 0 ? ` (${company.heavy} ${company.heavy === 1 ? "pesada" : "pesadas"})` : ""}
              </li>
            ))}
          </ol>
        </Card>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <MultiSelect
          label="Gravidade"
          groups={[
            {
              label: null,
              options: COMPLAINT_SEVERITIES.map((value) => ({ value, label: COMPLAINT_SEVERITY_LABELS[value] })),
            },
          ]}
          selected={severity}
          onChange={setSeverity}
        />
        <MultiSelect
          label="Situação"
          groups={[
            {
              label: null,
              options: COMPLAINT_SITUATIONS.map((value) => ({ value, label: COMPLAINT_SITUATION_LABELS[value] })),
            },
          ]}
          selected={situation}
          onChange={setSituation}
        />
        <MultiSelect
          label="Conferência"
          groups={[
            {
              label: null,
              options: COMPLAINT_REVIEW_STATUSES.map((value) => ({
                value,
                label: COMPLAINT_REVIEW_STATUS_LABELS[value],
              })),
            },
          ]}
          selected={review}
          onChange={setReview}
        />
      </div>

      {visible.length === 0 ? (
        <EmptyState title="Nenhuma reclamação neste recorte" />
      ) : (
        <div className="space-y-3">
          {visible.map((item) => (
            <ComplaintCard
              key={item.id}
              item={item}
              canReview={access.reviewAreas.includes(area)}
              canMove={access.reviewAreas.length > 1}
              onChanged={() => void load()}
            />
          ))}
        </div>
      )}
    </div>
  );
}
