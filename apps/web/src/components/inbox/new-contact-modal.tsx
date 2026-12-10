"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Loader2, Send } from "lucide-react";
import { maskBrazilNationalPhone } from "@azvchat/shared";
import { ApiError, messagesApi, newContactApi, type NewContactOptions } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { saveDraft } from "@/lib/drafts";
import { stashInboxNotice } from "@/lib/inbox-notice";
import { formatPhone } from "@/lib/utils";
import { Button, Field, Input, Modal, Textarea } from "@/components/ui";

/**
 * Começar uma conversa com um número que ainda não escreveu.
 *
 * O menu chama este modal de qualquer tela. A primeira mensagem, se a
 * conversa for nova, sai pela rota do composer — assinatura e tempo real
 * ficam lá. Se a conversa já existe, ela é aberta e o texto vira rascunho,
 * para não entrar no meio de um atendimento sem a pessoa confirmar.
 */

type CheckState = "idle" | "checking" | "yes" | "no" | "unchecked" | "error";

function usableInstance(instance: NewContactOptions["instances"][number]): boolean {
  return instance.status === "connected" && !instance.isBackup;
}

function pickInstance(instances: NewContactOptions["instances"]): string {
  const usable = instances.filter(usableInstance);
  return (usable[0] ?? instances[0])?.id ?? "";
}

function instanceLabel(instance: NewContactOptions["instances"][number]): string {
  const phone = instance.phoneNumber ? formatPhone(instance.phoneNumber) : "";
  const name = phone ? `${instance.name} (${phone})` : instance.name;
  if (instance.isBackup) return `${name} — backup`;
  if (instance.status !== "connected") return `${name} — desconectado`;
  return name;
}

