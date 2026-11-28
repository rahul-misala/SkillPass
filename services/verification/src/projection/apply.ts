import { sql } from "drizzle-orm";
import type { DomainEvent, Tx } from "@skillpass/shared";
import { certificateStatus, type StatusRow } from "../db/schema.js";

export type CertificateEvent = DomainEvent<"certificate.issued" | "certificate.revoked" | "certificate.replaced">;
export const CERTIFICATE_EVENTS = ["certificate.issued", "certificate.revoked", "certificate.replaced"] as const;

const STATUS_BY_TYPE = {
  "certificate.issued": "VALID",
  "certificate.revoked": "CANCELLED",
  "certificate.replaced": "REPLACED",
} as const;

/**
 * README 3.3 "Out-of-order and late events": certificate.* events carry full state, so the
 * projection applies an event only if its aggregateVersion is higher than the stored one.
 * Used by the live consumer and by the rebuild, so both give the same answers.
 * Returns the new row when the event advanced the projection, or null when it was stale.
 */
export async function applyCertificateEvent(tx: Tx, e: CertificateEvent): Promise<StatusRow | null> {
  const p = e.payload;
  const status = STATUS_BY_TYPE[e.type];
  const values = {
    certificateId: p.certificateId,
    number: p.number,
    status,
    holderName: p.holderName,
    courseId: p.courseId,
    centreName: p.centreName,
    issuedAt: new Date(p.issuedAt),
    replacedByNumber: e.type === "certificate.replaced" ? (p as { replacedByNumber: string }).replacedByNumber : null,
    lastAggregateVersion: e.aggregateVersion,
    sourceEventId: e.eventId,
  };
  const { certificateId: _id, number: _n, ...update } = values;
  const [row] = await tx
    .insert(certificateStatus)
    .values(values)
    .onConflictDoUpdate({
      target: certificateStatus.certificateId,
      set: { ...update, updatedAt: sql`now()` },
      setWhere: sql`${certificateStatus.lastAggregateVersion} < excluded.last_aggregate_version`,
    })
    .returning();
  return row ?? null;
}
