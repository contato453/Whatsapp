import { COMPLAINT_AREAS, COMPLAINT_FACTS, COMPLAINT_SITUATIONS, type ComplaintFact } from "@azvchat/shared";
import { z } from "zod";

/** Texto comprido demais é cortado; vazio vira nulo. */
const short = (max: number) => z.string().transform((value) => value.trim().replace(/[—–]/g, "-").slice(0, max));

/** Fato fora da lista é ignorado: um código inventado não pode custar a leitura inteira. */
const facts = z
  .array(z.string())
  .default([])
  .transform((list) => COMPLAINT_FACTS.filter((fact): fact is ComplaintFact => list.includes(fact)));

const complaintSchema = z.object({
  mensagem: z.string().trim(),
  area: z.enum(COMPLAINT_AREAS),
  area_certa: z.boolean().default(true),
  fatos: facts,
  situacao: z.enum(COMPLAINT_SITUATIONS),
  motivo: short(200).refine((value) => value.length > 0),
  trecho: z.string().default(""),
  como_foi_tratada: short(240).nullish(),
});

const updateSchema = z.object({
  registro: z.string().trim(),
  situacao: z.enum(COMPLAINT_SITUATIONS),
  insistiu: z.boolean().default(false),
  como_foi_tratada: short(240).nullish(),
});

const responseSchema = z.object({
  reclamacoes: z.array(complaintSchema).max(30),
  atualizacoes: z.array(updateSchema).max(30).default([]),
});

export type ComplaintAiResponse = z.infer<typeof responseSchema>;

const checkSchema = z.object({
  conferencia: z
    .array(
      z.object({
        candidata: z.string().trim(),
        confirma: z.boolean(),
        repete: z.string().trim().nullish(),
        fatos: facts,
        area: z.enum(COMPLAINT_AREAS),
        area_certa: z.boolean().default(true),
      }),
    )
    .max(40),
});

export type ComplaintCheckResponse = z.infer<typeof checkSchema>;

/**
 * Resposta fora do formato é DESCARTADA inteira, e a conversa fica para a
 * próxima noite: reclamação sem gravidade ou sem área gravada em silêncio
 * faria o relatório somar errado sem ninguém ver.
 */
export function parseComplaintResponse(raw: string | null): ComplaintAiResponse | null {
  return parseJson(raw, responseSchema);
}

export function parseCheckResponse(raw: string | null): ComplaintCheckResponse | null {
  return parseJson(raw, checkSchema);
}

export function parseJson<T extends z.ZodTypeAny>(raw: string | null, schema: T): z.output<T> | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = schema.safeParse(JSON.parse(cleaned));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const EXCERPT_MAX = 300;
const normalize = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * O trecho só vale se ESTIVER na mensagem. A IA às vezes resume ou corrige o
 * que o cliente escreveu, e o relatório apresentaria como citação uma frase
 * que ele nunca disse. Não batendo, vale o começo da mensagem de verdade.
 */
export function verifiedExcerpt(quote: string, source: string): string {
  const text = normalize(source);
  const wanted = normalize(quote).replace(/^["“”']+|["“”']+$/g, "").replace(/(\.\.\.|…)$/, "").trim();
  if (wanted.length >= 8) {
    const at = text.toLowerCase().indexOf(wanted.toLowerCase());
    if (at >= 0) return text.slice(at, at + Math.min(wanted.length, EXCERPT_MAX));
  }
  return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX - 1).trimEnd()}…` : text;
}

/**
 * TRAVA DO FINANCEIRO: o texto fala do que o cliente paga ao escritório, então
 * a reclamação é tratada como restrita, diga a IA o que disser. No primeiro
 * teste ela pôs na CS um acerto de contas de encerramento, e quem vê só a CS
 * leria. Errar para cá mostra a menos gente. "O financeiro" sozinho fica de
 * fora da lista: quase sempre é o do próprio cliente.
 */
const OFFICE_MONEY =
  /honor[aá]ri(?!.{0,20}sucumb)|mensalidade|setor financeiro|(pedir|pedi|retorno|falar|falei|contato)( \w+){0,2} (ao|do|com o) financeiro|inadimpl|ressarc|reembols|taxas? que (eu )?paguei|(desconta|descontem|abat[ea]m?) (d[aeo]s?|o|a) |valor (que|do que) (eu )?pago a voc[eê]s|boleto (de|da) (voc[eê]s|azevedo|contabilidade)/i;

export function mentionsOfficeMoney(...texts: Array<string | null | undefined>): boolean {
  return texts.some((text) => text != null && OFFICE_MONEY.test(text));
}
