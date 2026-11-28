import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DomainEvent, HandlerContext, Tx } from "@skillpass/shared";
import { certificates } from "../db/schema.js";
import { newCertificateNumber, pdfKeyFor } from "../issuance/numbers.js";
import { issueRendered, type RenderDeps } from "../render/worker.js";
import { audit, certificateState, emitCertificate } from "./events.js";

/** A-10: a correction may change holder details only, never anything that affects eligibility. */
const NewDetails = z
  .strictObject({
    name: z.string().trim().min(1).max(200).optional(),
    dob: z.iso.date().optional(),
  })
  .refine((d) => d.name !== undefined || d.dob !== undefined, { message: "nothing to correct" });

/**
 * Moment 8 / FR-19 / A-11, all in the inbox transaction:
 *   new certificate (new number) -> old VALID becomes REPLACED -> new rendered and VALID
 *   -> certificate.replaced (old, full state) + certificate.issued (new, replacesNumber).
 * Old is marked REPLACED before the new one turns VALID, so NN-02 is never violated mid-transaction.
 * Idempotent by correctionId (README 3.3). A-18: a CANCELLED certificate stays CANCELLED; the
 * correction just issues the replacement.
 */
export function onCorrectionApproved(deps: RenderDeps) {
  return async (tx: Tx, event: DomainEvent<"correction.approved">, { log }: HandlerContext): Promise<void> => {
    const p = event.payload;
    const [done] = await tx.select({ id: certificates.id }).from(certificates).where(eq(certificates.correctionId, p.correctionId));
    if (done) {
      log.info({ correctionId: p.correctionId }, "correction already applied");
      return;
    }
    const details = NewDetails.parse(p.newDetails);

    const [old] = await tx.select().from(certificates).where(eq(certificates.id, p.certificateId)).for("update");
    if (!old) throw new Error(`correction ${p.correctionId}: certificate ${p.certificateId} not found`);
    if (old.status !== "VALID" && old.status !== "CANCELLED") {
      throw new Error(`correction ${p.correctionId}: certificate is ${old.status}`);
    }

    const id = randomUUID();
    const [pending] = await tx
      .insert(certificates)
      .values({
        ...old,
        id,
        certificateNumber: newCertificateNumber(),
        holderName: details.name ?? old.holderName,
        dob: details.dob ?? old.dob,
        status: "PENDING",
        aggregateVersion: 0,
        pdfKey: pdfKeyFor(id),
        issuedAt: null,
        replacesId: old.id,
        replacedById: null,
        correctionId: p.correctionId,
        cancelReason: null,
        cancelledBy: null,
        cancelledAt: null,
        renderAttempts: 0,
        lastError: null,
        correlationId: event.correlationId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();

    if (old.status === "VALID") {
      const [replaced] = await tx
        .update(certificates)
        .set({ status: "REPLACED", replacedById: id, aggregateVersion: old.aggregateVersion + 1, updatedAt: sql`now()` })
        .where(eq(certificates.id, old.id))
        .returning();
      await audit(tx, { id: old.id, correlationId: event.correlationId }, "REPLACED", p.actor, {
        reason: p.reason,
        details: { correctionId: p.correctionId, replacedBy: id, replacedByNumber: pending!.certificateNumber },
      });
      await emitCertificate(
        tx,
        "certificate.replaced",
        { ...replaced!, correlationId: event.correlationId },
        { ...certificateState(replaced!), replacedByNumber: pending!.certificateNumber },
        { causationId: event.eventId, actor: p.actor },
      );
    }

    await issueRendered(tx, deps, pending!, event.eventId);
    log.info({ correctionId: p.correctionId, old: old.certificateNumber, new: pending!.certificateNumber }, "certificate replaced");
  };
}
