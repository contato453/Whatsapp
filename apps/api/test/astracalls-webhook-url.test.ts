import { describe, expect, it } from "vitest";
import { webhookUrlWithSecret } from "../src/lib/astracalls-webhook-url.js";

describe("URL do webhook do AstraCalls", () => {
  it("embute o segredo quando a URL ainda não tem", () => {
    const url = webhookUrlWithSecret(
      "https://api.azvchat.com.br/integrations/astracalls/webhook",
      "segredo-com-16-chars",
    );
    const parsed = new URL(url!);
    expect(parsed.searchParams.get("secret")).toBe("segredo-com-16-chars");
    expect(parsed.origin + parsed.pathname).toBe(
      "https://api.azvchat.com.br/integrations/astracalls/webhook",
    );
  });

  it("não duplica o segredo que já está na URL", () => {
    const original = "https://api.azvchat.com.br/integrations/astracalls/webhook?secret=ja-esta";
    expect(webhookUrlWithSecret(original, "outro-segredo-16")).toBe(original);
  });

  it("sem segredo configurado, a URL segue como está", () => {
    const original = "https://api.azvchat.com.br/integrations/astracalls/webhook";
    expect(webhookUrlWithSecret(original, undefined)).toBe(original);
    expect(webhookUrlWithSecret(undefined, "segredo-com-16-chars")).toBeUndefined();
  });
});
