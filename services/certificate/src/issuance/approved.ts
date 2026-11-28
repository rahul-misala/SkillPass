import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { enqueue, makeEnvelope, type DomainEvent, type HandlerContext, type Tx } from "@skillpass/shared";
import { certificates, issuanceBatches } from "../db/schema.js";
import { newCertificateNumber, pdfKeyFor } from "./numbers.js";

export interface IssuanceDeps {
  /** Work queue the render jobs are routed to (default exchange). */
  renderQueue: string;
}

/** Enqueue a render job in the caller's transaction (CLAUDE.md: state + outbox in one tx). */
export async function enqueueRender(
  tx: Tx,
  deps: IssuanceDeps,
  certificateId: string,
  correlationId: string,
  causationId: string | null,
): Promise<void> {
  await enqueue(
    tx,
    makeEnvelope({
      type: "certificate.render_requested",
      aggregateType: "certificate",
      aggregateId: certificateId,
      aggregateVersion: 0,
      correlationId,
      causationId,
      payload: { certificateId },
    }),
    { exchange: "", routingKey: deps.renderQueue },
  );
}

/**
 * README 3.3: idempotent by business key (batchId, candidateId).
 * The inbox absorbs a redelivered event; the issuance key absorbs a re-emitted one (new eventId).
 */
export function onBatchApproved(deps: IssuanceDeps) {
  return async (tx: Tx, event: DomainEvent<"batch.approved">, { log }: HandlerContext): Promise<void> => {
    const p = event.payload;
    // NN-04: only eligible candidates or those with a recorded override. The DB CHECK enforces it too.
    const certifiable = p.candidates.filter((c) => c.result.eligible === true || c.override);
    const skipped = p.candidates.length - certifiable.length;
    if (skipped > 0) log.warn({ batchId: p.batchId, skipped }, "candidates without eligibility or override skipped");
    if (certifiable.length === 0) return;

    const [batch] = await tx
      .insert(issuanceBatches)
      .values({
        batchId: p.batchId,
        revision: p.revision,
        courseId: p.courseId,
        expectedCount: certifiable.length,
        correlationId: event.correlationId,
      })
      .onConflictDoNothing()
      .returning({ batchId: issuanceBatches.batchId });
    if (!batch) {
      log.info({ batchId: p.batchId }, "batch already accepted for issuance");
      return;
    }

    const values = certifiable.map((c) => {
      const id = randomUUID();
      return {
        id,
        certificateNumber: newCertificateNumber(),
        batchId: p.batchId,
        candidateId: c.candidateId,
        courseId: p.courseId,
        holderName: c.name,
        dob: c.dob,
        phone: c.phone,
        centreId: p.centreId,
        centreName: p.centreName ?? p.centreId,
        ruleVersion: p.ruleVersion,
        eligible: c.result.eligible === true,
        overrideActorId: c.override?.actor.id ?? null,
        overrideReason: c.override?.reason ?? null,
        pdfKey: pdfKeyFor(id),
        correlationId: event.correlationId,
      };
    });
    const inserted = await tx
      .insert(certificates)
      .values(values)
      .onConflictDoNothing({ target: [certificates.batchId, certificates.candidateId], where: sql`replaces_id IS NULL` })
      .returning({ id: certificates.id });

    for (const { id } of inserted) await enqueueRender(tx, deps, id, event.correlationId, event.eventId);
    log.info({ batchId: p.batchId, created: inserted.length }, "pending certificates created");
  };
}
