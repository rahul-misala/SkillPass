import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, type DbHandle, type DomainEvent } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import { redisCache } from "../../src/cache.js";
import { buildHandlers } from "../../src/handlers.js";
import { redisLimiter } from "../../src/limits.js";
import { httpFeed } from "../../src/rebuild.js";
import { hashApiKey } from "../../src/seed.js";
import { createLookup } from "../../src/verify/lookup.js";
import { ctx, enabled, freshDb, freshRedis, issued, JWT_SECRET, log, newCert, revoked, rows, type TestDb } from "./helpers.js";

/**
 * NN-10 / moment 6: verification depends at read time on nothing but its own Postgres and Redis.
 * workflow and certificate are "stopped": the only configured upstream (the rebuild feed) points
 * at a closed port. Every outbound HTTP call and fetch is recorded during the read path.
 */
describe.skipIf(!enabled)("NN-10: answers with workflow and certificate stopped; no outbound calls on the read path", () => {
  let db: TestDb;
  let partnerPool: DbHandle;
  let r: ReturnType<typeof freshRedis>;
  let server: http.Server;
  let base: string;
  const key = `sp_iso_${randomUUID().replace(/-/g, "")}`;
  const valid = newCert();
  const cancelled = newCert();
  const outbound: string[] = [];

  beforeAll(async () => {
    db = await freshDb("isolation");
    partnerPool = createDb(db.url, 2);
    r = freshRedis();
    const cache = redisCache(r.redis, { prefix: r.prefix, log });
    const h = buildHandlers({ cache, log });
    for (const e of [issued(valid), issued(cancelled), revoked(cancelled)]) {
      await db.db.transaction((tx) => h[e.type as "certificate.issued"]!(tx, e as DomainEvent<"certificate.issued">, ctx));
    }
    const pid = randomUUID();
    await rows(db, `INSERT INTO partners (id, name) VALUES ($1, 'iso')`, [pid]);
    await rows(db, `INSERT INTO partner_api_keys (partner_id, key_prefix, key_hash) VALUES ($1, $2, $3)`, [pid, key.slice(0, 16), hashApiKey(key)]);

    const app = buildApp({
      log,
      checks: {},
      features: {
        lookup: createLookup({ db: db.db, cache, log }),
        limiter: redisLimiter(r.redis, { prefix: r.prefix, log }),
        publicPerIpPerMin: 1000,
        partnerDb: partnerPool.db,
        jwtSecret: JWT_SECRET,
        // certificate is down: nothing listens on port 1
        rebuild: { db: db.db, cache, log, feed: httpFeed({ baseUrl: "http://127.0.0.1:1", jwtSecret: JWT_SECRET }) },
      },
    });
    server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;

    // Record every outbound request that is not the test's own call into the app.
    const record = (mod: typeof http | typeof https, name: string) => {
      const orig = mod.request.bind(mod);
      vi.spyOn(mod, "request").mockImplementation(((...args: Parameters<typeof http.request>) => {
        const o = args[0] as { port?: number | string; host?: string; hostname?: string } | string | URL;
        const target = typeof o === "string" || o instanceof URL ? String(o) : `${o.hostname ?? o.host}:${o.port}`;
        if (!target.endsWith(`:${port}`) && !target.includes(`:${port}/`)) outbound.push(`${name} ${target}`);
        return orig(...args);
      }) as typeof http.request);
    };
    record(http, "http");
    record(https, "https");
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      outbound.push(`fetch ${String(input instanceof Request ? input.url : input)}`);
      return origFetch(input, init);
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((res) => server?.close(() => res()));
    await r?.cleanup();
    await partnerPool?.close();
    await db?.drop();
  });

  it("page, JSON and partner API all answer correctly", async () => {
    const page = await request(base).get(`/verify/${valid.number}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("VALID");
    expect((await request(base).get(`/api/verify/${cancelled.number}`)).body.status).toBe("CANCELLED");
    expect((await request(base).get(`/api/verify/SP-0000-0000-00`)).body.status).toBe("NOT_FOUND");
    const bulk = await request(base).post("/partner/v1/verify").set("x-api-key", key).send({ numbers: [valid.number, cancelled.number, "SP-0000-0000-00"] });
    expect(bulk.status).toBe(200);
    expect(bulk.body.results.map((x: { status: string }) => x.status)).toEqual(["VALID", "CANCELLED", "NOT_FOUND"]);
  });

  it("made no outbound HTTP call or fetch while answering", () => {
    expect(outbound).toEqual([]);
  });

  it("the recorder works: the admin-only rebuild is the one thing that reaches out (and fails cleanly)", async () => {
    const before = outbound.length;
    await httpFeed({ baseUrl: "http://127.0.0.1:1", jwtSecret: JWT_SECRET, timeoutMs: 500 })(0).catch(() => undefined);
    expect(outbound.length).toBe(before + 1);
    expect((await request(base).get(`/api/verify/${valid.number}`)).body.status).toBe("VALID");
  });
});
