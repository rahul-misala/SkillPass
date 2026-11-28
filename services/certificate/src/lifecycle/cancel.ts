import { and, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate, type Actor, type AuthedRequest, type Db } from "@skillpass/shared";
import { certificates } from "../db/schema.js";
import { conflict, notFound } from "../http/errors.js";
import { audit, certificateState, emitCertificate, numberOf } from "./events.js";

const Params = z.object({ certificateId: z.uuid() });
/** Strict: the body carries the reason only. The actor comes from the JWT (NN-01). */
const Body = z.strictObject({ reason: z.string().trim().min(1).max(1000) });

/**
 * FR-18 / A-18: VALID -> CANCELLED, final. The conditional UPDATE is the concurrency guard:
 * of N concurrent cancels exactly one matches `status = 'VALID'`; the rest get 409.
 */
export async function cancelCertificate(db: Db, certificateId: string, reason: string, actor: Actor) {
  return db.transaction(async (tx) => {
    const [c] = await tx
      .update(certificates)
      .set({
        status: "CANCELLED",
        cancelReason: reason,
        cancelledBy: actor.id,
        cancelledAt: sql`now()`,
        aggregateVersion: sql`${certificates.aggregateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(certificates.id, certificateId), eq(certificates.status, "VALID")))
      .returning();
    if (!c) {
      const [existing] = await tx.select({ status: certificates.status }).from(certificates).where(eq(certificates.id, certificateId));
      if (!existing) throw notFound("certificate not found");
      throw conflict(`certificate is ${existing.status}, only a VALID certificate can be cancelled`);
    }
    await audit(tx, c, "CANCELLED", actor, { reason });
    await emitCertificate(
      tx,
      "certificate.revoked",
      c,
      { ...certificateState(c, await numberOf(tx, c.replacesId)), reason, actor, revokedAt: c.cancelledAt!.toISOString() },
      { causationId: null, actor },
    );
    return c;
  });
}

export function cancelRouter({ db, jwtSecret }: { db: Db; jwtSecret: string }): Router {
  const r = Router();
  r.post(
    "/certificates/:certificateId/cancel",
    requireAuth(jwtSecret),
    requireRole("STATE_OFFICE"),
    validate("params", Params),
    validate("body", Body),
    async (req, res) => {
      const { certificateId } = req.params as z.infer<typeof Params>;
      const { reason } = req.body as z.infer<typeof Body>;
      const { sub, role } = (req as AuthedRequest).auth;
      const c = await cancelCertificate(db, certificateId, reason, { id: sub, role });
      res.json({ id: c.id, number: c.certificateNumber, status: c.status, aggregateVersion: c.aggregateVersion });
    },
  );
  return r;
}
