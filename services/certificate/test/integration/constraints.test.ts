import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbEnabled, freshDb, rows } from "./helpers.js";

/** NN-02, NN-03, NN-04 and the lifecycle are enforced by the database itself (README 1.3). */
describe.skipIf(!dbEnabled)("certificate DB constraints", () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let seq = 0;
  const num = () => `SP-AAAA-${String(++seq).padStart(4, "0")}-ZZ`;

  async function insert(o: Record<string, unknown> = {}) {
    const id = randomUUID();
    const v = {
      id,
      certificate_number: num(),
      batch_id: "b1",
      candidate_id: `cand-${randomUUID().slice(0, 6)}`,
      course_id: "course-1",
      status: "PENDING",
      issued_at: null,
      eligible: true,
      override_actor_id: null,
      override_reason: null,
      ...o,
    };
    await rows(
      db,
      `INSERT INTO certificates (id, certificate_number, batch_id, candidate_id, course_id, holder_name, dob, phone,
         centre_id, centre_name, rule_version, eligible, override_actor_id, override_reason, status, aggregate_version,
         pdf_key, issued_at, correlation_id)
       VALUES ($1,$2,$3,$4,$5,'Asha','2000-01-01','+919800000001','c1','Centre',1,$6,$7,$8,$9,1,$10,$11,'corr')`,
      [v.id, v.certificate_number, v.batch_id, v.candidate_id, v.course_id, v.eligible, v.override_actor_id,
        v.override_reason, v.status, `certificates/${v.id}.pdf`, v.issued_at],
    );
    return v;
  }
  const valid = (o: Record<string, unknown> = {}) => insert({ status: "VALID", issued_at: new Date(), ...o });

  beforeAll(async () => {
    db = await freshDb("constraints");
  });
  afterAll(() => db?.drop());

  it("NN-02: a second VALID certificate for the same candidate and course is rejected", async () => {
    const first = await valid({ batch_id: "b-nn02-1" });
    await expect(valid({ batch_id: "b-nn02-2", candidate_id: first.candidate_id })).rejects.toMatchObject({
      code: "23505",
      constraint: "certificates_one_valid_per_candidate_course",
    });
    // Another course, or a non-VALID row, is fine.
    await valid({ batch_id: "b-nn02-3", candidate_id: first.candidate_id, course_id: "course-2" });
    await insert({ batch_id: "b-nn02-4", candidate_id: first.candidate_id });
  });

  it("NN-02: promoting a PENDING row to VALID while another is VALID is rejected", async () => {
    const first = await valid({ batch_id: "b-p1" });
    const pending = await insert({ batch_id: "b-p2", candidate_id: first.candidate_id });
    await expect(
      rows(db, `UPDATE certificates SET status='VALID', issued_at=now(), aggregate_version=2 WHERE id=$1`, [pending.id]),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("a cancelled certificate does not block a new VALID one", async () => {
    const first = await valid({ batch_id: "b-c1" });
    await rows(
      db,
      `UPDATE certificates SET status='CANCELLED', cancel_reason='fraud', cancelled_by='s1', cancelled_at=now(), aggregate_version=2 WHERE id=$1`,
      [first.id],
    );
    await valid({ batch_id: "b-c2", candidate_id: first.candidate_id });
  });

  it("NN-03: two certificates cannot share a number", async () => {
    const a = await insert();
    await expect(insert({ certificate_number: a.certificate_number })).rejects.toMatchObject({
      code: "23505",
      constraint: "certificates_certificate_number_unique",
    });
  });

  it("numbers must be in the random SP-XXXX-XXXX-XX format", async () => {
    await expect(insert({ certificate_number: "SP-2026-000001" })).rejects.toMatchObject({ code: "23514" });
  });

  it("moment 4: one issuance per (batch, candidate)", async () => {
    const a = await insert({ batch_id: "b-m4" });
    await expect(insert({ batch_id: "b-m4", candidate_id: a.candidate_id })).rejects.toMatchObject({
      code: "23505",
      constraint: "certificates_issuance_key",
    });
  });

  it("NN-04: ineligible without a recorded override (actor and reason) is rejected", async () => {
    await expect(insert({ eligible: false })).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ eligible: false, override_actor_id: "s1" })).rejects.toMatchObject({ code: "23514" });
    await expect(insert({ eligible: false, override_actor_id: "s1", override_reason: "" })).rejects.toMatchObject({ code: "23514" });
    await insert({ eligible: false, override_actor_id: "s1", override_reason: "medical leave" });
  });

  it("cancelling requires a reason, actor and time", async () => {
    const c = await valid();
    await expect(
      rows(db, `UPDATE certificates SET status='CANCELLED', cancelled_by='s1', cancelled_at=now(), aggregate_version=2 WHERE id=$1`, [c.id]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("REPLACED requires a pointer to the replacement", async () => {
    const c = await valid();
    await expect(
      rows(db, `UPDATE certificates SET status='REPLACED', aggregate_version=2 WHERE id=$1`, [c.id]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("A-18: lifecycle is one-way and final; versions must increase", async () => {
    const c = await valid();
    await expect(rows(db, `UPDATE certificates SET status='PENDING', issued_at=NULL, aggregate_version=9 WHERE id=$1`, [c.id])).rejects.toThrow(
      /illegal certificate transition/,
    );
    await expect(
      rows(db, `UPDATE certificates SET status='CANCELLED', cancel_reason='x', cancelled_by='s1', cancelled_at=now() WHERE id=$1`, [c.id]),
    ).rejects.toThrow(/aggregate_version must increase/);
    await rows(
      db,
      `UPDATE certificates SET status='CANCELLED', cancel_reason='x', cancelled_by='s1', cancelled_at=now(), aggregate_version=2 WHERE id=$1`,
      [c.id],
    );
    await expect(rows(db, `UPDATE certificates SET status='VALID', aggregate_version=3 WHERE id=$1`, [c.id])).rejects.toThrow(
      /illegal certificate transition/,
    );
    await expect(rows(db, `UPDATE certificates SET holder_name='Other' WHERE id=$1`, [c.id])).rejects.toThrow(/final/);
  });

  it("identity columns are immutable and certificates cannot be deleted", async () => {
    const c = await insert();
    await expect(rows(db, `UPDATE certificates SET certificate_number='SP-BBBB-BBBB-BB' WHERE id=$1`, [c.id])).rejects.toThrow(/immutable/);
    await expect(rows(db, `DELETE FROM certificates WHERE id=$1`, [c.id])).rejects.toThrow(/cannot be deleted/);
    await expect(rows(db, `TRUNCATE certificates CASCADE`)).rejects.toThrow();
  });

  it("FR-28: the audit trail is append-only", async () => {
    const c = await insert();
    await rows(
      db,
      `INSERT INTO certificate_audit (certificate_id, action, actor_id, actor_role, correlation_id) VALUES ($1,'ISSUED','system','SYSTEM','corr')`,
      [c.id],
    );
    await expect(rows(db, `UPDATE certificate_audit SET reason='x'`)).rejects.toThrow(/append-only/);
    await expect(rows(db, `DELETE FROM certificate_audit`)).rejects.toThrow(/append-only/);
    await expect(rows(db, `TRUNCATE certificate_audit`)).rejects.toThrow(/append-only/);
  });

  it("issuance_batches: issued_count cannot pass expected; completed iff full", async () => {
    await rows(db, `INSERT INTO issuance_batches (batch_id, revision, course_id, expected_count, correlation_id) VALUES ('ib1',1,'c',2,'corr')`);
    await expect(rows(db, `UPDATE issuance_batches SET issued_count=3 WHERE batch_id='ib1'`)).rejects.toMatchObject({ code: "23514" });
    await expect(rows(db, `UPDATE issuance_batches SET issued_count=2 WHERE batch_id='ib1'`)).rejects.toMatchObject({ code: "23514" });
    await rows(db, `UPDATE issuance_batches SET issued_count=2, completed_at=now() WHERE batch_id='ib1'`);
  });
});
