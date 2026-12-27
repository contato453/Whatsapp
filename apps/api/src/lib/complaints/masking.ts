import { maskText } from "../quality/masking.js";

/**
 * A máscara do Quality, mais duas regras que só fazem falta aqui.
 *
 * SENHA: a equipe e o cliente mandam senha de portal em texto na conversa, e a
 * leitura da noite passa por TODAS as conversas, sem ninguém escolher quais.
 * VALOR EM DINHEIRO: só na mensagem de WhatsApp, que circula em grupo. Para a
 * IA ele fica, porque "valor errado na folha" é justamente a reclamação.
 */
const PASSWORD = /\b(senha|password|c[óo]digo de acesso|token)(\s*(?:é|e|do\s+\S+|da\s+\S+)?\s*[:=-]\s*|\s+é\s+)(\S+)/gi;
const MONEY = /R\$\s?\d[\d.,]*(?:\s?(?:mil|milh(?:ão|ões)))?/gi;
const URL = /\bhttps?:\/\/\S+/gi;

export function maskComplaintText(text: string | null | undefined): string {
  if (!text) return "";
  // A senha sai ANTES das outras regras: uma senha só de dígitos viraria
  // "[telefone]" e o resto da regra não a reconheceria mais.
  return maskText(text.replace(PASSWORD, (_match, label: string, middle: string) => `${label}${middle}[senha]`));
}

/** O que vai para o grupo: sem valor, sem link do cliente e sem marcação. */
export function whatsappSafe(text: string | null | undefined, max: number): string {
  const clean = maskComplaintText(text)
    .replace(MONEY, "[valor]")
    .replace(URL, "[link]")
    // Asterisco e companhia no texto do cliente quebrariam o negrito dos
    // rótulos; quebra de linha quebraria o espaçamento entre os campos.
    .replace(/[*_~`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}
