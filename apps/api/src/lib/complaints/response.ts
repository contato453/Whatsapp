import { COMPLAINT_AREAS, COMPLAINT_IMPACTS, COMPLAINT_SEVERITIES, COMPLAINT_SITUATIONS } from "@azvchat/shared";
import { z } from "zod";

/** Texto comprido demais é cortado; vazio vira nulo. */
const short = (max: number) => z.string().transform((value) => value.trim().replace(/[—–]/g, "-").slice(0, max));

const complaintSchema = z.object({
  mensagem: z.string().trim(),
  area: z.enum(COMPLAINT_AREAS),
  area_certa: z.boolean().default(true),
  gravidade: z.enum(COMPLAINT_SEVERITIES),
  impacto: z.enum(COMPLAINT_IMPACTS),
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

/**
 * Resposta fora do formato é DESCARTADA inteira, e a conversa fica para a
 * próxima noite: reclamação sem gravidade ou sem área gravada em silêncio
 * faria o relatório somar errado sem ninguém ver.
 */
export function parseComplaintResponse(raw: string | null): ComplaintAiResponse | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = responseSchema.safeParse(JSON.parse(cleaned));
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
