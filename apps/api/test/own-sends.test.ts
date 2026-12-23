import { describe, expect, it } from "vitest";
import type { WhatsAppProvider } from "@azvchat/whatsapp";
import { OwnSendTracker, trackOwnSends } from "../src/lib/own-sends.js";

/**
 * O registro que separa a resposta digitada no aparelho do chip do eco do
 * que o AZVCHAT mandou. Errar para um lado deixa a IA falando por cima da
 * atendente; para o outro, a IA para a cada mensagem que ela mesma envia.
 */
describe("OwnSendTracker", () => {
  it("reconhece o id que o envio devolveu", async () => {
    const tracker = new OwnSendTracker();
    await tracker.track("inst", "chat@g.us", async () => ({ externalMessageId: "ABC" }));
    expect(await tracker.isOwnSend("inst", "chat@g.us", "ABC")).toBe(true);
    expect(await tracker.isOwnSend("inst", "chat@g.us", "OUTRO")).toBe(false);
  });

  it("eco que chega ANTES de o envio terminar espera o envio e é reconhecido", async () => {
    const tracker = new OwnSendTracker();
    let finish: (value: { externalMessageId: string }) => void = () => undefined;
    const sending = tracker.track(
      "inst",
      "chat@g.us",
      () => new Promise<{ externalMessageId: string }>((resolve) => (finish = resolve)),
    );
    const judged = tracker.isOwnSend("inst", "chat@g.us", "ECO");
    finish({ externalMessageId: "ECO" });
    await sending;
    expect(await judged).toBe(true);
  });

  it("mensagem do aparelho com envio de OUTRA conversa em andamento não espera nem é confundida", async () => {
    const tracker = new OwnSendTracker();
    void tracker.track("inst", "outra@g.us", () => new Promise<{ externalMessageId: string }>(() => undefined));
    expect(await tracker.isOwnSend("inst", "chat@g.us", "DO-APARELHO", 50)).toBe(false);
  });

  it("envio que falhou não deixa a conversa presa esperando", async () => {
    const tracker = new OwnSendTracker();
    await expect(
      tracker.track("inst", "chat@g.us", async () => {
        throw new Error("caiu");
      }),
    ).rejects.toThrow("caiu");
    expect(await tracker.isOwnSend("inst", "chat@g.us", "X", 10_000)).toBe(false);
  });

  it("o registro expira", async () => {
    let now = 1_000;
    const tracker = new OwnSendTracker({ retainMs: 100, now: () => now });
    await tracker.track("inst", "chat", async () => ({ externalMessageId: "A" }));
    now += 200;
    expect(await tracker.isOwnSend("inst", "chat", "A")).toBe(false);
  });
});

describe("trackOwnSends", () => {
  it("registra texto, mídia e enquete, e repassa o resto sem tocar", async () => {
    const tracker = new OwnSendTracker();
    const base = {
      sendText: async () => ({ externalMessageId: "T", timestamp: new Date() }),
      sendMedia: async () => ({ externalMessageId: "M", timestamp: new Date() }),
      sendPoll: async () => ({ externalMessageId: "P", timestamp: new Date() }),
      getPhoneNumber: () => "5521999990000",
    } as unknown as WhatsAppProvider;
    const provider = trackOwnSends(base, tracker);
    await provider.sendText("inst", "c", "oi");
    await provider.sendMedia("inst", "c", { type: "image", buffer: Buffer.from(""), mimeType: "image/png" } as never);
    await provider.sendPoll("inst", "c", { question: "?", options: ["a", "b"] });
    expect(provider.getPhoneNumber("inst")).toBe("5521999990000");
    for (const id of ["T", "M", "P"]) {
      expect(await tracker.isOwnSend("inst", "c", id)).toBe(true);
    }
  });
});
