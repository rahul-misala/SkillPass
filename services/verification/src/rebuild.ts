import { eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { parseEvent, signToken, type Db } from "@skillpass/shared";
import { z } from "zod";
import { safely, type StatusCache } from "./cache.js";
import { certificateStatus, rebuildRuns } from "./db/schema.js";
import { applyCertificateEvent, CERTIFICATE_EVENTS, type CertificateEvent } from "./projection/apply.js";

const FeedPage = z.object({
  events: z.array(z.object({ seq: z.number().int().positive(), event: z.unknown() })),
  nextSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type FeedPage = z.infer<typeof FeedPage>;
export type FetchPage = (afterSeq: number) => Promise<FeedPage>;

/**
 * Client for certificate's GET /internal/events. Admin operation only: never on a request path.
 * A short-lived SYSTEM token is minted per page, so a long replay never outlives its token.
 */
export function httpFeed(opts: { baseUrl: string; jwtSecret: string; pageSize?: number; timeoutMs?: number; fetchImpl?: typeof fetch }): FetchPage {
  const doFetch = opts.fetchImpl ?? fetch;
  const limit = opts.pageSize ?? 500;
  return async (afterSeq) => {
    const token = await signToken({ sub: "verification-rebuild", role: "SYSTEM" }, opts.jwtSecret, "2m");
    const res = await doFetch(`${opts.baseUrl}/internal/events?afterSeq=${afterSeq}&limit=${limit}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`event feed answered ${res.status}`);
    return FeedPage.parse(await res.json());
  };
}

export interface RebuildDeps {
  db: Db;
  cache?: StatusCache;
  feed: FetchPage;
  log: Logger;
}

const isCertEvent = (t: string): boolean => (CERTIFICATE_EVENTS as readonly string[]).includes(t);

/**
 * Moment 11: truncate the projection, then replay the feed in seq order through the same
 * version-gated apply as the live consumer. The replay writes no outbox rows (no webhooks
 * are re-sent) and bypasses the inbox. The live consumer may keep running: highest version wins.
 * Returns null when a run is already in progress (partial unique index).
 */
export async function startRebuild(deps: RebuildDeps, startedBy: string): Promise<{ runId: string; done: Promise<void> } | null> {
  const { db, log } = deps;
  const inserted = await db
    .insert(rebuildRuns)
    .values({ startedBy })
    .onConflictDoNothing()
    .returning({ id: rebuildRuns.id });
  const runId = inserted[0]?.id;
  if (!runId) return null;

  const done = (async () => {
    let afterSeq = 0;
    let applied = 0;
    try {
      await db.execute(sql`TRUNCATE ${certificateStatus}`);
      for (;;) {
        const page = await deps.feed(afterSeq);
        await db.transaction(async (tx) => {
          for (const { event } of page.events) {
            const type = (event as { type?: string }).type ?? "";
            if (!isCertEvent(type)) continue;
            if (await applyCertificateEvent(tx, parseEvent(event) as CertificateEvent)) applied++;
          }
          afterSeq = page.nextSeq;
          await tx.update(rebuildRuns).set({ lastSeq: afterSeq, applied }).where(eq(rebuildRuns.id, runId));
        });
        if (!page.hasMore || page.events.length === 0) break;
      }
      if (deps.cache) await safely(log, "clear", () => deps.cache!.clear());
      await db.update(rebuildRuns).set({ state: "SUCCEEDED", finishedAt: new Date() }).where(eq(rebuildRuns.id, runId));
      log.info({ runId, afterSeq, applied }, "projection rebuilt");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ runId, err: message }, "projection rebuild failed");
      await db
        .update(rebuildRuns)
        .set({ state: "FAILED", error: message, finishedAt: new Date() })
        .where(eq(rebuildRuns.id, runId))
        .catch(() => undefined);
    }
  })();
  return { runId, done };
}
