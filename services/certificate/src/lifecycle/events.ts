import { eq, sql } from "drizzle-orm";
import { enqueue, makeEnvelope, type Actor, type EventPayload, type Tx } from "@skillpass/shared";
import { certificateAudit, certificates, issuanceBatches, type AuditAction, type Certificate } from "../db/schema.js";

export const SYSTEM_ACTOR: Actor = { id: "certificate-service", role: "SYSTEM" };

/** README 3.4: every certificate.* lifecycle event carries the aggregate's full current state. */
export function certificateState(c: Certificate, replacesNumber?: string): EventPayload<"certificate.issued"> {
  if (!c.issuedAt) throw new Error(`certificate ${c.id} has no issuedAt`);
  return {
    certificateId: c.id,
    number: c.certificateNumber,
    candidateId: c.candidateId,
    courseId: c.courseId,
    batchId: c.batchId,
    holderName: c.holderName,
    centreName: c.centreName,
    issuedAt: c.issuedAt.toISOString(),
    status: c.status,
    ...(replacesNumber ? { replacesNumber } : {}),
    pdfKey: c.pdfKey,
    contact: { phone: c.phone },
  };
}

export async function numberOf(tx: Tx, id: string | null): Promise<string | undefined> {
  if (!id) return undefined;
  const [r] = await tx.select({ n: certificates.certificateNumber }).from(certificates).where(eq(certificates.id, id));
  return r?.n;
}

type CertEvent = "certificate.issued" | "certificate.revoked" | "certificate.replaced" | "certificate.issuance_failed";

/** Writes a certificate.* event for `c` at its current aggregateVersion, in the caller's transaction. */
export async function emitCertificate<K extends CertEvent>(
  tx: Tx,
  type: K,
  c: Certificate,
  payload: EventPayload<K>,
  opts: { causationId: string | null; actor?: Actor },
): Promise<void> {
  await enqueue(
    tx,
    makeEnvelope({
      type,
      aggregateType: "certificate",
      aggregateId: c.id,
      aggregateVersion: c.aggregateVersion,
      correlationId: c.correlationId,
      causationId: opts.causationId,
      actor: opts.actor ?? SYSTEM_ACTOR,
      payload,
    }),
  );
}

export async function audit(
  tx: Tx,
  c: Pick<Certificate, "id" | "correlationId">,
  action: AuditAction,
  actor: Actor,
  extra: { reason?: string; details?: Record<string, unknown> } = {},
): Promise<void> {
  await tx.insert(certificateAudit).values({
    certificateId: c.id,
    action,
    actorId: actor.id,
    actorRole: actor.role,
    onBehalfOf: actor.onBehalfOf ?? null,
    reason: extra.reason ?? null,
    details: extra.details ?? {},
    correlationId: c.correlationId,
  });
}

/**
 * Moment 5: count one more issued certificate for the batch. The row-level UPDATE serialises
 * concurrent render workers, so exactly one transaction sees the count reach expected_count
 * and emits batch.issuance_completed.
 */
export async function countIssued(tx: Tx, batchId: string, causationId: string | null): Promise<void> {
  const [b] = await tx
    .update(issuanceBatches)
    .set({
      issuedCount: sql`${issuanceBatches.issuedCount} + 1`,
      completedAt: sql`CASE WHEN ${issuanceBatches.issuedCount} + 1 = ${issuanceBatches.expectedCount} THEN now() END`,
    })
    .where(eq(issuanceBatches.batchId, batchId))
    .returning();
  if (!b?.completedAt) return;
  await enqueue(
    tx,
    makeEnvelope({
      type: "batch.issuance_completed",
      aggregateType: "batch",
      aggregateId: batchId,
      aggregateVersion: 1,
      correlationId: b.correlationId,
      causationId,
      actor: SYSTEM_ACTOR,
      payload: { batchId, revision: b.revision, issuedCount: b.issuedCount },
    }),
  );
}
