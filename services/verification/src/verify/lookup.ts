import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "@skillpass/shared";
import { safely, type StatusCache } from "../cache.js";
import { certificateStatus } from "../db/schema.js";
import { normaliseNumber, toResult, type VerifyResult } from "./result.js";

/**
 * Public read path: Redis, then this service's own Postgres. Nothing else (NN-10).
 * Status always comes from the projection, never from the PDF or the QR (NN-05).
 */
export function createLookup(deps: { db: Db; cache?: StatusCache; log: Logger }) {
  const { db, cache, log } = deps;
  return {
    async one(raw: string): Promise<VerifyResult> {
      const number = normaliseNumber(raw);
      if (cache) {
        const hit = await safely(log, "get", () => cache.get(number));
        if (hit) return hit.result;
      }
      const [row] = await db.select().from(certificateStatus).where(eq(certificateStatus.number, number));
      const result = toResult(number, row);
      if (cache) await safely(log, "put", () => cache.put(number, { v: row?.lastAggregateVersion ?? -1, result }));
      return result;
    },
  };
}
