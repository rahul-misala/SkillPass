import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEnvelope, signToken, verifyToken, type DomainEvent } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import { redisCache } from "../../src/cache.js";
import { buildHandlers } from "../../src/handlers.js";
import { redisLimiter } from "../../src/limits.js";
import { httpFeed } from "../../src/rebuild.js";
import { createLookup } from "../../src/verify/lookup.js";
import {
  count,
  ctx,
  enabled,
  freshDb,
  freshRedis,
  issued,
  JWT_SECRET,
  log,
  newCert,
  replaced,
  revoked,
  rows,
  waitFor,
  type TestDb,
} from "./helpers.js";

type AnyEvent = DomainEvent;

/**
 * Stub of certificate's GET /internal/events (contract: certificate download-feed test):
 * { events: [{ seq, event }], nextSeq, hasMore }, bearer JWT required.
 */
function stubFeed(events: AnyEvent[]) {
  const calls: Array<{ afterSeq: number; role: string }> = [];
  const app = express();
  let failing = false;
  app.get("/internal/events", async (req, res) => {
    const token = req.header("authorization")?.slice(7) ?? "";
    const claims = await verifyToken(token, JWT_SECRET).catch(() => null);
    if (!claims) return res.status(401).json({ status: 401, title: "invalid token" });
    if (failing) return res.status(503).json({ status: 503, title: "down" });
    const afterSeq = Number(req.query.afterSeq ?? 0);
    const limit = Number(req.query.limit ?? 500);
    calls.push({ afterSeq, role: claims.role });
    const page = events.map((event, i) => ({ seq: i + 1, event })).filter((e) => e.seq > afterSeq);
    const out = page.slice(0, limit);
    res.json({ events: out, nextSeq: out.at(-1)?.seq ?? afterSeq, hasMore: page.length > limit });
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, fail: (f: boolean) => (failing = f), close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe.skipIf(!enabled)("moment 11 / FR-29: projection rebuilt from the event feed gives identical answers", () => {
  let db: TestDb;
  let r: ReturnType<typeof freshRedis>;
  let app: ReturnType<typeof buildApp>;
  let feed: ReturnType<typeof stubFeed>;
  const numbers: string[] = [];
  let feedLength = 0;
  const unknown = ["SP-0000-0000-00", "SP-ZZZZ-ZZZZ-ZZ"];
  const state = async () => `Bearer ${await signToken({ sub: "state-1", role: "STATE_OFFICE" }, JWT_SECRET, "15m")}`;
  const answers = async () => {
    const out: unknown[] = [];
    for (const n of [...numbers, ...unknown]) out.push((await request(app).get(`/api/verify/${n}`)).body);
    return out;
  };
  const runRebuild = async () => {
    const res = await request(app).post("/admin/rebuild").set("authorization", await state());
    expect(res.status).toBe(202);
    const id = res.body.runId as string;
    let run: { state: string; applied: number; lastSeq: number; error?: string } | undefined;
    await waitFor(async () => {
      run = (await request(app).get(`/admin/rebuild/${id}`).set("authorization", await state())).body;
      return run!.state !== "RUNNING";
    });
    return run!;
  };

  beforeAll(async () => {
    db = await freshDb("rebuild");
    r = freshRedis();

    // The certificate service's event log, in seq order.
    const log_: AnyEvent[] = [];
    for (let i = 0; i < 30; i++) {
      const c = newCert({ holderName: `Holder ${i}` });
      numbers.push(c.number);
      log_.push(issued(c, 1));
      if (i % 5 === 1) log_.push(revoked(c, 2));
      if (i % 5 === 2) {
        const n = newCert({ holderName: `Holder ${i} corrected` });
        numbers.push(n.number);
        log_.push(replaced(c, n.number, 2), issued(n, 1));
      }
      if (i % 5 === 3) log_.push(issued({ ...c, holderName: `Holder ${i} v2` }, 2));
    }
    // Not certificate.* status events: the rebuild must skip them.
    log_.splice(
      5,
      0,
      makeEnvelope({ type: "batch.issuance_completed", aggregateType: "batch", aggregateId: "b1", aggregateVersion: 1, correlationId: randomUUID(), payload: { batchId: "b1", revision: 1, issuedCount: 30 } }) as AnyEvent,
    );
    // A redelivered duplicate and a stale version arriving late.
    log_.push(log_[0]!, issued({ certificateId: (log_[2] as DomainEvent<"certificate.issued">).payload.certificateId, number: (log_[2] as DomainEvent<"certificate.issued">).payload.number }, 1));

    const cache = redisCache(r.redis, { prefix: r.prefix, log });
    const handlers = buildHandlers({ cache, log });
    for (const e of log_) {
      const h = handlers[e.type as "certificate.issued"];
      if (h) await db.db.transaction((tx) => h(tx, e as DomainEvent<"certificate.issued">, ctx));
    }
    // A partner checked some revoked numbers: the replay must NOT notify them again.
    const partner = randomUUID();
    await rows(db, `INSERT INTO partners (id, name) VALUES ($1, 'P')`, [partner]);
    await rows(db, `INSERT INTO partner_lookups (partner_id, certificate_number) SELECT $1, unnest($2::text[])`, [partner, numbers]);

    feedLength = log_.length;
    feed = stubFeed(log_);
    app = buildApp({
      log,
      checks: {},
      features: {
        lookup: createLookup({ db: db.db, cache, log }),
        limiter: redisLimiter(r.redis, { prefix: r.prefix, log }),
        publicPerIpPerMin: 10_000,
        jwtSecret: JWT_SECRET,
        rebuild: { db: db.db, cache, log, feed: httpFeed({ baseUrl: feed.url, jwtSecret: JWT_SECRET, pageSize: 7 }) },
      },
    });
  });
  afterAll(async () => {
    await feed?.close();
    await r?.cleanup();
    await db?.drop();
  });

  it("snapshot -> data lost -> replay -> identical answers for every number; no webhooks re-sent", async () => {
    const before = await answers();
    expect(before.filter((a) => (a as { status: string }).status === "CANCELLED")).toHaveLength(6);
    const outboxBefore = await count(db, `SELECT count(*) n FROM outbox`);

    // Moment 11: the projection is lost or corrupted, and the cache is gone with it.
    await rows(db, `DELETE FROM certificate_status WHERE number = ANY($1)`, [numbers.slice(0, 10)]);
    await rows(db, `UPDATE certificate_status SET holder_name = 'garbage', last_aggregate_version = 99 WHERE number = $1`, [numbers[15]]);
    await r.redis.flushdb();
    expect(await answers()).not.toEqual(before);

    const run = await runRebuild();
    expect(run.state).toBe("SUCCEEDED");
    expect(run.lastSeq).toBe(feedLength);
    expect(feed.calls.length).toBeGreaterThan(5); // paged, 7 per page
    expect(feed.calls.every((c) => c.role === "SYSTEM")).toBe(true);
    expect(await answers()).toEqual(before);
    expect(await count(db, `SELECT count(*) n FROM outbox`)).toBe(outboxBefore);
  });

  it("a second rebuild of the same log is a no-op on the answers (deterministic)", async () => {
    const before = await answers();
    expect((await runRebuild()).state).toBe("SUCCEEDED");
    expect(await answers()).toEqual(before);
  });

  it("only one rebuild at a time -> 409", async () => {
    const [running] = await rows<{ id: string }>(db, `INSERT INTO rebuild_runs (started_by) VALUES ('other') RETURNING id`);
    expect((await request(app).post("/admin/rebuild").set("authorization", await state())).status).toBe(409);
    await rows(db, `UPDATE rebuild_runs SET state = 'FAILED' WHERE id = $1`, [running!.id]);
  });

  it("a feed failure marks the run FAILED", async () => {
    feed.fail(true);
    const run = await runRebuild();
    feed.fail(false);
    expect(run.state).toBe("FAILED");
    expect(run.error).toMatch(/503/);
  });

  it("admin only: no token 401, other roles 403", async () => {
    expect((await request(app).post("/admin/rebuild")).status).toBe(401);
    const centre = `Bearer ${await signToken({ sub: "c1", role: "CENTRE" }, JWT_SECRET, "15m")}`;
    expect((await request(app).post("/admin/rebuild").set("authorization", centre)).status).toBe(403);
  });
});
