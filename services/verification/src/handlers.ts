import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { enqueue, makeEnvelope, type Actor, type EventHandler, type HandlerMap, type Tx } from "@skillpass/shared";
import { safely, type StatusCache } from "./cache.js";
import { partnerLookups, type StatusRow } from "./db/schema.js";
import { applyCertificateEvent, type CertificateEvent } from "./projection/apply.js";
import { toResult } from "./verify/result.js";

const SYSTEM_ACTOR: Actor = { id: "verification-service", role: "SYSTEM" };

/**
 * A-16 / FR-25: every partner that checked this number gets one partner.webhook.requested,
 * in the same transaction as the projection change. Only on a version that advanced the row,
 * so stale and repeated events never notify twice; notification dedupes on (partnerId, sourceEventId).
 * The UPDATE above holds the row lock, so a partner lookup in flight has committed its row by now.
 */
async function requestPartnerWebhooks(tx: Tx, event: CertificateEvent, row: StatusRow): Promise<void> {
  const checkedBy = await tx
    .select({ partnerId: partnerLookups.partnerId })
    .from(partnerLookups)
    .where(eq(partnerLookups.certificateNumber, row.number));
  for (const { partnerId } of checkedBy) {
    await enqueue(
      tx,
      makeEnvelope({
        type: "partner.webhook.requested",
        aggregateType: "partner",
        aggregateId: partnerId,
        aggregateVersion: event.aggregateVersion,
        correlationId: event.correlationId,
        causationId: event.eventId,
        actor: SYSTEM_ACTOR,
        payload: {
          partnerId,
          certificateNumber: row.number,
          newStatus: row.status,
          ...(row.replacedByNumber ? { replacedByNumber: row.replacedByNumber } : {}),
          sourceEventId: event.eventId,
        },
      }),
    );
  }
}

export interface HandlerDeps {
  cache?: StatusCache;
  log?: Logger;
}

/** Inbox handlers for verification's queue (certificate.#). Idempotent: version-gated upserts. */
export function buildHandlers(deps: HandlerDeps): HandlerMap {
  const onCertificate: EventHandler = async (tx, event, ctx) => {
    const row = await applyCertificateEvent(tx, event as CertificateEvent);
    if (!row) {
      ctx.log.info({ type: event.type, version: event.aggregateVersion }, "stale certificate event ignored");
      return;
    }
    if (row.status !== "VALID") await requestPartnerWebhooks(tx, event as CertificateEvent, row);

    // Write-through, not DEL: versioned CAS keeps a slow reader from restoring VALID (NN-05).
    // Written before commit: if the commit fails, the event is redelivered and re-applied.
    const { cache } = deps;
    if (cache) {
      await safely(deps.log ?? ctx.log, "write-through", () =>
        cache.put(row.number, { v: row.lastAggregateVersion, result: toResult(row.number, row) }),
      );
    }
  };
  return {
    "certificate.issued": onCertificate,
    "certificate.revoked": onCertificate,
    "certificate.replaced": onCertificate,
  };
}
