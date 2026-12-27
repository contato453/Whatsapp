"use client";

import { useCallback, useEffect, useState } from "react";
import {
  COMPLAINT_AREAS,
  COMPLAINT_AREA_LABELS,
  WEEKDAY_LABELS,
  type ComplaintArea,
  type ComplaintExposureDto,
  type ComplaintSettingsDto,
  type ComplaintSettingsOptionsDto,
} from "@azvchat/shared";
import { Button, Card, Field, Input, MultiSelect, Spinner } from "@/components/ui";
import { complaintsApi } from "@/lib/api";
import { SELECT_CLASS } from "./complaint-ui";

/** Números, grupos, pessoas e horário do agente revisor (só administrador). */
export function ComplaintSettings() {
  const [form, setForm] = useState<ComplaintSettingsDto | null>(null);
  const [options, setOptions] = useState<ComplaintSettingsOptionsDto | null>(null);
  const [exposure, setExposure] = useState<ComplaintExposureDto[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const data = await complaintsApi.settings();
    setForm(data.settings);
    setOptions(data.options);
    setExposure(data.exposure);
  }, []);

  useEffect(() => {
    load().catch((err: unknown) =>
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Não foi possível carregar." }),
    );
  }, [load]);

  if (!form || !options) {
    return message ? <p className="text-sm text-red-600">{message.text}</p> : <Spinner className="mx-auto mt-10 h-6 w-6" />;
  }

  const set = (patch: Partial<ComplaintSettingsDto>) => setForm({ ...form, ...patch });

  function toggle(userId: string, field: "areas" | "reviewAreas", area: ComplaintArea): void {
    if (!form) return;
    const current = form.viewers.find((viewer) => viewer.userId === userId) ?? { userId, areas: [], reviewAreas: [] };
    const has = current[field].includes(area);
    const next = {
      ...current,
      [field]: has ? current[field].filter((item) => item !== area) : [...current[field], area],
    };
    // Conferir implica ver, e deixar de ver tira a conferência.
    if (field === "reviewAreas" && !has && !next.areas.includes(area)) next.areas = [...next.areas, area];
    if (field === "areas" && has) next.reviewAreas = next.reviewAreas.filter((item) => item !== area);
    const others = form.viewers.filter((viewer) => viewer.userId !== userId);
    set({ viewers: next.areas.length > 0 ? [...others, next] : others });
  }

  async function save(): Promise<void> {
    if (!form) return;
    setSaving(true);
    setMessage(null);
    try {
      await complaintsApi.saveSettings(form);
      await load();
      setMessage({ ok: true, text: "Configuração salva." });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Não foi possível salvar." });
    } finally {
      setSaving(false);
    }
  }

  const asChoice = (item: { id: string; title: string; instanceName: string | null }) => ({
    value: item.id,
    label: item.title,
    hint: item.instanceName ?? undefined,
  });
  const target = (field: "csConversationId" | "financeiroConversationId", label: string) => (
    <Field label={label}>
      <select
        className={SELECT_CLASS}
        value={form[field] ?? ""}
        onChange={(event) => set({ [field]: event.target.value || null })}
      >
        <option value="">Nenhum (só na tela)</option>
        {options.groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.title}
            {group.instanceName ? ` (${group.instanceName})` : ""}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <div className="space-y-4">
      <Card className="space-y-4 p-5">
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={form.enabled}
            onChange={(event) => set({ enabled: event.target.checked })}
          />
          <span>
            Ler as conversas toda madrugada
            <span className="block text-xs text-slate-500">A primeira leitura é na madrugada depois de ligar.</span>
          </span>
        </label>
        <Field label="Números lidos">
          <MultiSelect
            label="Escolher números"
            groups={[{ label: null, options: options.instances.map((item) => ({ value: item.id, label: item.name })) }]}
            selected={form.instanceIds}
            onChange={(instanceIds) => set({ instanceIds })}
          />
        </Field>
        <Field label="Conversas da equipe, que ficam de fora">
          <MultiSelect
            label="Nenhum"
            groups={[
              { label: "Grupos", options: options.groups.map(asChoice) },
              { label: "Pessoas", options: options.individuals.map(asChoice) },
            ]}
            selected={form.excludedConversationIds}
            onChange={(excludedConversationIds) => set({ excludedConversationIds })}
            searchPlaceholder="Buscar conversa"
          />
          <p className="mt-1 text-xs text-slate-500">
            Pessoa marcada aqui também conta como equipe quando fala nos grupos de cliente.
          </p>
        </Field>
        <Field label="IA que confere cada reclamação">
          <select
            className={SELECT_CLASS}
            value={form.model ?? ""}
            onChange={(event) => set({ model: event.target.value || null })}
          >
            <option value="">Padrão do AZVCHAT (mais barata)</option>
            <option value="gpt-6-sol">GPT-6 Sol (mais capaz, custa 20 vezes mais por conferência)</option>
          </select>
        </Field>
      </Card>

      <Card className="space-y-4 p-5">
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={form.sendEnabled}
            onChange={(event) => set({ sendEnabled: event.target.checked })}
          />
          <span>
            Mandar no WhatsApp
            <span className="block text-xs text-slate-500">
              A mensagem sai pelo número que está entre parênteses no grupo escolhido.
            </span>
          </span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          {target("csConversationId", "Grupo da CS")}
          {target("financeiroConversationId", "Grupo do Financeiro")}
          <Field label="Dia do relatório">
            <select
              className={SELECT_CLASS}
              value={form.reportWeekday}
              onChange={(event) => set({ reportWeekday: Number(event.target.value) })}
            >
              {Object.entries(WEEKDAY_LABELS).map(([day, label]) => (
                <option key={day} value={day}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Horário">
            <Input
              type="time"
              min="06:00"
              max="18:59"
              value={form.sendTime}
              onChange={(event) => set({ sendTime: event.target.value })}
            />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-800">
          <input
            type="checkbox"
            checked={form.heavyAlertEnabled}
            onChange={(event) => set({ heavyAlertEnabled: event.target.checked })}
          />
          Avisar as reclamações pesadas na manhã seguinte
        </label>
        {exposure.map((item) =>
          item.names.length > 0 ? (
            <p key={item.area} className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
              {item.blocked.length > 0
                ? `Envio travado em ${COMPLAINT_AREA_LABELS[item.area]}: ${item.blocked.join(", ")} lê este grupo no AZVCHAT e não pode ver esta área.`
                : `Também leem o grupo de ${COMPLAINT_AREA_LABELS[item.area]} no AZVCHAT, porque têm acesso ao número: ${item.names.join(", ")}.`}
            </p>
          ) : null,
        )}
      </Card>

      <Card className="overflow-x-auto p-5">
        <h2 className="text-sm font-semibold text-slate-900">Quem vê e quem confere</h2>
        <p className="mt-1 text-xs text-slate-500">
          Administrador sempre vê as duas áreas. O trecho da reclamação aparece mesmo que a pessoa não tenha acesso
          àquele número.
        </p>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="py-2 font-medium">Pessoa</th>
              {COMPLAINT_AREAS.flatMap((area) => [
                <th key={`${area}-v`} className="px-2 py-2 font-medium">
                  Vê {COMPLAINT_AREA_LABELS[area]}
                </th>,
                <th key={`${area}-c`} className="px-2 py-2 font-medium">
                  Confere {COMPLAINT_AREA_LABELS[area]}
                </th>,
              ])}
            </tr>
          </thead>
          <tbody>
            {options.users
              .filter((user) => !user.isAdmin)
              .map((user) => {
                const viewer = form.viewers.find((item) => item.userId === user.id);
                return (
                  <tr key={user.id} className="border-t border-slate-100 text-slate-700">
                    <td className="py-2">{user.name}</td>
                    {COMPLAINT_AREAS.flatMap((area) =>
                      (["areas", "reviewAreas"] as const).map((field) => (
                        <td key={`${area}-${field}`} className="px-2 py-2">
                          <input
                            type="checkbox"
                            aria-label={`${user.name}: ${field === "areas" ? "vê" : "confere"} ${COMPLAINT_AREA_LABELS[area]}`}
                            checked={viewer?.[field].includes(area) ?? false}
                            onChange={() => toggle(user.id, field, area)}
                          />
                        </td>
                      )),
                    )}
                  </tr>
                );
              })}
          </tbody>
        </table>
      </Card>

      {message ? <p className={message.ok ? "text-sm text-green-700" : "text-sm text-red-600"}>{message.text}</p> : null}
      <Button disabled={saving} onClick={() => void save()}>
        {saving ? "Salvando..." : "Salvar"}
      </Button>
    </div>
  );
}
