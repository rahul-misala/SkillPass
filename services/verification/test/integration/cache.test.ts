import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DomainEvent } from "@skillpass/shared";
import { redisCache, type StatusCache } from "../../src/cache.js";
import { buildHandlers } from "../../src/handlers.js";
import { createLookup } from "../../src/verify/lookup.js";
import { ctx, enabled, freshDb, freshRedis, issued, log, newCert, replaced, revoked, type TestDb } from "./helpers.js";

type CertEvent = DomainEvent<"certificate.issued" | "certificate.revoked" | "certificate.replaced">;

describe.skipIf(!enabled)("Redis verify cache: versioned write-through, 30s TTL (NN-05, A-19)", () => {
  let db: TestDb;
  let r: ReturnType<typeof freshRedis>;
  let cache: StatusCache;
  let lookup: ReturnType<typeof createLookup>;
  let apply: (e: CertEvent) => Promise<void>;

  beforeAll(async () => {
    db = await freshDb("cache");
    r = freshRedis();
    cache = redisCache(r.redis, { prefix: r.prefix, log });
    lookup = createLookup({ db: db.db, cache, log });
    const handlers = buildHandlers({ cache, log });
    apply = (e) =>
      db.db.transaction((tx) => (handlers[e.type] as (tx: unknown, e: CertEvent, c: typeof ctx) => Promise<void>)(tx, e, ctx));
  });
  afterAll(async () => {
    await r?.cleanup();
    await db?.drop();
  });

  it("a read fills the cache with a 30s TTL", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await r.redis.del(`${r.prefix}cert:${c.number}`);
    expect((await lookup.one(c.number)).status).toBe("VALID");
    const cached = await cache.get(c.number);
    expect(cached).toMatchObject({ v: 1, result: { status: "VALID" } });
    const ttl = await r.redis.pttl(`${r.prefix}cert:${c.number}`);
    expect(ttl).toBeGreaterThan(25_000);
    expect(ttl).toBeLessThanOrEqual(30_000);
  });

  it("NN-05: revoke replaces the cached VALID at once, no TTL wait", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    expect((await lookup.one(c.number)).status).toBe("VALID"); // cached VALID
    await apply(revoked(c, 2));
    expect(await cache.get(c.number)).toMatchObject({ v: 2, result: { status: "CANCELLED" } });
    expect((await lookup.one(c.number)).status).toBe("CANCELLED");
  });

  it("NN-05: a slow reader holding the old VALID cannot write it back over CANCELLED", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    const stale = await cache.get(c.number); // what a reader that read before the revoke holds
    await apply(revoked(c, 2));
    expect(await cache.put(c.number, stale!)).toBe(false);
    expect((await lookup.one(c.number)).status).toBe("CANCELLED");
  });

  it("NN-05: replaced shows REPLACED with the link from the cache", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await lookup.one(c.number);
    await apply(replaced(c, "SP-NEW0-0000-02", 2));
    expect(await lookup.one(c.number)).toMatchObject({ status: "REPLACED", replacedBy: "SP-NEW0-0000-02" });
  });

  it("NOT_FOUND is cached briefly and overwritten as soon as the certificate is issued", async () => {
    const c = newCert();
    expect((await lookup.one(c.number)).status).toBe("NOT_FOUND");
    const ttl = await r.redis.pttl(`${r.prefix}cert:${c.number}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5_000);
    await apply(issued(c, 1));
    expect((await lookup.one(c.number)).status).toBe("VALID");
  });

  it("numbers are matched case- and space-insensitively", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    expect((await lookup.one(`  ${c.number.toLowerCase()} `)).status).toBe("VALID");
  });

  it("NN-10: with Redis down, reads answer from Postgres and events still apply", async () => {
    const dead = new Redis("redis://127.0.0.1:1", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0 });
    dead.on("error", () => undefined);
    const deadCache = redisCache(dead, { prefix: r.prefix, log });
    const deadLookup = createLookup({ db: db.db, cache: deadCache, log });
    const handlers = buildHandlers({ cache: deadCache, log });
    const c = newCert();
    await db.db.transaction((tx) => handlers["certificate.issued"]!(tx, issued(c, 1), ctx));
    expect((await deadLookup.one(c.number)).status).toBe("VALID");
    dead.disconnect();
  });
});
