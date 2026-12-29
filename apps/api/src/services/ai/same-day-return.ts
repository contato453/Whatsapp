import type { BusinessCalendar } from "@azvchat/shared";
import { businessWindowFrom, isWithinBusinessHours } from "../../lib/business-schedule.js";

/**
 * RETORNO NO MESMO DIA (pedido do Lincoln, 28/12/2026).
 *
 * O "vou verificar" sem retorno foi a falha mais repetida nos 90 dias de
 * conversas estudados: o cliente pedia, a atendente dizia que ia ver, e o
 * assunto morria ali. Com a IA passando só o assunto à equipe (e seguindo nos
 * outros), o risco é o mesmo: ela diz "vou verificar", avisa a supervisão, e
 * se ninguém entrar na conversa o cliente fica sem resposta.
 *
 * Então cada assunto passado fica anotado na memória da sessão
 * (`AiSessionState.pendingReturns`), e a varredura da IA volta ao cliente
 * `minutesBeforeClose` minutos antes do fim do expediente daquele dia, com
 * uma frase em primeira pessoa e sem prazo, e avisa o grupo da supervisão.
 * A equipe entrando na conversa encerra a sessão (`human_takeover`) e leva
 * os pendentes junto: dali em diante quem responde é ela, e a IA não manda
 * mais nada.
 *
 * O prazo é calculado na hora, a partir do instante do pedido, com o
 * expediente de AGORA (`AttendanceSettings`, o mesmo do dashboard): mudar o
 * horário nos Parâmetros vale para os pendentes também.
 */

export interface PendingReturn {
  /** O assunto como a IA registrou ao passar à equipe (vai só para a supervisão). */
  subject: string;
  /** Quem pediu, quando a IA sabia. */
  requester: string | null;
  /** Instante em que o assunto foi passado (ISO). */
  at: string;
  /** Quando a IA voltou ao cliente; nulo = ainda pendente. */
  returnedAt: string | null;
}

/** Teto de assuntos guardados por sessão: o resto é a equipe que precisa ver. */
export const MAX_PENDING_RETURNS = 10;

/**
 * Tempo mínimo que a equipe tem para responder antes do retorno. Assunto
 * passado colado no fim do dia (17h45 com fechamento às 18h) não ganha um
 * "ainda estou verificando" 5 minutos depois: o retorno vai para a primeira
 * hora do próximo dia útil.
 */
export const MIN_TEAM_WINDOW_MS = 30 * 60_000;
const NEXT_DAY_AFTER_OPENING_MS = 60 * 60_000;

/** Quando a IA volta ao cliente por um assunto passado em `at`. Nulo = sem expediente cadastrado. */
export function sameDayReturnDue(at: Date, calendar: BusinessCalendar, minutesBeforeClose: number): Date | null {
  const window = businessWindowFrom(at, calendar);
  if (!window) return null;
  const due = window.closes.getTime() - minutesBeforeClose * 60_000;
  const start = Math.max(at.getTime(), window.opens.getTime());
  if (due - start >= MIN_TEAM_WINDOW_MS) return new Date(due);
  // Tarde demais no dia: primeira hora do próximo dia útil, sem passar do
  // horário de retorno daquele dia (expediente curto, como um sábado de manhã).
  const next = businessWindowFrom(new Date(window.closes.getTime()), calendar);
  if (!next) return null;
  const nextDue = Math.min(next.opens.getTime() + NEXT_DAY_AFTER_OPENING_MS, next.closes.getTime() - minutesBeforeClose * 60_000);
  return new Date(Math.max(nextDue, next.opens.getTime()));
}

/** Os assuntos que já passaram do prazo, com o expediente aberto agora. */
export function dueReturns(
  pending: PendingReturn[],
  now: Date,
  calendar: BusinessCalendar,
  minutesBeforeClose: number,
): PendingReturn[] {
  if (!pending.some((item) => !item.returnedAt)) return [];
  // Retorno só sai com o escritório aberto: fora dele, espera a próxima abertura.
  if (!isWithinBusinessHours(now, calendar)) return [];
  return pending.filter((item) => {
    if (item.returnedAt) return false;
    const at = new Date(item.at);
    if (Number.isNaN(at.getTime())) return false;
    const due = sameDayReturnDue(at, calendar, minutesBeforeClose);
    return due !== null && now.getTime() >= due.getTime();
  });
}

/** Lê a lista gravada com tolerância (estado antigo não tem o campo). */
export function readPendingReturns(raw: unknown): PendingReturn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === "object" && typeof (item as Record<string, unknown>).at === "string",
    )
    .map((item) => ({
      subject: typeof item.subject === "string" ? item.subject : "",
      requester: typeof item.requester === "string" && item.requester.trim() ? item.requester : null,
      at: item.at as string,
      returnedAt: typeof item.returnedAt === "string" ? item.returnedAt : null,
    }))
    .slice(-MAX_PENDING_RETURNS);
}

/** Anota um assunto passado à equipe (as ferramentas chamam no modo real). */
export function addPendingReturn(
  list: PendingReturn[] | undefined,
  input: { subject: string; requester: string | null; at: Date },
): PendingReturn[] {
  const next = [...(list ?? []), { subject: input.subject.trim(), requester: input.requester?.trim() || null, at: input.at.toISOString(), returnedAt: null }];
  return next.slice(-MAX_PENDING_RETURNS);
}
