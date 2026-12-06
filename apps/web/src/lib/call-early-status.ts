import type { CallStatusPayload } from "@azvchat/shared";

/**
 * Status de chamada que chega pelo socket ANTES de a tela saber o `callId`.
 *
 * Na discagem, o `callId` só chega na resposta HTTP do `POST /calls`. Mas o
 * "tocando" pode vir pelo SSE do AstraCalls antes dessa resposta (log de
 * produção de 01/12/2026: 4 de 11 discagens), e desde aquela data o provider
 * o emite DE DENTRO do `startCall` — ou seja, sempre antes de a resposta sair.
 * O painel comparava `payload.callId` com um `callId` ainda nulo e jogava o
 * evento fora: sumia o "Tocando no aparelho do cliente" e, se o cliente
 * recusasse rápido, sumia também o fim, deixando o painel em "Chamando…".
 *
 * Guardamos aqui o que chegou enquanto a discagem não tinha id, e a tela
 * reaplica, na ordem, assim que o `startCall` devolve o id. Teto pequeno: só
 * existe uma discagem por aba, e eventos de outras chamadas não podem crescer
 * sem limite.
 */
export class EarlyCallStatusBuffer {
  private readonly events: CallStatusPayload[] = [];

  constructor(private readonly max = 20) {}

  push(payload: CallStatusPayload): void {
    this.events.push(payload);
    while (this.events.length > this.max) this.events.shift();
  }

  /** Devolve (e esquece) os eventos da chamada, na ordem em que chegaram. */
  take(callId: string): CallStatusPayload[] {
    const mine = this.events.filter((e) => e.callId === callId);
    this.clear();
    return mine;
  }

  clear(): void {
    this.events.length = 0;
  }

  get size(): number {
    return this.events.length;
  }
}

/** Status que encerra a chamada (não há o que discar nem montar depois dele). */
export function isTerminalCallStatus(status: CallStatusPayload["status"]): boolean {
  return status === "ended" || status === "rejected" || status === "missed";
}
