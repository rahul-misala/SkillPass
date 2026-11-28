import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbHandle } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import { redisCache } from "../../src/cache.js";
import { redisLimiter } from "../../src/limits.js";
import { hashApiKey } from "../../src/seed.js";
import { createLookup } from "../../src/verify/lookup.js";
import { count, enabled, freshDb, freshRedis, log, rows, type TestDb } from "./helpers.js";

/** 1,000 projected certificates SP-TEST-0000-00 .. ; every 10th is CANCELLED. */
const num = (i: number) => `SP-T${String(i).padStart(3, "0").slice(0, 3)}-${String(i).padStart(4, "0")}-XX`;

describe.skipIf(!enabled)("partner bulk API: 1,000 per request, per-key token bucket by lookups (FR-23, FR-24, A-15, M10)", () => {
  let db: TestDb;
  let partnerPool: DbHandle;
  let r: ReturnType<typeof freshRedis>;
  let app: ReturnType<typeof buildApp>;
  const keys: Record<string, { key: string; id: string }> = {};

  async function partner(name: string, limits: { req?: number; look?: number; conc?: number } = {}) {
    const id = randomUUID();
    const key = `sp_test_${name}_${randomUUID().replace(/-/g, "")}`;
    await rows(db, `INSERT INTO partners (id, name, requests_per_min, lookups_per_min, max_concurrent) VALUES ($1,$2,$3,$4,$5)`, [
      id,
      name,
      limits.req ?? 60,
      limits.look ?? 20_000,
      limits.conc ?? 4,
    ]);
    await rows(db, `INSERT INTO partner_api_keys (partner_id, key_prefix, key_hash) VALUES ($1,$2,$3)`, [id, key.slice(0, 16), hashApiKey(key)]);
    keys[name] = { key, id };
  }

  const verify = (name: string, numbers: string[]) =>
    request(app).post("/partner/v1/verify").set("x-api-key", keys[name]!.key).send({ numbers });
  const thousand = Array.from({ length: 1000 }, (_, i) => num(i));

  beforeAll(async () => {
    db = await freshDb("partner");
    partnerPool = createDb(db.url, 4);
    r = freshRedis();
    await rows(
      db,
      `INSERT INTO certificate_status (certificate_id, number, status, holder_name, course_id, centre_name, issued_at, last_aggregate_version, source_event_id)
       SELECT gen_random_uuid()::text, n, CASE WHEN (i - 1) % 10 = 0 THEN 'CANCELLED' ELSE 'VALID' END::projected_status,
              'Holder ' || i, 'course-1', 'Centre', '2026-11-01', CASE WHEN (i - 1) % 10 = 0 THEN 2 ELSE 1 END, gen_random_uuid()
       FROM unnest($1::text[]) WITH ORDINALITY AS t(n, i)`,
      [thousand.slice(0, 900)],
    );
    await partner("alpha");
    await partner("small", { look: 1500 });
    await partner("chatty", { req: 2 });
    await partner("busy", { conc: 2 });
    await partner("revoked");
    await rows(db, `UPDATE partner_api_keys SET revoked_at = now() WHERE partner_id = $1`, [keys.revoked!.id]);
    const cache = redisCache(r.redis, { prefix: r.prefix, log });
    app = buildApp({
      log,
      checks: {},
      features: {
        lookup: createLookup({ db: db.db, cache, log }),
        limiter: redisLimiter(r.redis, { prefix: r.prefix, log, timeoutMs: 5_000 }), // test Redis semantics, not the fallback
        publicPerIpPerMin: 1000,
        partnerDb: partnerPool.db,
      },
    });
  });
  afterAll(async () => {
    await r?.cleanup();
    await partnerPool?.close();
    await db?.drop();
  });

  it("M10: 1,000 numbers in one request -> 1,000 results in request order", async () => {
    const asked = [...thousand].reverse();
    const res = await verify("alpha", asked);
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1000);
    expect(res.body.results.map((x: { number: string }) => x.number)).toEqual(asked);
    const by = Object.fromEntries(res.body.results.map((x: { number: string; status: string }) => [x.number, x.status]));
    expect(by[num(1)]).toBe("VALID");
    expect(by[num(10)]).toBe("CANCELLED");
    expect(by[num(950)]).toBe("NOT_FOUND");
    expect(Object.keys(res.body.results[1])).not.toContain("phone");
  });

  it("A-16: records each (partner, number) it found, once, for webhooks later", async () => {
    expect(await count(db, `SELECT count(*) n FROM partner_lookups WHERE partner_id = $1`, [keys.alpha!.id])).toBe(900);
    await verify("alpha", [num(1), num(1), "sp-t001-0001-xx"]);
    expect(await count(db, `SELECT count(*) n FROM partner_lookups WHERE partner_id = $1`, [keys.alpha!.id])).toBe(900);
  });

  it("over the lookup budget -> 429 + Retry-After; other keys and the public page are unaffected", async () => {
    expect((await verify("small", thousand)).status).toBe(200);
    const res = await verify("small", thousand);
    expect(res.status).toBe(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(res.body).toEqual({ status: 429, title: "rate limit exceeded" });
    expect((await verify("alpha", thousand)).status).toBe(200);
    expect((await request(app).get(`/api/verify/${num(1)}`)).body.status).toBe("VALID");
    // a refused request costs nothing: a small one still fits the 500 left
    expect((await verify("small", thousand.slice(0, 400))).status).toBe(200);
  });

  it("over the request budget -> 429, counted per request not per lookup", async () => {
    expect((await verify("chatty", [num(1)])).status).toBe(200);
    expect((await verify("chatty", [num(2)])).status).toBe(200);
    expect((await verify("chatty", [num(3)])).status).toBe(429);
  });

  it("A-15: past max concurrent requests -> 429", async () => {
    const slot = `${r.prefix}conc:${keys.busy!.id}`;
    await r.redis.set(slot, 2);
    const res = await verify("busy", [num(1)]);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("1");
    await r.redis.set(slot, 1);
    expect((await verify("busy", [num(1)])).status).toBe(200);
    expect(await r.redis.get(slot)).toBe("1"); // released after the response
  });

  it("validation: 1,001 numbers or none -> 400", async () => {
    expect((await verify("alpha", [...thousand, num(1)])).status).toBe(400);
    expect((await verify("alpha", [])).status).toBe(400);
  });

  it("keys: missing, unknown or revoked -> 401; keys are stored only as hashes", async () => {
    expect((await request(app).post("/partner/v1/verify").send({ numbers: [num(1)] })).status).toBe(401);
    expect((await request(app).post("/partner/v1/verify").set("x-api-key", "sp_nope_0123456789abcdef").send({ numbers: [num(1)] })).status).toBe(401);
    expect((await verify("revoked", [num(1)])).status).toBe(401);
    const stored = await rows<{ key_hash: string }>(db, `SELECT key_hash FROM partner_api_keys`);
    for (const { key_hash } of stored) expect(Object.values(keys).map((k) => k.key)).not.toContain(key_hash);
  });
});
