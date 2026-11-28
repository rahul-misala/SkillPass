import type { Channel, DeliveryStatus } from "../db/schema.js";
import type { DeliveryPolicy } from "../policy.js";

export type SendOutcome =
  | { kind: "accepted"; providerMessageId: string }
  | { kind: "failed" | "timeout"; error: string; httpStatus?: number };

export type AfterSend =
  | { status: "AWAITING_RECEIPT"; providerMessageId: string; receiptDeadlineAt: Date }
  | { status: "PENDING"; nextAttemptAt: Date; lastError: string }
  | { status: "FAILED"; lastError: string };

/** Pure state transition after one provider call. `attempts` already counts this call. */
export function afterSend(
  d: { channel: Channel; attempts: number },
  outcome: SendOutcome,
  now: Date,
  policy: DeliveryPolicy,
): AfterSend {
  const p = policy[d.channel];
  if (outcome.kind === "accepted") {
    return {
      status: "AWAITING_RECEIPT",
      providerMessageId: outcome.providerMessageId,
      receiptDeadlineAt: new Date(now.getTime() + p.receiptTimeoutMs),
    };
  }
  if (d.attempts >= p.maxAttempts) return { status: "FAILED", lastError: outcome.error };
  const delay = p.retryDelaysMs[d.attempts - 1] ?? p.retryDelaysMs.at(-1) ?? 0;
  return { status: "PENDING", nextAttemptAt: new Date(now.getTime() + delay), lastError: outcome.error };
}

export function receiptExpired(deadline: Date, now: Date): boolean {
  return now.getTime() >= deadline.getTime();
}

/**
 * A-12: a WhatsApp receipt arrives after the SMS fallback started. An SMS the
 * provider has not accepted yet is cancelled; one in flight or accepted stands,
 * and both deliveries are recorded.
 */
export function onLateReceiptSibling(smsStatus: DeliveryStatus): "CANCEL" | "KEEP" {
  return smsStatus === "PENDING" ? "CANCEL" : "KEEP";
}

/** A-12 / scope: number + public verify link. The signed PDF link is a known limitation. */
export function messageBody(certificateNumber: string, holderName: string, verifyBaseUrl: string): string {
  return (
    `SkillPass: Hello ${holderName}, your certificate ${certificateNumber} has been issued. ` +
    `Verify it at ${verifyBaseUrl.replace(/\/$/, "")}/verify/${encodeURIComponent(certificateNumber)}`
  );
}
