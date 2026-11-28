import { describe, expect, it } from "vitest";
import { afterSend, onLateReceiptSibling, receiptExpired } from "../src/delivery/decide.js";
import { DEFAULT_DELIVERY_POLICY as P } from "../src/policy.js";

const t0 = new Date("2026-11-28T10:00:00Z");
const min = (m: number) => new Date(t0.getTime() + m * 60_000);

describe("A-13 delivery policy", () => {
  it("WhatsApp: 3 attempts over about 10 minutes; SMS: 5 attempts over about 1 hour", () => {
    expect(P.WHATSAPP.maxAttempts).toBe(3);
    expect(P.WHATSAPP.retryDelaysMs.reduce((a, b) => a + b, 0)).toBe(10 * 60_000);
    expect(P.WHATSAPP.receiptTimeoutMs).toBe(15 * 60_000);
    expect(P.SMS.maxAttempts).toBe(5);
    expect(P.SMS.retryDelaysMs.reduce((a, b) => a + b, 0)).toBe(60 * 60_000);
    expect(P.SMS.retryDelaysMs).toHaveLength(P.SMS.maxAttempts - 1);
    expect(P.WHATSAPP.retryDelaysMs).toHaveLength(P.WHATSAPP.maxAttempts - 1);
  });
});

describe("afterSend", () => {
  it("accepted -> AWAITING_RECEIPT with a receipt deadline", () => {
    const next = afterSend({ channel: "WHATSAPP", attempts: 1 }, { kind: "accepted", providerMessageId: "m1" }, t0, P);
    expect(next).toEqual({ status: "AWAITING_RECEIPT", providerMessageId: "m1", receiptDeadlineAt: min(15) });
  });

  it("failure with attempts left -> PENDING after the next backoff step", () => {
    const a1 = afterSend({ channel: "WHATSAPP", attempts: 1 }, { kind: "failed", error: "500" }, t0, P);
    expect(a1).toEqual({ status: "PENDING", nextAttemptAt: min(2), lastError: "500" });
    const a2 = afterSend({ channel: "WHATSAPP", attempts: 2 }, { kind: "timeout", error: "timeout" }, t0, P);
    expect(a2).toEqual({ status: "PENDING", nextAttemptAt: min(8), lastError: "timeout" });
  });

  it("failure on the last attempt -> FAILED (channel exhausted)", () => {
    expect(afterSend({ channel: "WHATSAPP", attempts: 3 }, { kind: "failed", error: "x" }, t0, P)).toEqual({
      status: "FAILED",
      lastError: "x",
    });
    expect(afterSend({ channel: "SMS", attempts: 5 }, { kind: "failed", error: "y" }, t0, P).status).toBe("FAILED");
    expect(afterSend({ channel: "SMS", attempts: 4 }, { kind: "failed", error: "y" }, t0, P).status).toBe("PENDING");
  });
});

describe("receiptExpired", () => {
  it("is true only once the deadline has passed", () => {
    expect(receiptExpired(min(15), min(14))).toBe(false);
    expect(receiptExpired(min(15), min(15))).toBe(true);
  });
});

describe("late WhatsApp receipt after SMS fallback (A-12)", () => {
  it("cancels an SMS that has not been accepted by the provider yet", () => {
    expect(onLateReceiptSibling("PENDING")).toBe("CANCEL");
  });
  it("keeps an SMS that is in flight or already accepted: both deliveries stand and are recorded", () => {
    for (const s of ["SENDING", "AWAITING_RECEIPT", "DELIVERED", "FAILED", "CANCELLED"] as const) {
      expect(onLateReceiptSibling(s)).toBe("KEEP");
    }
  });
});
