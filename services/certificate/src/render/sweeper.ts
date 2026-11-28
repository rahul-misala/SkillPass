import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "@skillpass/shared";
import { enqueueRender, type IssuanceDeps } from "../issuance/approved.js";

/**
 * Moment 5 backstop: PENDING certificates untouched for `olderThanMs` get a fresh render job.
 * Duplicates are harmless (VALID rows are skipped). Rows that failed for good (last_error set)
 * are left for the stuck-work view. SKIP LOCKED lets several instances sweep at once.
 */
export async function sweepStalePending(
  db: Db,
  deps: IssuanceDeps,
  opts: { olderThanMs: number; limit?: number },
): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      SELECT id, correlation_id FROM certificates
      WHERE status = 'PENDING' AND last_error IS NULL
        AND updated_at <= now() - make_interval(secs => ${opts.olderThanMs / 1000})
      ORDER BY created_at
      LIMIT ${opts.limit ?? 500}
      FOR UPDATE SKIP LOCKED`);
    const stale = res.rows as Array<{ id: string; correlation_id: string }>;
    for (const r of stale) {
      await enqueueRender(tx, deps, r.id, r.correlation_id, null);
      await tx.execute(sql`UPDATE certificates SET updated_at = now() WHERE id = ${r.id}`);
    }
    return stale.length;
  });
}

export function startSweeper(db: Db, deps: IssuanceDeps, log: Logger, opts: { everyMs: number; olderThanMs: number }) {
  const timer = setInterval(() => {
    sweepStalePending(db, deps, opts)
      .then((n) => {
        if (n > 0) log.warn({ requeued: n }, "stale PENDING certificates re-queued");
      })
      .catch((err: unknown) => log.error({ err }, "sweeper failed"));
  }, opts.everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
