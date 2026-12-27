import {
  COMPLAINT_AREA_LABELS,
  COMPLAINT_SITUATION_LABELS,
  type ComplaintArea,
  type ComplaintDto,
  type ComplaintSummaryDto,
} from "@azvchat/shared";
import { addCivilDays, civilDateIn, weekdayOf, zonedTimeToUtc, type CivilDate } from "../../modules/dashboard/metrics.js";
import { whatsappSafe } from "./masking.js";

/**
 * AS MENSAGENS DO GRUPO. Regra do escritório: rótulo em negrito e UMA LINHA EM
 * BRANCO entre os campos. CPF, telefone, senha e valor não circulam em grupo
 * (`whatsappSafe` em todo texto que veio do cliente ou da IA).
 */

export const civilKey = (date: CivilDate): string =>
  `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;

const shortDate = (date: CivilDate): string =>
  `${String(date.day).padStart(2, "0")}/${String(date.month).padStart(2, "0")}`;

export interface ReportWeek {
  /** "AAAA-MM-DD" do primeiro dia: a chave que impede mandar a semana duas vezes. */
  key: string;
  from: Date;
  /** Fim EXCLUSIVO: a meia-noite do dia do relatório. */
  to: Date;
  label: string;
}

/** Os sete dias fechados antes do dia do relatório mais recente. */
export function lastReportWeek(now: Date, timeZone: string, reportWeekday: number): ReportWeek {
  const today = civilDateIn(timeZone, now);
  const end = addCivilDays(today, -((weekdayOf(today) - reportWeekday + 7) % 7));
  const start = addCivilDays(end, -7);
  return {
    key: civilKey(start),
    from: zonedTimeToUtc(timeZone, start, 0, 0),
    to: zonedTimeToUtc(timeZone, end, 0, 0),
    label: `${shortDate(start)} a ${shortDate(addCivilDays(end, -1))}`,
  };
}

export function complaintsLink(webOrigin: string | null | undefined, params: Record<string, string>): string | null {
  if (!webOrigin || !/^https?:\/\//.test(webOrigin)) return null;
  return `${webOrigin.replace(/\/+$/, "")}/complaints?${new URLSearchParams(params).toString()}`;
}

const situation = (item: ComplaintDto) => COMPLAINT_SITUATION_LABELS[item.situation].toLowerCase();

export function buildWeeklyReport(input: {
  area: ComplaintArea;
  week: ReportWeek;
  summary: ComplaintSummaryDto;
  /** A leitura não cobriu a semana inteira (falhou, ou começou no meio dela). */
  incomplete: boolean;
  link: string | null;
}): string {
  const { summary } = input;
  const fields = [`*Reclamações ${input.area === "cs" ? "da CS" : "do Financeiro"}:* ${input.week.label}`];
  if (summary.total === 0) {
    fields.push("*Total:* nenhuma reclamação encontrada na semana");
  } else {
    fields.push(
      `*Total:* ${summary.total}, sendo ${summary.heavy} ${summary.heavy === 1 ? "pesada" : "pesadas"} e ${summary.light} ${summary.light === 1 ? "leve" : "leves"}`,
      `*Em aberto:* ${summary.open}`,
      `*Conferidas pela equipe:* ${summary.confirmed} de ${summary.total}`,
      `*Mais graves:*\n${summary.top
        .map((item, index) => `${index + 1}. ${whatsappSafe(item.companyName, 60)}: ${whatsappSafe(item.reason, 140)}, ${situation(item)}`)
        .join("\n")}`,
      `*Empresas com mais reclamações:* ${summary.companies.map((company) => `${whatsappSafe(company.name, 60)} (${company.total})`).join(", ")}`,
    );
  }
  // Leitura que falhou precisa aparecer: sem isto, uma semana sem ler sairia
  // como uma semana sem reclamação.
  if (input.incomplete) {
    fields.push("*Atenção:* a leitura desta semana ficou incompleta, e pode faltar reclamação aqui");
  }
  if (input.link) fields.push(`*Relatório completo:* ${input.link}`);
  return fields.join("\n\n");
}

export function buildHeavyAlert(item: ComplaintDto, link: string | null): string {
  const fields = [
    `*Reclamação pesada: ${COMPLAINT_AREA_LABELS[item.area]}*`,
    `*Empresa:* ${whatsappSafe(item.companyName, 80)}`,
  ];
  if (item.complainantName) fields.push(`*Quem reclamou:* ${whatsappSafe(item.complainantName, 60)}`);
  fields.push(
    `*Motivo:* ${whatsappSafe(item.reason, 200)}`,
    `*Trecho do cliente:* "${whatsappSafe(item.excerpt, 300)}"`,
    `*Atendido por:* ${item.handledByName ? whatsappSafe(item.handledByName, 60) : "ninguém respondeu até a leitura"}`,
    `*Situação:* ${situation(item)}`,
  );
  if (link) fields.push(`*Abrir no AZVCHAT:* ${link}`);
  return fields.join("\n\n");
}
