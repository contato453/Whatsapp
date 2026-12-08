import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ATTENDANCE_SETTINGS } from "@azvchat/shared";
import { businessMinutesBetween } from "../src/modules/dashboard/metrics.js";

/**
 * O card "Atrasados agora" soma o tempo de expediente de CADA conversa
 * esperando, dia a dia desde a última mensagem do cliente. Criar um
 * `Intl.DateTimeFormat` custa ~40 µs, e a conta criava seis por dia
 * percorrido: com 1.200 conversas paradas há meses, o `/dashboard/stats`
 * passou de 7 segundos em produção (dezembro de 2026). O formatador do fuso é
 * montado UMA vez por fuso e reaproveitado (e a hora de parede de cada dia é
 * guardada, ver `zonedTimeToUtc`); este teste fica vermelho se a
 * conta voltar a construir formatador dentro do laço.
 */
describe("businessMinutesBetween reaproveita o formatador do fuso", () => {
  const Original = Intl.DateTimeFormat;
  afterEach(() => {
    Object.defineProperty(Intl, "DateTimeFormat", { value: Original, configurable: true, writable: true });
  });

  /** Troca o construtor por um que conta quantas vezes foi chamado. */
  function contarConstrucoes(): { total: number } {
    const contador = { total: 0 };
    class Contando extends Original {
      constructor(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        super(...args);
        contador.total += 1;
      }
    }
    Object.defineProperty(Intl, "DateTimeFormat", { value: Contando, configurable: true, writable: true });
    return contador;
  }

  it("não cria Intl.DateTimeFormat a cada dia percorrido", () => {
    const agora = new Date("2026-12-08T15:00:00Z");
    const cemDiasAtras = new Date(agora.getTime() - 100 * 86_400_000);
    // Aquece o cache: a primeira chamada de um fuso pode montar o formatador.
    businessMinutesBetween(cemDiasAtras, agora, DEFAULT_ATTENDANCE_SETTINGS);

    const construcoes = contarConstrucoes();
    const minutos = businessMinutesBetween(cemDiasAtras, agora, DEFAULT_ATTENDANCE_SETTINGS);

    expect(minutos).toBeGreaterThan(0);
    expect(construcoes.total).toBe(0);
  });
});
