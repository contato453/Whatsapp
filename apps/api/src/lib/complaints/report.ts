import {
  WEEKDAY_LABELS,
  compareComplaints,
  type ComplaintArea,
  type ComplaintDto,
  type ComplaintSeverity,
  type ComplaintSituation,
} from "@azvchat/shared";
import { weekdayOf, type CivilDate } from "../../modules/dashboard/metrics.js";
import { whatsappSafe } from "./masking.js";

/**
 * A MENSAGEM DO GRUPO, no formato que o dono do escritório aprovou em
 * 28/12/2026: rótulo em negrito, UMA LINHA EM BRANCO entre os campos e TODAS as
 * reclamações descritas, leves inclusive, com o que foi feito em cada uma.
 * CPF, telefone, senha e valor não circulam em grupo (`whatsappSafe`).
 */

export const civilKey = (date: CivilDate): string =>
  `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;

/** "segunda, 28/12" */
export const dayLabel = (date: CivilDate): string =>
  `${(WEEKDAY_LABELS[weekdayOf(date) as keyof typeof WEEKDAY_LABELS] ?? "").toLowerCase().replace(/-feira$/, "")}, ${String(date.day).padStart(2, "0")}/${String(date.month).padStart(2, "0")}`;

type ReportItem = ComplaintDto & { companyKey: string; repeated?: boolean };

/** Um cliente, com tudo que ele reclamou no período. */
export interface ClientGroup {
  key: string;
  name: string;
  /** Uma pesada torna o cliente pesado; uma em aberto o deixa em aberto. */
  severity: ComplaintSeverity;
  situation: ComplaintSituation;
  /** Da mais grave para a mais leve. */
  items: ReportItem[];
  /** O plano contratado no Azevedo-OS. Ausente = não deu para saber. */
  plan?: "premium" | "outro";
}

/** O grupo do cliente se chama "Cliente ⇆ Contabilidade", com variações no fim. */
export const isClientGroupTitle = (title: string): boolean => /\S\s*[⇆⇄↔]/.test(title);

/** Do título do grupo sobra o cliente; título sem a seta fica como está. */
export const clientName = (title: string): string =>
  whatsappSafe(title, 80).replace(/\s*[⇆⇄↔].*$/, "").trim() || whatsappSafe(title, 80);

/**
 * A leitura aponta cada queixa, e o relatório conta CLIENTES: em 28/12, 19
 * apontamentos eram de poucos clientes, e a mesma empresa ocupava seis linhas.
 */
export function groupByClient(items: ReportItem[]): ClientGroup[] {
  const groups = new Map<string, ClientGroup>();
  for (const item of [...items].sort(compareComplaints)) {
    const group = groups.get(item.companyKey);
    if (!group) {
      groups.set(item.companyKey, {
        key: item.companyKey,
        name: clientName(item.companyName),
        severity: item.severity,
        situation: item.situation,
        items: [item],
      });
      continue;
    }
    group.items.push(item);
    if (item.situation === "aberta") group.situation = "aberta";
  }
  return [...groups.values()];
}

const sentence = (text: string, max: number): string => {
  const clean = whatsappSafe(text, max).trim();
  return /[.!?…]$/.test(clean) ? clean : `${clean}.`;
};

/** O texto sem IA: o único caminho com uma queixa só, e a rede quando ela falha. */
export function plainDescription(group: ClientGroup): string {
  const parts = group.items.flatMap((item) => [
    sentence(item.reason, 160),
    ...(item.outcome ? [sentence(item.outcome, 180)] : []),
  ]);
  if (group.items.some((item) => item.repeated)) parts.push("O cliente voltou a cobrar.");
  return parts.join(" ");
}

/**
 * QUEM É PREMIUM, pedido do dono em 31/12/2026. Quem não deu para conferir é
 * nomeado: chamá-lo de "outro plano" esconderia um Premium sem vínculo.
 */
function premiumField(groups: ClientGroup[]): string {
  const names = (list: ClientGroup[]) => list.map((group) => group.name).join(", ");
  const premium = groups.filter((group) => group.plan === "premium");
  const unknown = groups.filter((group) => !group.plan);
  if (unknown.length === groups.length) return "*Premium:* não consegui conferir os planos";
  return [
    `*Premium:* ${premium.length > 0 ? `${premium.length} (${names(premium)})` : "nenhum"}`,
    ...(unknown.length > 0 ? [`Plano não conferido: ${names(unknown)}`] : []),
  ].join(". ");
}

export function buildDailyReport(input: {
  area: ComplaintArea;
  day: CivilDate;
  /** Preenchido quando o relatório cobre mais que um dia, como na segunda. */
  since: CivilDate | null;
  groups: ClientGroup[];
  /** Descrição por cliente; quem não está aqui usa o texto sem IA. */
  descriptions: Map<string, string>;
  /** A leitura falhou ou não chegou até a hora do relatório. */
  incomplete: boolean;
}): string {
  const { groups } = input;
  const count = (severity: ComplaintSeverity) => groups.filter((group) => group.severity === severity).length;
  const plural = (total: number, one: string, many: string) => `${total} ${total === 1 ? one : many}`;
  const fields = [`*Reclamações ${input.area === "cs" ? "da CS" : "do Financeiro"}:* ${dayLabel(input.day)}`];
  if (input.since) fields.push(`*Período:* desde o relatório de ${dayLabel(input.since)}`);
  if (groups.length === 0) {
    fields.push("*Total:* nenhuma reclamação encontrada");
  } else {
    fields.push(
      `*Total:* ${plural(groups.length, "cliente", "clientes")}, sendo ${plural(count("pesada"), "caso pesado", "casos pesados")} e ${plural(count("leve"), "leve", "leves")}`,
      `*Em aberto:* ${groups.filter((group) => group.situation === "aberta").length}`,
      premiumField(groups),
    );
    const sections = [
      ["Pesadas, em aberto", "pesada", "aberta"],
      ["Pesadas, resolvidas", "pesada", "resolvida"],
      ["Leves, em aberto", "leve", "aberta"],
      ["Leves, resolvidas", "leve", "resolvida"],
    ] as const;
    for (const [title, severity, situation] of sections) {
      const section = groups
        .filter((group) => group.severity === severity && group.situation === situation)
        .sort((a, b) => Number(b.plan === "premium") - Number(a.plan === "premium"));
      if (section.length === 0) continue;
      fields.push(
        `*${title}:*`,
        ...section.map(
          (group, index) =>
            `${index + 1}. ${group.plan === "premium" ? "*[PREMIUM]* " : ""}${group.name}: ${input.descriptions.get(group.key) ?? plainDescription(group)}`,
        ),
      );
    }
  }
  // Sem isto, um dia sem ler sairia como um dia sem reclamação.
  if (input.incomplete) {
    fields.push("*Atenção:* a leitura das conversas ficou incompleta, e pode faltar reclamação aqui");
  }
  return fields.join("\n\n");
}