export function NewContactModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const { user } = useAuth();
  const [options, setOptions] = useState<NewContactOptions | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [saveName, setSaveName] = useState(true);
  const [instanceId, setInstanceId] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [message, setMessage] = useState("");
  const [checkState, setCheckState] = useState<CheckState>("idle");
  const [checkError, setCheckError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const requestSeq = useRef(0);
  const checkSeq = useRef(0);
  const instanceChosen = useRef(false);
  const departmentTouched = useRef(false);

  useEffect(() => {
    if (!open) return;
    setPhone("");
    setName("");
    setSaveName(true);
    setInstanceId("");
    setDepartmentId("");
    setAssigneeId("");
    setMessage("");
    setCheckState("idle");
    setCheckError(null);
    setError(null);
    setOptions(null);
    instanceChosen.current = false;
    departmentTouched.current = false;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const seq = ++requestSeq.current;
    setLoadingOptions(true);
    newContactApi
      .options({
        instanceId: instanceId || undefined,
        departmentId: departmentId || undefined,
      })
      .then((data) => {
        if (requestSeq.current !== seq) return;
        setOptions(data);
        if (!instanceChosen.current) {
          const id = pickInstance(data.instances);
          instanceChosen.current = true;
          setInstanceId(id);
          const chosen = data.instances.find((item) => item.id === id);
          const defaultDepartment =
            chosen?.departmentId && data.departments.some((item) => item.id === chosen.departmentId)
              ? chosen.departmentId
              : "";
          setDepartmentId(defaultDepartment);
        }
      })
      .catch((err: unknown) => {
        if (requestSeq.current !== seq) return;
        setError(err instanceof ApiError ? err.message : "Não foi possível carregar os números.");
      })
      .finally(() => {
        if (requestSeq.current === seq) setLoadingOptions(false);
      });
  }, [open, instanceId, departmentId]);

  const instanceUsable = Boolean(
    options?.instances.some((item) => item.id === instanceId && usableInstance(item)),
  );

  useEffect(() => {
    const digits = phone.replace(/\D/g, "");
    if (!open || !instanceId || (digits.length !== 10 && digits.length !== 11)) {
      setCheckState("idle");
      setCheckError(null);
      return;
    }
    // `options` inteiro não entra na dependência: cada recarga da lista
    // (trocar departamento, por exemplo) recriava o objeto e pedia de novo
    // ao WhatsApp, gastando o teto de conferências à toa.
    if (!instanceUsable) {
      setCheckState("idle");
      return;
    }
    setCheckState("checking");
    const timer = setTimeout(() => {
      const seq = ++checkSeq.current;
      newContactApi
        .check(digits, instanceId)
        .then((data) => {
          if (checkSeq.current !== seq) return;
          if (data.unchecked || data.hasWhatsApp == null) {
            setCheckState("unchecked");
          } else {
            setCheckState(data.hasWhatsApp ? "yes" : "no");
          }
          setCheckError(null);
        })
        .catch((err: unknown) => {
          if (checkSeq.current !== seq) return;
          setCheckState("error");
          setCheckError(
            err instanceof ApiError ? err.message : "Não foi possível conferir se este número tem WhatsApp.",
          );
        });
    }, 400);
    return () => clearTimeout(timer);
  }, [open, phone, instanceId, instanceUsable]);

  const instances = options?.instances ?? [];
  const usable = instances.filter(usableInstance);
  const lockInstance = usable.length <= 1;
  const others = (options?.assignees ?? []).filter((person) => person.id !== options?.me.id);

  function onInstanceChange(id: string) {
    setInstanceId(id);
    setAssigneeId("");
    if (departmentTouched.current || !options) return;
    const chosen = options.instances.find((item) => item.id === id);
    const next =
      chosen?.departmentId && options.departments.some((item) => item.id === chosen.departmentId)
        ? chosen.departmentId
        : "";
    setDepartmentId(next);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const digits = phone.replace(/\D/g, "");
    if (digits.length !== 10 && digits.length !== 11) {
      setError("Informe o DDD e o número, com 8 ou 9 dígitos.");
      return;
    }
    if (!instanceId) {
      setError("Escolha por qual número a mensagem sai.");
      return;
    }
    const text = message.trim();
    if (!text) {
      setError("Escreva a primeira mensagem.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await newContactApi.start({
        phone: digits,
        instanceId,
        name: name.trim() || undefined,
        saveName: Boolean(name.trim() && saveName),
        departmentId: departmentId || null,
        assigneeId: assigneeId || undefined,
      });
      if (result.created) {
        try {
          await messagesApi.send(result.conversationId, { content: text });
        } catch (err: unknown) {
          if (user) saveDraft(user.id, result.conversationId, { text, mode: "message" });
          const reason = err instanceof ApiError ? err.message : "falha ao enviar";
          stashInboxNotice(`A conversa foi criada, mas a mensagem não saiu (${reason}). O texto ficou no campo.`);
          router.push(`/inbox/${result.conversationId}`);
          onClose();
          return;
        }
      } else if (user) {
        saveDraft(user.id, result.conversationId, { text, mode: "message" });
        stashInboxNotice(
          result.archived
            ? "Já existia uma conversa com este número e ela está arquivada. Ela foi aberta, e a mensagem ficou no campo."
            : "Já existia uma conversa com este número. Ela foi aberta, e a mensagem ficou no campo para você enviar.",
        );
      }
      router.push(`/inbox/${result.conversationId}`);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof ApiError ? err.message : "Não foi possível iniciar a conversa.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} onClose={submitting ? () => undefined : onClose} title="Nova conversa">
      <form onSubmit={onSubmit} className="space-y-4">
        {error && (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
            {error}
          </p>
        )}

        <Field label="Número do WhatsApp">
          <div className="flex">
            <span className="inline-flex items-center rounded-l-lg border border-r-0 border-slate-300 bg-slate-50 px-3 text-sm text-slate-600">
              +55
            </span>
            <Input
              value={phone}
              onChange={(event) => setPhone(maskBrazilNationalPhone(event.target.value))}
              inputMode="numeric"
              autoComplete="tel"
              placeholder="(21) 99999-0000"
              className="rounded-l-none"
              aria-describedby="novo-contato-check"
            />
          </div>
          <span id="novo-contato-check" className="mt-1 block min-h-5 text-xs">
            {checkState === "checking" && (
              <span className="inline-flex items-center gap-1 text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Conferindo se este número tem WhatsApp...
              </span>
            )}
            {checkState === "yes" && (
              <span className="inline-flex items-center gap-1 text-green-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Este número tem WhatsApp.
              </span>
            )}
            {checkState === "no" && (
              <span className="text-red-700">Este número não tem WhatsApp.</span>
            )}
            {checkState === "unchecked" && (
              <span className="text-amber-800">
                Não foi possível conferir se este número tem WhatsApp neste conector. A mensagem será enviada
                mesmo assim.
              </span>
            )}
            {checkState === "error" && checkError && <span className="text-amber-800">{checkError}</span>}
          </span>
        </Field>

        <Field label="Nome (opcional)">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            placeholder="Como a equipe vai ver este contato"
          />
        </Field>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={saveName && name.trim().length > 0}
            disabled={name.trim().length === 0}
            onChange={(event) => setSaveName(event.target.checked)}
            className="h-4 w-4 rounded border-slate-300 accent-brand-600"
          />
          Salvar este nome no contato
        </label>

        <Field label="Enviar pelo número">
          {loadingOptions && !options ? (
            <span className="inline-flex items-center gap-2 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Carregando números...
            </span>
          ) : instances.length === 0 ? (
            <p className="text-sm text-slate-600">
              Nenhum número de WhatsApp está liberado para você. Peça a um administrador para vincular um.
            </p>
          ) : (
            <select
              value={instanceId}
              disabled={lockInstance || submitting}
              onChange={(event) => onInstanceChange(event.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-50 disabled:text-slate-600"
            >
              {instances.map((instance) => (
                <option key={instance.id} value={instance.id} disabled={!usableInstance(instance)}>
                  {instanceLabel(instance)}
                </option>
              ))}
            </select>
          )}
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Departamento">
            <select
              value={departmentId}
              disabled={submitting || (options?.departments.length ?? 0) === 0}
              onChange={(event) => {
                departmentTouched.current = true;
                setDepartmentId(event.target.value);
                setAssigneeId("");
              }}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-50"
            >
              <option value="">Sem departamento</option>
              {(options?.departments ?? []).map((department) => (
                <option key={department.id} value={department.id}>
                  {department.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Responsável">
            <select
              value={assigneeId}
              disabled={submitting || !options?.canTransfer}
              onChange={(event) => setAssigneeId(event.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-500/20 disabled:bg-slate-50"
            >
              <option value="">Eu ({options?.me.name ?? user?.name ?? "você"})</option>
              {options?.canTransfer &&
                others.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
            </select>
          </Field>
        </div>

        <Field label="Primeira mensagem">
          <Textarea
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            rows={4}
            maxLength={4000}
            required
            placeholder="Olá! Aqui é a equipe. Posso ajudar com alguma coisa?"
          />
        </Field>

        <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <p>
            Envie só para quem espera o seu contato. Mensagens para muitos desconhecidos podem levar ao
            bloqueio do número.
          </p>
        </div>
        <p className="flex items-start gap-2 text-xs text-slate-500">
          <span className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border border-slate-300" aria-hidden />
          Se já existir conversa com este número neste WhatsApp, ela será aberta em vez de criar outra.
        </p>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
            Cancelar
          </Button>
          <Button type="submit" disabled={submitting || checkState === "no" || usable.length === 0}>
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Iniciar conversa
          </Button>
        </div>
      </form>
    </Modal>
  );
}
