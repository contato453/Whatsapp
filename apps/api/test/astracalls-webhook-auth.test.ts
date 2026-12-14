import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { astracallsWebhookRoutes } from "../src/modules/integrations/astracalls-webhook.js";
import type { AppDeps } from "../src/types.js";

const SEGREDO = "segredo-de-teste-com-16";

describe("webhook AstraCalls — segredo recusado", () => {
  it("recusa com 401 e avisa sem gravar o segredo no log", async () => {
    const avisos: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: false });
    await astracallsWebhookRoutes(app, {
      config: { ASTRACALLS_WEBHOOK_SECRET: SEGREDO },
      logger: {
        warn: (payload: Record<string, unknown>) => avisos.push(payload),
        info: () => undefined,
        error: () => undefined,
      },
      provider: { handleWebhook: () => undefined },
    } as unknown as AppDeps);

    const resposta = await app.inject({
      method: "POST",
      url: "/integrations/astracalls/webhook?secret=tentativa-errada",
      payload: { session: "sid", event: "message", data: { text: "não pode vazar" } },
    });

    expect(resposta.statusCode).toBe(401);
    expect(avisos).toEqual([{ event: "astracalls_webhook_segredo_recusado", via: "query" }]);
    const texto = JSON.stringify(avisos);
    expect(texto).not.toContain(SEGREDO);
    expect(texto).not.toContain("tentativa-errada");
    expect(texto).not.toContain("não pode vazar");
    await app.close();
  });
});
