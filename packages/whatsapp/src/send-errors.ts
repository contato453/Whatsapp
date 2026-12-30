import { AstraCallsHttpError } from "./astracalls/client.js";

/** O número não tem sessão no provider: nada chegou a ser pedido. */
export class NoProviderSessionError extends Error {}

/** Falha antes de a conexão abrir: o pedido nunca saiu daqui. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * O envio falhou COM CERTEZA, ou só não sabemos?
 *
 * Tempo esgotado e queda no meio da resposta podem ter entregado a mensagem, e
 * repetir nesse caso faz o destinatário receber duas. Quem precisa de "uma vez
 * só" repete apenas quando isto devolve true. Na dúvida, false.
 *
 * Mora aqui porque o formato do erro do conector não sai deste pacote.
 */
export function isDefinitelyNotSent(err: unknown): boolean {
  if (err instanceof NoProviderSessionError) return true;
  if (err instanceof AstraCallsHttpError) {
    // 408 é tempo esgotado; 503 é o servidor dizendo que nem começou.
    return err.status === 503 || (err.status >= 400 && err.status < 500 && err.status !== 408);
  }
  const code = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === "string" && NEVER_CONNECTED.has(code);
}
