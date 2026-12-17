/**
 * AVISO DE DISCO CHEIO para o administrador.
 *
 * Existe porque, em 17/12/2026, o disco da VPS chegou a 100% (136 MB livres) e
 * ninguém soube até as mensagens começarem a demorar para carregar: o banco
 * não tinha onde gravar, e nada no sistema dizia isso. A API passou a medir o
 * disco (`services/disk-watcher.ts`) e, a partir de `DISK_ALERT_PERCENT`, a
 * tela do administrador mostra uma faixa vermelha em qualquer página.
 *
 * O limite é 90% por decisão do escritório, e é o mesmo do
 * `deploy/verificar.sh`: abaixo disso não há pressa, acima disso faltam poucos
 * GB, e cada GB some em poucos dias com a mídia que chega.
 */
export const DISK_ALERT_PERCENT = 90;

export interface DiskStatusDto {
  /** Uso em %, na MESMA conta do `df` (ver `diskUsedPercent`). */
  usedPercent: number;
  /** Bytes que um processo comum ainda consegue gravar. */
  availableBytes: number;
  /** Tamanho do disco. */
  totalBytes: number;
  /** `usedPercent >= DISK_ALERT_PERCENT`. Decidido na API, a tela só desenha. */
  alert: boolean;
  /** Quando foi medido, em ISO. */
  checkedAt: string;
}

/**
 * O uso em %, contado como o `df` conta — e NÃO como o painel da Hostinger.
 *
 * O Linux reserva ~5% do disco para o root. O painel divide o usado pelo disco
 * inteiro, e por isso mostrava 94% enquanto o `df` dizia 100%: a diferença é a
 * reserva, que o banco não alcança, porque no container ele roda com outro
 * usuário. Para quem precisa gravar, o disco acaba quando o `livre` (bavail)
 * acaba, então a conta é usado / (usado + livre), arredondada para CIMA como no
 * `df` — 89,1% já é 90.
 */
export function diskUsedPercent(blocks: number, freeBlocks: number, availableBlocks: number): number {
  const used = blocks - freeBlocks;
  const denominator = used + availableBlocks;
  if (denominator <= 0) return 0;
  return Math.min(100, Math.ceil((used / denominator) * 100));
}
