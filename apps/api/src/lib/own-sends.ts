import type { WhatsAppProvider } from "@azvchat/whatsapp";

/**
 * O que o PRÓPRIO AZVCHAT acabou de mandar pelo WhatsApp.
 *
 * Existe para separar duas mensagens de SAÍDA que chegam iguais pelo
 * recebimento: a resposta que alguém da equipe digitou direto no aparelho
 * onde está o chip, e o eco do que o AZVCHAT (composer, IA, fluxo,
 * agendada, disparo) enviou. A primeira tem que tirar a IA da conversa, como
 * a resposta pelo AZVCHAT já tira; a segunda nunca, senão a IA pararia a
 * cada mensagem que ela mesma manda.
 *
 * Normalmente a deduplicação já resolve: o envio grava a `Message` com o id
 * que o WhatsApp devolveu, e o eco que chega depois bate nela e não vira
 * linha nova. O que esta peça cobre é a CORRIDA, o eco chegando antes de o
 * envio terminar de gravar. Por isso ela guarda dois sinais: o id de cada
 * mensagem que saiu daqui (por alguns minutos) e quantos envios estão em
 * andamento em cada conversa agora. Eco que chega com envio em andamento na
 * mesma conversa espera esse envio terminar antes de ser julgado.
 *
 * Fica em memória porque a API roda em instância única (ver o CLAUDE.md,
 * seção 8). Reiniciar perde o registro, e o pior caso é o de antes desta
 * peça existir: a mensagem que estava saindo no instante do reinício ser
 * julgada sem ele.
 */
export class OwnSendTracker {
  private readonly sentIds = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();

  constructor(
    private readonly options: { retainMs?: number; now?: () => number } = {},
  ) {}

  private get retainMs(): number {
    return this.options.retainMs ?? 10 * 60 * 1000;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Embrulha um envio: conta como em andamento e guarda o id devolvido. */
  async track<T extends { externalMessageId: string }>(
    instanceId: string,
    chatId: string,
    send: () => Promise<T>,
  ): Promise<T> {
    const key = chatKey(instanceId, chatId);
    this.inFlight.set(key, (this.inFlight.get(key) ?? 0) + 1);
    try {
      const result = await send();
      if (result?.externalMessageId) this.remember(result.externalMessageId);
      return result;
    } finally {
      const left = (this.inFlight.get(key) ?? 1) - 1;
      if (left > 0) {
        this.inFlight.set(key, left);
      } else {
        this.inFlight.delete(key);
        const waiting = this.waiters.get(key) ?? [];
        this.waiters.delete(key);
        for (const wake of waiting) wake();
      }
    }
  }

  /**
   * A mensagem com este id saiu do AZVCHAT? Com envio em andamento na mesma
   * conversa, espera ele terminar (até `waitMs`) antes de responder: é o
   * eco da corrida descrita acima.
   */
  async isOwnSend(
    instanceId: string,
    chatId: string,
    externalMessageId: string,
    waitMs = 30_000,
  ): Promise<boolean> {
    if (this.wasSent(externalMessageId)) return true;
    const key = chatKey(instanceId, chatId);
    if ((this.inFlight.get(key) ?? 0) > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        if (typeof timer.unref === "function") timer.unref();
        const list = this.waiters.get(key) ?? [];
        list.push(() => {
          clearTimeout(timer);
          resolve();
        });
        this.waiters.set(key, list);
      });
    }
    return this.wasSent(externalMessageId);
  }

  private remember(externalMessageId: string): void {
    const now = this.now();
    this.sentIds.set(externalMessageId, now + this.retainMs);
    // Poda preguiçosa: o mapa só cresce com o que saiu nos últimos minutos.
    if (this.sentIds.size > 500) {
      for (const [id, expires] of this.sentIds) {
        if (expires <= now) this.sentIds.delete(id);
      }
    }
  }

  private wasSent(externalMessageId: string): boolean {
    const expires = this.sentIds.get(externalMessageId);
    if (expires == null) return false;
    if (expires <= this.now()) {
      this.sentIds.delete(externalMessageId);
      return false;
    }
    return true;
  }
}

function chatKey(instanceId: string, chatId: string): string {
  return `${instanceId}|${chatId}`;
}

/**
 * O provider que o resto da API usa, com cada envio passando pelo registro.
 * São os três métodos que criam mensagem nova no WhatsApp; reação, edição e
 * exclusão mexem em mensagem que já existe e não geram eco de mensagem nova.
 * O resto é repassado sem tocar, inclusive `instanceof` (o Proxy mantém o
 * protótipo do provider de verdade).
 */
export function trackOwnSends(provider: WhatsAppProvider, tracker: OwnSendTracker): WhatsAppProvider {
  const tracked = new Set<PropertyKey>(["sendText", "sendMedia", "sendPoll"]);
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (!tracked.has(prop) || typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => Promise<{ externalMessageId: string }>;
      return (...args: unknown[]) =>
        tracker.track(String(args[0]), String(args[1]), () => method.apply(target, args));
    },
  });
}
