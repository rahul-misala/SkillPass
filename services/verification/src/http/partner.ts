import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Router, type NextFunction, type Request, type Response } from "express";
import { validate, type Db } from "@skillpass/shared";
import { z } from "zod";
import { certificateStatus, partnerApiKeys, partnerLookups, partners } from "../db/schema.js";
import type { Limiter } from "../limits.js";
import { hashApiKey } from "../seed.js";
import { normaliseNumber, toResult } from "../verify/result.js";
import { problem, tooMany } from "./problem.js";

const Body = z.object({ numbers: z.array(z.string().trim().min(1).max(64)).min(1).max(1000) });
const ApiKey = z.string().min(16).max(200);

interface PartnerAuth {
  id: string;
  requestsPerMin: number;
  lookupsPerMin: number;
  maxConcurrent: number;
}
type PartnerRequest = Request & { partner: PartnerAuth };

export interface PartnerDeps {
  /** Separate pool (moment 10): partner bursts cannot starve public lookups of connections. */
  partnerDb: Db;
  limiter: Limiter;
}

export function partnerRouter(deps: PartnerDeps): Router {
  const { partnerDb: db, limiter } = deps;
  const router = Router();

  const auth = (req: Request, res: Response, next: NextFunction) => {
    const key = ApiKey.safeParse(req.header("x-api-key"));
    if (!key.success) return problem(res, 401, "missing or invalid API key");
    db.select({
      id: partners.id,
      requestsPerMin: partners.requestsPerMin,
      lookupsPerMin: partners.lookupsPerMin,
      maxConcurrent: partners.maxConcurrent,
    })
      .from(partnerApiKeys)
      .innerJoin(partners, eq(partners.id, partnerApiKeys.partnerId))
      .where(and(eq(partnerApiKeys.keyHash, hashApiKey(key.data)), isNull(partnerApiKeys.revokedAt), eq(partners.status, "ACTIVE")))
      .then(([p]) => {
        if (!p) return problem(res, 401, "missing or invalid API key");
        (req as PartnerRequest).partner = p;
        next();
      })
      .catch(next);
  };

  router.post("/partner/v1/verify", auth, validate("body", Body), async (req, res) => {
    const partner = (req as PartnerRequest).partner;
    const asked = (req.body as z.infer<typeof Body>).numbers.map(normaliseNumber);

    if (!(await limiter.acquire(partner.id, partner.maxConcurrent))) return tooMany(res, 1);
    try {
      const taken = await limiter.take([
        { key: `p:${partner.id}:req`, capacity: partner.requestsPerMin, windowMs: 60_000, cost: 1 },
        { key: `p:${partner.id}:look`, capacity: partner.lookupsPerMin, windowMs: 60_000, cost: asked.length },
      ]);
      if (!taken.ok) return tooMany(res, taken.retryAfterS);

      const unique = [...new Set(asked)].sort();
      // One transaction: rows read FOR SHARE, lookups recorded before commit. A concurrent revoke
      // (UPDATE on the same row) waits for this commit and then sees our lookup row, or runs first
      // and we read CANCELLED. Either way no partner sees VALID and misses the webhook (A-16).
      const found = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(certificateStatus)
          .where(inArray(certificateStatus.number, unique))
          .orderBy(asc(certificateStatus.number))
          .for("share");
        if (rows.length) {
          await tx
            .insert(partnerLookups)
            .values(rows.map((r) => ({ partnerId: partner.id, certificateNumber: r.number })))
            .onConflictDoUpdate({
              target: [partnerLookups.partnerId, partnerLookups.certificateNumber],
              set: { lastCheckedAt: sql`now()` },
            });
        }
        return rows;
      });
      const byNumber = new Map(found.map((r) => [r.number, r]));
      res.setHeader("Cache-Control", "no-store");
      res.json({ results: asked.map((n) => toResult(n, byNumber.get(n))) });
    } finally {
      await limiter.release(partner.id);
    }
  });

  return router;
}
