import type { HandlerMap } from "@skillpass/shared";
import { deliveries } from "./db/schema.js";
import { messageBody } from "./delivery/decide.js";
import type { DeliveryPolicy } from "./policy.js";

export interface HandlerDeps {
  clock: () => Date;
  policy: DeliveryPolicy;
  verifyBaseUrl: string;
}

/**
 * Inbox handlers (shared startConsumer). Each runs inside the inbox transaction;
 * the unique keys make them idempotent even for a new eventId with the same business key.
 */
export function buildHandlers(deps: HandlerDeps, extra: HandlerMap = {}): HandlerMap {
  return {
    "certificate.issued": async (tx, event) => {
      const p = event.payload;
      await tx
        .insert(deliveries)
        .values({
          certificateId: p.certificateId,
          certificateNumber: p.number,
          channel: "WHATSAPP",
          phone: p.contact.phone,
          body: messageBody(p.number, p.holderName, deps.verifyBaseUrl),
          status: "PENDING",
          maxAttempts: deps.policy.WHATSAPP.maxAttempts,
          nextAttemptAt: deps.clock(),
          idempotencyKey: `notif:${p.certificateId}:WHATSAPP`,
          correlationId: event.correlationId,
          causationId: event.eventId,
        })
        .onConflictDoNothing();
    },

    // Bound to notification's queue but not built yet: ack explicitly so the
    // parking queue only holds real failures.
    "task.escalated": async (_tx, event, ctx) => {
      ctx.log.info({ type: event.type }, "not implemented; acked");
    },
    "correction.rejected": async (_tx, event, ctx) => {
      ctx.log.info({ type: event.type }, "not implemented; acked");
    },
    "partner.key_revoked": async (_tx, event, ctx) => {
      ctx.log.info({ type: event.type }, "not implemented; acked");
    },
    ...extra,
  };
}
