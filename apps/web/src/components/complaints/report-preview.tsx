"use client";

import { useState } from "react";
import { COMPLAINT_AREAS, COMPLAINT_AREA_LABELS, type ComplaintArea } from "@azvchat/shared";
import { Button, Card, Field, Input } from "@/components/ui";
import { FormattedText } from "@/components/inbox/formatted-text";
import { complaintsApi } from "@/lib/api";
import { SELECT_CLASS } from "./complaint-ui";

/** O texto que iria para o grupo, sem mandar nada. */
export function ReportPreview() {
  const [area, setArea] = useState<ComplaintArea>("cs");
  const [date, setDate] = useState("");
  const [test, setTest] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function show(): Promise<void> {
    setLoading(true);
    setError(null);
    setText(null);
    try {
      setText(await complaintsApi.previewReport({ area, date, test }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível montar a prévia.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card className="space-y-3 p-5">
      <h2 className="text-sm font-semibold text-slate-900">Prévia do relatório</h2>
      <p className="text-xs text-slate-500">Mostra como sairia a mensagem de um dia já lido. Nada é enviado.</p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Área">
          <select
            className={SELECT_CLASS}
            value={area}
            onChange={(event) => setArea(event.target.value as ComplaintArea)}
          >
            {COMPLAINT_AREAS.map((item) => (
              <option key={item} value={item}>
                {COMPLAINT_AREA_LABELS[item]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Dia">
          <Input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </Field>
        <label className="flex items-center gap-2 pb-2 text-sm text-slate-800">
          <input type="checkbox" checked={test} onChange={(event) => setTest(event.target.checked)} />
          Usar o último teste
        </label>
        <Button disabled={!date || loading} onClick={() => void show()}>
          {loading ? "Montando..." : "Ver prévia"}
        </Button>
      </div>
      {error ? <p className="text-sm text-red-600">{error}</p> : null}
      {text ? (
        <div className="max-w-xl rounded-lg bg-chat-sent p-3 text-sm text-chat-sent-text">
          <FormattedText text={text} />
        </div>
      ) : null}
    </Card>
  );
}
