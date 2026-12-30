import { describe, expect, it } from "vitest";
import { AstraCallsHttpError } from "../src/astracalls/client.js";
import { NoProviderSessionError, isDefinitelyNotSent } from "../src/send-errors.js";

const http = (status: number) => new AstraCallsHttpError("x", status, "");

describe("isDefinitelyNotSent", () => {
  it("recusa do conector e conexão que nem abriu: com certeza não saiu", () => {
    expect(isDefinitelyNotSent(new NoProviderSessionError("sem sessão"))).toBe(true);
    for (const status of [400, 404, 409, 413, 429, 503]) expect(isDefinitelyNotSent(http(status))).toBe(true);
    expect(isDefinitelyNotSent(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe(true);
  });

  it("tempo esgotado, erro interno e queda no meio: na dúvida, não se repete", () => {
    for (const status of [408, 500, 502, 504]) expect(isDefinitelyNotSent(http(status))).toBe(false);
    expect(isDefinitelyNotSent(new DOMException("timeout", "TimeoutError"))).toBe(false);
    expect(isDefinitelyNotSent(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))).toBe(false);
    expect(isDefinitelyNotSent("qualquer coisa")).toBe(false);
  });
});
