/**
 * Regras puras da busca dentro da conversa: o trecho que aparece na linha do
 * resultado e o destaque do termo buscado.
 *
 * Existem porque a linha do resultado mostrava só o COMEÇO da mensagem,
 * cortado com reticências. Cobrança repetida para várias empresas começa
 * sempre igual ("Para darmos andamento à emissão do Certificado..."), e o que
 * diferencia uma da outra — o nome da empresa, o valor, a competência — fica
 * no meio ou no fim. Sem ver isso, a atendente abria resultado por resultado.
 */

export interface HighlightPart {
  text: string;
  match: boolean;
}

/**
 * Dobra um caractere para comparação: sem acento e em minúscula. A busca do
 * banco (`contains` + `insensitive`) ignora maiúsculas mas NÃO ignora acento,
 * então "vigilancia" acha "Vigilância" só às vezes; no destaque, preferimos
 * marcar o termo mesmo quando a pessoa digitou sem acento.
 */
function foldChar(char: string): string {
  return char.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/**
 * Versão dobrada do texto mais o mapa de cada posição dela para a posição
 * original. A dobra pode mudar o comprimento de um caractere (raro, mas
 * existe), e o destaque precisa cortar o texto ORIGINAL nos lugares certos.
 */
function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  let index = 0;
  for (const char of text) {
    const piece = foldChar(char);
    for (let i = 0; i < piece.length; i += 1) map.push(index);
    folded += piece;
    index += char.length;
  }
  map.push(index);
  return { folded, map };
}

/** Intervalos [início, fim) do texto original onde o termo aparece. */
function matchRanges(text: string, term: string): Array<[number, number]> {
  const needle = Array.from(term.trim()).map(foldChar).join("");
  if (!needle || !text) return [];
  const { folded, map } = foldWithMap(text);
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (from <= folded.length - needle.length) {
    const at = folded.indexOf(needle, from);
    if (at < 0) break;
    ranges.push([map[at] ?? 0, map[at + needle.length] ?? text.length]);
    from = at + needle.length;
  }
  return ranges;
}

/** Divide o texto em pedaços, marcando os que são o termo buscado. */
export function splitHighlight(text: string, term: string): HighlightPart[] {
  const ranges = matchRanges(text, term);
  if (ranges.length === 0) return text ? [{ text, match: false }] : [];
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), match: false });
    parts.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

/**
 * Trecho da mensagem em volta da PRIMEIRA ocorrência do termo, para a linha do
 * resultado. Quebras de linha viram espaço (a linha é curta) e o corte nunca
 * parte palavra ao meio. Termo ausente (achado pelo nome do arquivo ou do
 * remetente) devolve o começo do texto, como antes.
 */
export function searchSnippet(text: string, term: string, radius = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= radius * 2) return flat;
  const first = matchRanges(flat, term)[0];
  const center = first ? first[0] : 0;
  let start = Math.max(0, center - radius);
  let end = Math.min(flat.length, (first ? first[1] : 0) + radius);
  // Sem termo achado, mostra o começo com a largura inteira.
  if (!first) end = Math.min(flat.length, radius * 2);
  if (start > 0) {
    const space = flat.indexOf(" ", start);
    if (space >= 0 && space < center) start = space + 1;
  }
  if (end < flat.length) {
    const space = flat.lastIndexOf(" ", end);
    if (space > (first ? first[1] : start)) end = space;
  }
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
