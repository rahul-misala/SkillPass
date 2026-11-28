import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEnvelope, parseEvent, signToken, type DomainEvent, type HandlerContext, type Role } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import { buildHandlers } from "../../src/handlers.js";
import { fileStore } from "../../src/render/storage.js";
import { buildRenderHandlers } from "../../src/render/worker.js";
import { batchApproved, count, dbEnabled, freshDb, JWT_SECRET, LINK_SECRET, log, rows, tempPdfDir } from "./helpers.js";

const VERIFY = "http://verify.test";

/** FR-18 cancel and FR-19 / moment 8 correction -> replace. */
describe.skipIf(!dbEnabled)("certificate lifecycle: cancel and replace", () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let pdf: Awaited<ReturnType<typeof tempPdfDir>>;
  let app: ReturnType<typeof buildApp>;
  let handlers: ReturnType<typeof buildHandlers>;
  const ctx: HandlerContext = { attempt: 0, redelivered: false, log };
  const STATE_ID = "state-officer-7";

  const token = (role: Role, sub = STATE_ID) => signToken({ sub, role }, JWT_SECRET, "15m");
  const cancel = async (id: string, body: object, role: Role = "STATE_OFFICE") =>
    request(app).post(`/certificates/${id}/cancel`).set("authorization", `Bearer ${await token(role)}`).send(body);
  const events = async <T = { payload: Record<string, unknown> }>(type: string, aggregateId: string) =>
    (
      await rows<{ envelope: unknown; aggregate_version: number }>(
        db,
        `SELECT envelope, aggregate_version FROM outbox WHERE event_type=$1 AND aggregate_id=$2 ORDER BY seq`,
        [type, aggregateId],
      )
    ).map((r) => parseEvent(r.envelope) as unknown as T & { aggregateVersion: number; actor?: unknown; correlationId: string });
  const cert = async (id: string) => (await rows<Record<string, unknown>>(db, `SELECT * FROM certificates WHERE id=$1`, [id]))[0]!;

  /** n VALID certificates in a fresh course. */
  async function issue(n: number) {
    const ev = batchApproved(n, { courseId: `course-${randomUUID().slice(0, 8)}` });
    await db.db.transaction((tx) => handlers["batch.approved"]!(tx, ev as DomainEvent<"batch.approved">, ctx));
    const render = buildRenderHandlers({ store: fileStore(pdf.dir), verifyBaseUrl: VERIFY })["certificate.render_requested"]!;
    const ids = (await rows<{ id: string }>(db, `SELECT id FROM certificates WHERE batch_id=$1 ORDER BY candidate_id`, [ev.payload.batchId])).map(
      (r) => r.id,
    );
    for (const id of ids) {
      const job = makeEnvelope({ type: "certificate.render_requested", aggregateType: "certificate", aggregateId: id, aggregateVersion: 0, correlationId: ev.correlationId, payload: { certificateId: id } });
      await db.db.transaction((tx) => render(tx, job as DomainEvent<"certificate.render_requested">, ctx));
    }
    return ids;
  }

  const correction = (certificateId: string, newDetails: Record<string, unknown>, correctionId = randomUUID()) =>
    makeEnvelope({
      type: "correction.approved" as const,
      aggregateType: "correction",
      aggregateId: correctionId,
      aggregateVersion: 2,
      correlationId: randomUUID(),
      actor: { id: STATE_ID, role: "STATE_OFFICE" },
      payload: { correctionId, certificateId, newDetails, actor: { id: STATE_ID, role: "STATE_OFFICE" as const }, reason: "spelling fixed per Aadhaar" },
    }) as DomainEvent<"correction.approved">;
  const applyCorrection = (ev: DomainEvent<"correction.approved">) =>
    db.db.transaction((tx) => handlers["correction.approved"]!(tx, ev, ctx));

  beforeAll(async () => {
    db = await freshDb("lifecycle");
    pdf = await tempPdfDir();
    const store = fileStore(pdf.dir);
    handlers = buildHandlers({ renderQueue: "unused.render", store, verifyBaseUrl: VERIFY });
    app = buildApp({ log, checks: {}, features: { db: db.db, jwtSecret: JWT_SECRET, linkSecret: LINK_SECRET, store, publicBaseUrl: "http://cert.test" } });
  });
  afterAll(async () => {
    await db?.drop();
    await pdf?.cleanup();
  });

  describe("cancel (FR-18, A-18)", () => {
    it("state office cancels with a reason -> CANCELLED, certificate.revoked with full state, audit row", async () => {
      const [id] = await issue(1);
      const res = await cancel(id!, { reason: "forged attendance sheet" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id, status: "CANCELLED" });

      expect(await cert(id!)).toMatchObject({ status: "CANCELLED", aggregate_version: 2, cancel_reason: "forged attendance sheet", cancelled_by: STATE_ID });
      const [revoked] = await events("certificate.revoked", id!);
      expect(revoked!.aggregateVersion).toBe(2);
      expect(revoked!.payload).toMatchObject({
        certificateId: id,
        status: "CANCELLED",
        reason: "forged attendance sheet",
        actor: { id: STATE_ID, role: "STATE_OFFICE" },
        revokedAt: expect.any(String),
        holderName: "Candidate C001",
        contact: { phone: expect.any(String) },
      });
      expect(revoked!.actor).toEqual({ id: STATE_ID, role: "STATE_OFFICE" });
      expect(await rows(db, `SELECT action, actor_id, actor_role, reason FROM certificate_audit WHERE certificate_id=$1 ORDER BY id`, [id])).toEqual([
        { action: "ISSUED", actor_id: "certificate-service", actor_role: "SYSTEM", reason: null },
        { action: "CANCELLED", actor_id: STATE_ID, actor_role: "STATE_OFFICE", reason: "forged attendance sheet" },
      ]);
    });

    it("cancellation is final: a second cancel is 409 and emits nothing", async () => {
      const [id] = await issue(1);
      expect((await cancel(id!, { reason: "first" })).status).toBe(200);
      expect((await cancel(id!, { reason: "again" })).status).toBe(409);
      expect(await events("certificate.revoked", id!)).toHaveLength(1);
    });

    it("concurrent cancels: exactly one wins", async () => {
      const [id] = await issue(1);
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => cancel(id!, { reason: `r${i}` })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
      expect(await events("certificate.revoked", id!)).toHaveLength(1);
    });

    it("NN-01: only the state office; actor only from the token", async () => {
      const [id] = await issue(1);
      expect((await cancel(id!, { reason: "x" }, "DISTRICT_OFFICER")).status).toBe(403);
      expect((await cancel(id!, { reason: "x" }, "CENTRE")).status).toBe(403);
      expect((await request(app).post(`/certificates/${id}/cancel`).send({ reason: "x" })).status).toBe(401);
      // The body cannot name an actor.
      expect((await cancel(id!, { reason: "x", actorId: "someone-else" })).status).toBe(400);
      expect(await cert(id!)).toMatchObject({ status: "VALID" });
    });

    it("validates input: reason required, id must be a uuid, unknown id is 404", async () => {
      const [id] = await issue(1);
      expect((await cancel(id!, {})).status).toBe(400);
      expect((await cancel(id!, { reason: "   " })).status).toBe(400);
      expect((await cancel("not-a-uuid", { reason: "x" })).status).toBe(400);
      expect((await cancel(randomUUID(), { reason: "x" })).status).toBe(404);
    });
  });

  describe("correction.approved -> replace (FR-19, moment 8, A-11)", () => {
    it("new VALID certificate and old REPLACED -> new, in one transaction, both events, audit kept", async () => {
      const [oldId] = await issue(1);
      const before = await cert(oldId!);
      const ev = correction(oldId!, { name: "Kandidate C001 Corrected" });
      await applyCorrection(ev);

      const old = await cert(oldId!);
      const [fresh] = await rows<Record<string, unknown>>(db, `SELECT * FROM certificates WHERE replaces_id=$1`, [oldId]);
      expect(old).toMatchObject({ status: "REPLACED", replaced_by_id: fresh!.id, aggregate_version: 2, holder_name: "Candidate C001" });
      expect(fresh).toMatchObject({
        status: "VALID",
        holder_name: "Kandidate C001 Corrected",
        correction_id: ev.payload.correctionId,
        candidate_id: before.candidate_id,
        course_id: before.course_id,
        phone: before.phone,
        aggregate_version: 1,
      });
      expect(fresh!.certificate_number).not.toBe(before.certificate_number); // A-11: new number
      expect(await count(db, `SELECT count(*) n FROM certificates WHERE candidate_id=$1 AND course_id=$2 AND status='VALID'`, [before.candidate_id, before.course_id])).toBe(1);

      const [replaced] = await events("certificate.replaced", oldId!);
      expect(replaced!.aggregateVersion).toBe(2);
      expect(replaced!.payload).toMatchObject({ certificateId: oldId, status: "REPLACED", number: before.certificate_number, replacedByNumber: fresh!.certificate_number });
      expect(replaced!.correlationId).toBe(ev.correlationId);
      const [issued] = await events("certificate.issued", fresh!.id as string);
      expect(issued!.aggregateVersion).toBe(1);
      expect(issued!.payload).toMatchObject({ status: "VALID", holderName: "Kandidate C001 Corrected", replacesNumber: before.certificate_number });

      const bytes = await readFile(join(pdf.dir, fresh!.pdf_key as string));
      expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");

      expect(await rows(db, `SELECT action, actor_id, reason FROM certificate_audit WHERE certificate_id=$1 ORDER BY id`, [oldId])).toEqual([
        { action: "ISSUED", actor_id: "certificate-service", reason: null },
        { action: "REPLACED", actor_id: STATE_ID, reason: "spelling fixed per Aadhaar" },
      ]);
      expect(await count(db, `SELECT count(*) n FROM certificate_audit WHERE certificate_id=$1 AND action='ISSUED'`, [fresh!.id])).toBe(1);
    });

    it("idempotent by correctionId: re-emitted with a new eventId changes nothing", async () => {
      const [oldId] = await issue(1);
      const ev = correction(oldId!, { name: "Once Only" });
      await applyCorrection(ev);
      await applyCorrection({ ...ev, eventId: randomUUID() });
      expect(await count(db, `SELECT count(*) n FROM certificates WHERE replaces_id=$1`, [oldId])).toBe(1);
      expect(await events("certificate.replaced", oldId!)).toHaveLength(1);
    });

    it("all or nothing: if the new PDF cannot be produced, the old certificate stays VALID and no event goes out", async () => {
      const [oldId] = await issue(1);
      const broken = buildHandlers({
        renderQueue: "unused.render",
        store: { put: async () => { throw new Error("volume full"); }, open: async () => null },
        verifyBaseUrl: VERIFY,
      });
      const ev = correction(oldId!, { name: "Never Lands" });
      await expect(db.db.transaction((tx) => broken["correction.approved"]!(tx, ev, ctx))).rejects.toThrow(/volume full/);
      expect(await cert(oldId!)).toMatchObject({ status: "VALID", replaced_by_id: null });
      expect(await count(db, `SELECT count(*) n FROM certificates WHERE replaces_id=$1`, [oldId])).toBe(0);
      expect(await events("certificate.replaced", oldId!)).toHaveLength(0);
    });

    it("A-18: correcting a cancelled certificate issues a new one; the old stays CANCELLED", async () => {
      const [oldId] = await issue(1);
      expect((await cancel(oldId!, { reason: "wrongly cancelled" })).status).toBe(200);
      await applyCorrection(correction(oldId!, { name: "Reinstated Holder" }));
      expect(await cert(oldId!)).toMatchObject({ status: "CANCELLED" });
      const [fresh] = await rows<Record<string, unknown>>(db, `SELECT * FROM certificates WHERE replaces_id=$1`, [oldId]);
      expect(fresh).toMatchObject({ status: "VALID", holder_name: "Reinstated Holder" });
      expect(await events("certificate.replaced", oldId!)).toHaveLength(0);
    });

    it("A-10: only holder details can change", async () => {
      const [oldId] = await issue(1);
      await expect(applyCorrection(correction(oldId!, { attendancePct: 99 }))).rejects.toThrow();
      expect(await cert(oldId!)).toMatchObject({ status: "VALID" });
    });
  });
});
