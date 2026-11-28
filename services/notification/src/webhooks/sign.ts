import { createHmac } from "node:crypto";
import type { WebhookPolicy } from "../policy.js";

/** NN-11 / README 8.2: `v1=` + hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`). */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function signatureHeaders(input: { secret: string; eventId: string; body: string; now: Date }) {
  const ts = String(Math.floor(input.now.getTime() / 1000));
  return {
    "Content-Type": "application/json",
    "X-SkillPass-Event-Id": input.eventId,
    "X-SkillPass-Timestamp": ts,
    "X-SkillPass-Signature": signWebhook(input.secret, ts, input.body),
  };
}

/** README 8.2 body. Built once per webhook and stored, so every retry signs identical bytes. */
export function buildWebhookBody(input: {
  webhookId: string;
  occurredAt: string;
  certificateNumber: string;
  newStatus: string;
  replacedByNumber?: string;
}): string {
  const type = input.newStatus === "REPLACED" ? "certificate.replaced" : "certificate.revoked";
  return JSON.stringify({
    eventId: input.webhookId,
    type,
    occurredAt: input.occurredAt,
    data: {
      certificateNumber: input.certificateNumber,
      status: input.newStatus,
      ...(input.replacedByNumber ? { replacedByNumber: input.replacedByNumber } : {}),
    },
  });
}

export type AfterWebhookFailure = { status: "PENDING"; nextAttemptAt: Date } | { status: "DEAD_LETTERED" };

/**
 * Exponential backoff with "equal jitter" (delay in [d/2, d]) so retries never
 * collapse to zero, capped at maxDelayMs and never scheduled past the deadline.
 * `attempts` already counts the attempt that just failed.
 */
export function afterWebhookFailure(
  w: { attempts: number; deadlineAt: Date },
  now: Date,
  policy: WebhookPolicy,
  random: () => number = Math.random,
): AfterWebhookFailure {
  if (now.getTime() >= w.deadlineAt.getTime()) return { status: "DEAD_LETTERED" };
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(w.attempts - 1, 30));
  const delay = Math.floor(exp / 2 + random() * (exp / 2));
  const next = Math.min(now.getTime() + delay, w.deadlineAt.getTime());
  return { status: "PENDING", nextAttemptAt: new Date(next) };
}
