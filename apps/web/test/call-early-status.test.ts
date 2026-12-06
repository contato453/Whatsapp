import { describe, expect, it } from "vitest";
import type { CallStatusPayload } from "@azvchat/shared";
import { EarlyCallStatusBuffer, isTerminalCallStatus } from "@/lib/call-early-status";

function status(callId: string, s: CallStatusPayload["status"], extra: Partial<CallStatusPayload> = {}): CallStatusPayload {
  return { callId, conversationId: "c1", status: s, ...extra };
}

describe("EarlyCallStatusBuffer", () => {
  it("devolve o 'tocando' que chegou antes do id, na ordem, e esquece depois", () => {
    const buf = new EarlyCallStatusBuffer();
    buf.push(status("A", "ringing", { remoteRinging: true }));
    buf.push(status("A", "rejected", { endReason: "rejected" }));
    const got = buf.take("A");
    expect(got.map((e) => e.status)).toEqual(["ringing", "rejected"]);
    expect(buf.size).toBe(0);
    expect(buf.take("A")).toEqual([]);
  });

  it("ignora status de outra chamada", () => {
    const buf = new EarlyCallStatusBuffer();
    buf.push(status("outra", "ringing"));
    buf.push(status("A", "ringing", { remoteRinging: true }));
    expect(buf.take("A").map((e) => e.callId)).toEqual(["A"]);
  });

  it("não cresce além do teto", () => {
    const buf = new EarlyCallStatusBuffer(3);
    for (let i = 0; i < 10; i++) buf.push(status(String(i), "ringing"));
    expect(buf.size).toBe(3);
    expect(buf.take("9")).toHaveLength(1);
  });
});

describe("isTerminalCallStatus", () => {
  it("só os estados de fim encerram a discagem", () => {
    expect(isTerminalCallStatus("ringing")).toBe(false);
    expect(isTerminalCallStatus("accepted")).toBe(false);
    expect(isTerminalCallStatus("ended")).toBe(true);
    expect(isTerminalCallStatus("rejected")).toBe(true);
    expect(isTerminalCallStatus("missed")).toBe(true);
  });
});
