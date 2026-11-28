import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_WEBHOOK_POLICY as W } from "../src/policy.js";
import { afterWebhookFailure, buildWebhookBody, signatureHeaders, signWebhook } from "../src/webhooks/sign.js";

const SECRET = "whsec_test_0123456789abcdef";
const t0 = new Date("2026-11-28T10:00:00Z");

describe("NN-11 webhook signature (README 8.2)", () => {
  it("v1 = lowercase hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`)", () => {
    const body = '{"a":1}';
    const expected = createHmac("sha256", SECRET).update(`1795862400.${body}`).digest("hex");
    expect(signWebhook(SECRET, "1795862400", body)).toBe(`v1=${expected}`);
  });

  it("headers carry event id, unix-seconds timestamp and signature", () => {
    const h = signatureHeaders({ secret: SECRET, eventId: "e-1", body: "{}", now: t0 });
    expect(h["X-SkillPass-Event-Id"]).toBe("e-1");
    expect(h["X-SkillPass-Timestamp"]).toBe(String(Math.floor(t0.getTime() / 1000)));
    expect(h["X-SkillPass-Signature"]).toBe(signWebhook(SECRET, h["X-SkillPass-Timestamp"], "{}"));
    expect(h["Content-Type"]).toBe("application/json");
  });

  it("body follows the README 8.2 contract", () => {
    const cancelled = JSON.parse(
      buildWebhookBody({ webhookId: "w-1", occurredAt: t0.toISOString(), certificateNumber: "SP-1", newStatus: "CANCELLED" }),
    );
    expect(cancelled).toEqual({
      eventId: "w-1",
      type: "certificate.revoked",
      occurredAt: t0.toISOString(),
      data: { certificateNumber: "SP-1", status: "CANCELLED" },
    });
    const replaced = JSON.parse(
      buildWebhookBody({
        webhookId: "w-2",
        occurredAt: t0.toISOString(),
        certificateNumber: "SP-1",
        newStatus: "REPLACED",
        replacedByNumber: "SP-2",
      }),
    );
    expect(replaced.type).toBe("certificate.replaced");
    expect(replaced.data).toEqual({ certificateNumber: "SP-1", status: "REPLACED", replacedByNumber: "SP-2" });
  });
});

describe("webhook backoff with jitter, 72h window (A-17)", () => {
  const deadline = new Date(t0.getTime() + W.windowMs);

  it("delay grows exponentially, is jittered in [d/2, d], and is capped", () => {
    const lo = afterWebhookFailure({ attempts: 1, deadlineAt: deadline }, t0, W, () => 0);
    const hi = afterWebhookFailure({ attempts: 1, deadlineAt: deadline }, t0, W, () => 0.999999);
    expect(lo.status).toBe("PENDING");
    if (lo.status !== "PENDING" || hi.status !== "PENDING") throw new Error();
    expect(lo.nextAttemptAt.getTime() - t0.getTime()).toBe(W.baseDelayMs / 2);
    expect(hi.nextAttemptAt.getTime() - t0.getTime()).toBeLessThanOrEqual(W.baseDelayMs);
    const a4 = afterWebhookFailure({ attempts: 4, deadlineAt: deadline }, t0, W, () => 0);
    if (a4.status !== "PENDING") throw new Error();
    expect(a4.nextAttemptAt.getTime() - t0.getTime()).toBe((W.baseDelayMs * 8) / 2);
    const big = afterWebhookFailure({ attempts: 40, deadlineAt: deadline }, t0, W, () => 0.999999);
    if (big.status !== "PENDING") throw new Error();
    expect(big.nextAttemptAt.getTime() - t0.getTime()).toBeLessThanOrEqual(W.maxDelayMs);
  });

  it("never schedules past the deadline, and dead-letters a failure at or after it", () => {
    const near = new Date(deadline.getTime() - 1_000);
    const last = afterWebhookFailure({ attempts: 30, deadlineAt: deadline }, near, W, () => 0.9);
    expect(last).toEqual({ status: "PENDING", nextAttemptAt: deadline });
    expect(afterWebhookFailure({ attempts: 31, deadlineAt: deadline }, deadline, W, () => 0.9)).toEqual({
      status: "DEAD_LETTERED",
    });
  });
});
