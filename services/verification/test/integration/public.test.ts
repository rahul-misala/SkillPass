import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { redisCache } from "../../src/cache.js";
import { buildHandlers } from "../../src/handlers.js";
import { redisLimiter } from "../../src/limits.js";
import { createLookup } from "../../src/verify/lookup.js";
import { ctx, enabled, freshDb, freshRedis, issued, log, newCert, replaced, revoked, type TestDb } from "./helpers.js";

const ALLOWED = ["number", "status", "holderName", "course", "centre", "issuedAt", "replacedBy"];

describe.skipIf(!enabled)("public verification: page + JSON, minimal fields, per-IP limit (FR-22, NN-07, A-14, A-21)", () => {
  let db: TestDb;
  let r: ReturnType<typeof freshRedis>;
  let app: ReturnType<typeof buildApp>;
  const valid = newCert({ holderName: "Asha <b>Patil</b> & co" });
  const cancelled = newCert();
  const old = newCert();
  const fresh = newCert();

  beforeAll(async () => {
    db = await freshDb("public");
    r = freshRedis();
    const cache = redisCache(r.redis, { prefix: r.prefix, log });
    const h = buildHandlers({ cache, log });
    for (const e of [issued(valid), issued(cancelled), revoked(cancelled), issued(old), replaced(old, fresh.number), issued(fresh)]) {
      await db.db.transaction((tx) => (h[e.type] as never as (t: unknown, e: unknown, c: unknown) => Promise<void>)(tx, e, ctx));
    }
    app = buildApp({
      log,
      checks: {},
      trustProxy: true,
      features: {
        lookup: createLookup({ db: db.db, cache, log }),
        limiter: redisLimiter(r.redis, { prefix: r.prefix, log }),
        publicPerIpPerMin: 5,
      },
    });
  });
  afterAll(async () => {
    await r?.cleanup();
    await db?.drop();
  });

  const ip = (n: number) => ({ "x-forwarded-for": `10.0.0.${n}` });

  it("GET /api/verify/:number returns only the A-14 fields", async () => {
    const res = await request(app).get(`/api/verify/${valid.number}`).set(ip(1));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      number: valid.number,
      status: "VALID",
      holderName: "Asha <b>Patil</b> & co",
      course: "course-elec-101",
      centre: "Pune Skills Centre",
      issuedAt: "2026-11-01",
    });
    for (const k of Object.keys(res.body)) expect(ALLOWED).toContain(k);
    expect(JSON.stringify(res.body)).not.toMatch(/9800000001|C001|batch-1|pdf/);
  });

  it("cancelled, replaced and unknown numbers", async () => {
    expect((await request(app).get(`/api/verify/${cancelled.number}`).set(ip(2))).body.status).toBe("CANCELLED");
    expect((await request(app).get(`/api/verify/${old.number}`).set(ip(2))).body).toMatchObject({ status: "REPLACED", replacedBy: fresh.number });
    expect((await request(app).get(`/api/verify/SP-0000-0000-00`).set(ip(2))).body).toEqual({ number: "SP-0000-0000-00", status: "NOT_FOUND" });
  });

  it("GET /verify/:number serves a server-rendered page, escaped, never cached by browsers", async () => {
    const res = await request(app).get(`/verify/${valid.number}`).set(ip(3));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).toContain("VALID");
    expect(res.text).toContain("Asha &lt;b&gt;Patil&lt;/b&gt; &amp; co");
    expect(res.text).not.toContain("<b>Patil</b>");
    expect(res.text).not.toMatch(/9800000001|<script/);
  });

  it("the page shows CANCELLED, REPLACED with a link to the replacement, and NOT_FOUND with 200", async () => {
    expect((await request(app).get(`/verify/${cancelled.number}`).set(ip(4))).text).toContain("CANCELLED");
    const rep = await request(app).get(`/verify/${old.number}`).set(ip(4));
    expect(rep.text).toContain("REPLACED");
    expect(rep.text).toContain(`href="/verify/${fresh.number}"`);
    const nf = await request(app).get(`/verify/SP-ZZZZ-ZZZZ-ZZ`).set(ip(4));
    expect(nf.status).toBe(200);
    expect(nf.text).toContain("NOT_FOUND");
  });

  it("over-long numbers are 400, not a DB query", async () => {
    expect((await request(app).get(`/api/verify/${"A".repeat(65)}`).set(ip(5))).status).toBe(400);
  });

  it("NN-07: per-IP limit gives 429 + Retry-After; another IP is unaffected", async () => {
    const statuses: number[] = [];
    let retryAfter: string | undefined;
    for (let i = 0; i < 7; i++) {
      const res = await request(app).get(`/api/verify/${valid.number}`).set(ip(9));
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers["retry-after"];
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses.slice(5)).toEqual([429, 429]);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect((await request(app).get(`/verify/${valid.number}`).set(ip(9))).status).toBe(429);
    expect((await request(app).get(`/api/verify/${valid.number}`).set(ip(10))).status).toBe(200);
  });
});
