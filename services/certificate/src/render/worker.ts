import { eq, sql } from "drizzle-orm";
import { RETRY_TIERS, type DomainEvent, type HandlerContext, type HandlerMap, type Tx } from "@skillpass/shared";
import { certificates, type Certificate } from "../db/schema.js";
import { audit, certificateState, countIssued, emitCertificate, numberOf, SYSTEM_ACTOR } from "../lifecycle/events.js";
import { renderCertificatePdf, verifyUrlFor } from "./pdf.js";
import type { PdfStore } from "./storage.js";

export type Renderer = (cert: Certificate, issuedAt: Date, verifyUrl: string) => Promise<Buffer>;

export interface RenderDeps {
  store: PdfStore;
  verifyBaseUrl: string;
  renderer?: Renderer;
}

const isOneValidViolation = (err: unknown): boolean => {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { constraint?: string }).constraint === "certificates_one_valid_per_candidate_course") return true;
  }
  return false;
};

/**
 * Render the PDF to its deterministic key, then promote `cert` to VALID with its audit row
 * and certificate.issued, all in `tx`. Used by the render worker and by corrections.
 */
export async function issueRendered(
  tx: Tx,
  deps: RenderDeps,
  cert: Certificate,
  causationId: string | null,
): Promise<Certificate> {
  const issuedAt = new Date();
  const render = deps.renderer ?? renderCertificatePdf;
  const bytes = await render(cert, issuedAt, verifyUrlFor(deps.verifyBaseUrl, cert.certificateNumber));
  await deps.store.put(cert.pdfKey, bytes);
  const [valid] = await tx
    .update(certificates)
    .set({
      status: "VALID",
      issuedAt,
      aggregateVersion: cert.aggregateVersion + 1,
      renderAttempts: cert.renderAttempts + 1,
      lastError: null,
      updatedAt: sql`now()`,
    })
    .where(eq(certificates.id, cert.id))
    .returning();
  await audit(tx, valid!, "ISSUED", SYSTEM_ACTOR, { details: { number: valid!.certificateNumber, pdfKey: valid!.pdfKey } });
  await emitCertificate(tx, "certificate.issued", valid!, certificateState(valid!, await numberOf(tx, valid!.replacesId)), {
    causationId,
  });
  return valid!;
}

/**
 * Moment 5 render job handler (runs in the inbox transaction):
 *  - row lock; skip anything already past PENDING (a redelivered job);
 *  - PDF to a deterministic key, so overwriting is safe;
 *  - VALID + certificate.issued + the completion count in the same commit.
 * Failures rethrow (consumer retry tiers) until the last attempt; then the row stays PENDING
 * and certificate.issuance_failed goes out. An NN-02 clash at promotion is permanent and fails at once.
 */
export function buildRenderHandlers(deps: RenderDeps): HandlerMap {
  return {
    "certificate.render_requested": async (
      tx: Tx,
      event: DomainEvent<"certificate.render_requested">,
      { attempt, log }: HandlerContext,
    ) => {
      const [cert] = await tx
        .select()
        .from(certificates)
        .where(eq(certificates.id, event.payload.certificateId))
        .for("update");
      if (!cert) {
        log.warn({ certificateId: event.payload.certificateId }, "render job for unknown certificate");
        return;
      }
      if (cert.status !== "PENDING") return;

      try {
        await tx.transaction(async (sp) => {
          await issueRendered(sp, deps, cert, event.eventId);
          await countIssued(sp, cert.batchId, event.eventId);
        });
      } catch (err) {
        const permanent = isOneValidViolation(err);
        if (!permanent && attempt < RETRY_TIERS.length) throw err;
        const error = permanent
          ? "candidate already holds a VALID certificate for this course"
          : err instanceof Error
            ? err.message
            : String(err);
        log.error({ certificateId: cert.id, attempt, error }, "certificate issuance failed");
        const [failed] = await tx
          .update(certificates)
          .set({ renderAttempts: cert.renderAttempts + 1, lastError: error, updatedAt: sql`now()` })
          .where(eq(certificates.id, cert.id))
          .returning();
        await audit(tx, failed!, "ISSUANCE_FAILED", SYSTEM_ACTOR, { reason: error, details: { attempt } });
        await emitCertificate(
          tx,
          "certificate.issuance_failed",
          failed!,
          { certificateId: cert.id, batchId: cert.batchId, candidateId: cert.candidateId, error, attempts: failed!.renderAttempts },
          { causationId: event.eventId },
        );
      }
    },
  };
}
