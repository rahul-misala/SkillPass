import { sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { EVENTS_EXCHANGE, requireAuth, requireRole, validate, type Db } from "@skillpass/shared";

const Query = z.object({
  afterSeq: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

/**
 * Moment 11 / FR-29: certificate's retained outbox as a paged, replayable log of domain events.
 * Render jobs (internal work items, default exchange) are left out. Read-only: the outbox is
 * append-only (trigger), so a replay from seq 0 always sees every event ever emitted.
 * seq is assigned at insert, not commit, so a page may miss an event that commits a moment later
 * with a lower seq; the live verification queue still delivers it and the projection keeps the
 * highest aggregateVersion, so a rebuild followed by the live stream converges.
 * Readers: the state office, and verification's rebuild job with a short-lived SYSTEM token.
 * Admin operation only, never on a request path (README 1.3 NN-10).
 */
export function feedRouter({ db, jwtSecret }: { db: Db; jwtSecret: string }): Router {
  const r = Router();
  r.get("/internal/events", requireAuth(jwtSecret), requireRole("STATE_OFFICE", "SYSTEM"), validate("query", Query), async (req, res) => {
    const { afterSeq, limit } = req.query as unknown as z.infer<typeof Query>;
    const result = await db.execute(sql`
      SELECT seq, envelope FROM outbox
      WHERE seq > ${afterSeq} AND exchange = ${EVENTS_EXCHANGE}
      ORDER BY seq
      LIMIT ${limit + 1}`);
    const page = (result.rows as Array<{ seq: string; envelope: unknown }>).map((r) => ({ seq: Number(r.seq), event: r.envelope }));
    const hasMore = page.length > limit;
    const events = page.slice(0, limit);
    res.json({ events, nextSeq: events.at(-1)?.seq ?? afterSeq, hasMore });
  });
  return r;
}
