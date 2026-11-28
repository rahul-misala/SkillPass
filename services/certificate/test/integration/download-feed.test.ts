import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEnvelope, signToken, type DomainEvent, type HandlerContext, type Role } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import { signDownloadLink } from "../../src/download/link.js";
import { buildHandlers } from "../../src/handlers.js";
import { cancelCertificate } from "../../src/lifecycle/cancel.js";
import { fileStore } from "../../src/render/storage.js";
import { buildRenderHandlers } from "../../src/render/worker.js";
import { batchApproved, count, dbEnabled, freshDb, JWT_SECRET, LINK_SECRET, log, rows, tempPdfDir } from "./helpers.js";

const VERIFY = "http://verify.test";
const PUBLIC = "http://cert.test";
const DAY = 86_400_000;

describe.skipIf(!dbEnabled)("signed downloads (FR-21, NN-07) and the event feed (moment 11)", () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let pdf: Awaited<ReturnType<typeof tempPdfDir>>;
  let app: ReturnType<typeof buildApp>;
  let ids: string[] = [];
  const ctx: HandlerContext = { attempt: 0, redelivered: false, log };
  const bearer = async (role: Role) => `Bearer ${await signToken({ sub: "user-1", role }, JWT_SECRET, "15m")}`;
  const linkPath = (id: string, expiresAt: Date, secret = LINK_SECRET) => {
    const { exp, sig } = signDownloadLink(secret, id, expiresAt);
    return `/certificates/${id}/download?exp=${exp}&sig=${sig}`;
  };

  beforeAll(async () => {
    db = await freshDb("download");
    pdf = await tempPdfDir();
    const store = fileStore(pdf.dir);
    app = buildApp({ log, checks: {}, features: { db: db.db, jwtSecret: JWT_SECRET, linkSecret: LINK_SECRET, store, publicBaseUrl: PUBLIC } });

    const ev = batchApproved(3);
    const handlers = buildHandlers({ renderQueue: "unused.render", store, verifyBaseUrl: VERIFY });
    await db.db.transaction((tx) => handlers["batch.approved"]!(tx, ev as DomainEvent<"batch.approved">, ctx));
    ids = (await rows<{ id: string }>(db, `SELECT id FROM certificates ORDER BY candidate_id`)).map((r) => r.id);
    const render = buildRenderHandlers({ store, verifyBaseUrl: VERIFY })["certificate.render_requested"]!;
    for (const id of ids) {
      const job = makeEnvelope({ type: "certificate.render_requested", aggregateType: "certificate", aggregateId: id, aggregateVersion: 0, correlationId: ev.correlationId, payload: { certificateId: id } });
      await db.db.transaction((tx) => render(tx, job as DomainEvent<"certificate.render_requested">, ctx));
    }
    await cancelCertificate(db.db, ids[2]!, "duplicate enrolment", { id: "state-1", role: "STATE_OFFICE" });
  });
  afterAll(async () => {
    await db?.drop();
    await pdf?.cleanup();
  });

  describe("GET /certificates/:id/download", () => {
    it("a valid signed link returns the PDF, never cached", async () => {
      const res = await request(app).get(linkPath(ids[0]!, new Date(Date.now() + DAY))).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="SP-[0-9A-Z-]+\.pdf"$/);
      expect((res.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    });

    it("tampered, expired, wrong-key or other-certificate links are 403 with one message", async () => {
      const good = linkPath(ids[0]!, new Date(Date.now() + DAY));
      const tampered = good.replace(/sig=(.)/, (_, c: string) => `sig=${c === "A" ? "B" : "A"}`);
      const expired = linkPath(ids[0]!, new Date(Date.now() - 1000));
      const wrongKey = linkPath(ids[0]!, new Date(Date.now() + DAY), "some-other-secret-0123456789abcdef");
      const otherCert = good.replace(ids[0]!, ids[1]!);
      const longer = good.replace(/exp=(\d+)/, (_, e: string) => `exp=${Number(e) + 3600}`);
      for (const path of [tampered, expired, wrongKey, otherCert, longer]) {
        const res = await request(app).get(path);
        expect(res.status, path).toBe(403);
        expect(res.body).toEqual({ status: 403, title: "invalid or expired link" });
      }
    });

    it("malformed query is 400; a link for an unknown certificate is 404", async () => {
      expect((await request(app).get(`/certificates/${ids[0]}/download`)).status).toBe(400);
      expect((await request(app).get(`/certificates/${ids[0]}/download?exp=abc&sig=x`)).status).toBe(400);
      expect((await request(app).get(linkPath(randomUUID(), new Date(Date.now() + DAY)))).status).toBe(404);
    });

    it("NN-05: a cancelled certificate's PDF is not served (410)", async () => {
      expect((await request(app).get(linkPath(ids[2]!, new Date(Date.now() + DAY)))).status).toBe(410);
    });

    it("state office can mint a 30-day link (A-09); others cannot", async () => {
      const res = await request(app).post(`/certificates/${ids[0]}/download-link`).set("authorization", await bearer("STATE_OFFICE"));
      expect(res.status).toBe(201);
      expect(res.body.url).toMatch(new RegExp(`^${PUBLIC}/certificates/${ids[0]}/download\\?exp=\\d+&sig=[A-Za-z0-9_-]+$`));
      const days = (new Date(res.body.expiresAt).getTime() - Date.now()) / DAY;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThanOrEqual(30);
      expect((await request(app).get(res.body.url.slice(PUBLIC.length))).status).toBe(200);
      expect((await request(app).post(`/certificates/${ids[0]}/download-link`).set("authorization", await bearer("CENTRE"))).status).toBe(403);
    });
  });

  describe("GET /internal/events (moment 11 rebuild feed)", () => {
    const feed = async (q: string, role: Role = "STATE_OFFICE") =>
      request(app).get(`/internal/events${q}`).set("authorization", await bearer(role));

    it("pages every domain event in seq order; render jobs are not part of the feed", async () => {
      const expected = await rows<{ seq: string; event_id: string }>(
        db,
        `SELECT seq, event_id FROM outbox WHERE exchange='skillpass.events' ORDER BY seq`,
      );
      // 3 issued + 1 completed + 1 revoked
      expect(expected).toHaveLength(5);

      const seen: Array<{ seq: number; event: { eventId: string; type: string; aggregateVersion: number } }> = [];
      let after = 0;
      for (let page = 0; page < 10; page++) {
        const res = await feed(`?afterSeq=${after}&limit=2`);
        expect(res.status).toBe(200);
        seen.push(...res.body.events);
        if (!res.body.hasMore) break;
        expect(res.body.events).toHaveLength(2);
        after = res.body.nextSeq;
      }
      expect(seen.map((e) => e.event.eventId)).toEqual(expected.map((e) => e.event_id));
      expect(seen.map((e) => e.seq)).toEqual(expected.map((e) => Number(e.seq)));
      expect(seen.some((e) => e.event.type === "certificate.render_requested")).toBe(false);
      expect(seen.map((e) => e.event.type)).toContain("certificate.revoked");
    });

    it("past the end returns no events and keeps nextSeq", async () => {
      const res = await feed(`?afterSeq=999999`);
      expect(res.body).toEqual({ events: [], nextSeq: 999999, hasMore: false });
    });

    it("validates paging and requires the state office", async () => {
      expect((await feed(`?limit=1001`)).status).toBe(400);
      expect((await feed(`?afterSeq=-1`)).status).toBe(400);
      expect((await feed(``, "CENTRE")).status).toBe(403);
      expect((await request(app).get(`/internal/events`)).status).toBe(401);
    });

    it("moment 11: verification's rebuild (SYSTEM token) may read the feed; other roles may not", async () => {
      const sys = await feed(`?afterSeq=0&limit=1000`, "SYSTEM");
      expect(sys.status).toBe(200);
      expect(sys.body.events.length).toBeGreaterThan(0);
      expect((await feed(``, "CENTRE")).status).toBe(403);
      expect((await feed(``, "DISTRICT_OFFICER")).status).toBe(403);
    });

    it("the outbox is never deleted, so a replay always starts from seq 0", async () => {
      await expect(rows(db, `DELETE FROM outbox`)).rejects.toThrow(/append-only/);
      expect(await count(db, `SELECT count(*) n FROM outbox WHERE published_at IS NULL`)).toBeGreaterThan(0);
    });
  });
});
