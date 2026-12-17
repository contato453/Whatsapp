"use client";

import { useEffect, useState } from "react";
import { HardDrive, X } from "lucide-react";
import { RealtimeEvents, formatFileSize, type DiskStatusDto } from "@azvchat/shared";
import { systemApi } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useSocket } from "@/lib/socket-context";

/** A tela pergunta de novo nesta cadência, para o caso de o socket cair. */
const REFRESH_MS = 10 * 60_000;

/**
 * FAIXA DE DISCO CHEIO, só para o administrador, em qualquer tela.
 *
 * Existe porque, em 17/12/2026, o disco da VPS lotou sem ninguém ver chegar, e
 * o primeiro sinal foi a equipe reclamando que as mensagens demoravam a
 * carregar. Quem decide se é alerta é a API (`alert`, a partir de 90%); a tela
 * só desenha. A leitura chega na carga (`GET /system/disk`) e pelo socket a
 * cada medição (`system:disk`), que também traz o `alert: false` que apaga a
 * faixa quando o espaço é liberado.
 *
 * Dá para fechar, mas só até a próxima leitura que PIORE: fechar não pode
 * esconder o disco subindo de 91% para 97%. Recarregar a página traz de volta.
 */
export function DiskAlert() {
  const socket = useSocket();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [status, setStatus] = useState<DiskStatusDto | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    const load = () =>
      systemApi
        .disk()
        .then((next) => {
          if (!cancelled) setStatus(next);
        })
        // Aviso é acessório: falhar ao medir não pode virar erro na tela.
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isAdmin]);

  useEffect(() => {
    if (!socket || !isAdmin) return;
    const onDisk = (payload: DiskStatusDto) => setStatus(payload);
    socket.on(RealtimeEvents.SystemDisk, onDisk);
    return () => {
      socket.off(RealtimeEvents.SystemDisk, onDisk);
    };
  }, [socket, isAdmin]);

  if (!isAdmin || !status?.alert) return null;
  if (dismissedAt !== null && status.usedPercent <= dismissedAt) return null;

  const critical = status.usedPercent >= 97;
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-1/2 z-50 w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 rounded-xl border border-red-300 bg-red-50 p-4 shadow-lg"
    >
      <div className="flex items-start gap-3">
        <HardDrive className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
        <div className="min-w-0 flex-1 text-sm text-red-900">
          <p className="font-semibold">
            Disco do servidor em {status.usedPercent}% — {formatFileSize(status.availableBytes)} livres
          </p>
          <p className="mt-0.5 text-xs">
            {critical
              ? "Está quase cheio. Com o disco cheio o banco para de gravar e as mensagens deixam de carregar."
              : "Com o disco cheio o banco para de gravar e as mensagens deixam de carregar. Libere espaço antes disso."}
          </p>
          <p className="mt-1 text-xs">
            No servidor: <code className="rounded bg-red-100 px-1">bash deploy/limpar-sobras-docker.sh</code> e{" "}
            <code className="rounded bg-red-100 px-1">docker system df</code> para ver o que ocupa.
          </p>
        </div>
        <button
          type="button"
          aria-label="Fechar"
          className="rounded p-0.5 text-red-700 hover:bg-red-100"
          onClick={() => setDismissedAt(status.usedPercent)}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
