import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csv, csvRow, enabled, HEADER, q, setup, type TestEnv } from "./support/harness.js";

// Moment 1 / FR-05: all-or-nothing upload with a complete row/column error report.
describe.skipIf(!enabled)("CSV upload (M1)", () => {
  let env: TestEnv;
  let batchId: string;
  const put = async (body: string, who: "centrePune" | "centreNashik" | "off1" = "centrePune") =>
    request(env.app)
      .put(`/batches/${batchId}/candidates`)
      .set("authorization", `Bearer ${await env.token(who)}`)
      .set("content-type", "text/csv")
      .send(body);
  const saved = async () => (await q(env, `SELECT candidate_id FROM batch_candidates WHERE batch_id = $1 ORDER BY 1`, [batchId])).map((r) => r.candidate_id);

  beforeAll(async () => {
    env = await setup();
    const res = await request(env.app)
      .post("/batches")
      .set("authorization", `Bearer ${await env.token("centrePune")}`)
      .send({ courseId: env.courseId });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ stage: "DRAFT", currentRevision: 0 });
    batchId = res.body.id;
  });
  afterAll(() => env?.close());

  it("saves a valid file", async () => {
    const res = await put(csv(csvRow("C001"), csvRow("C002"), csvRow("C003", { practical: "" })));
    expect(res.status).toBe(200);
    expect(res.body.rows).toBe(3);
    expect(await saved()).toEqual(["C001", "C002", "C003"]);
  });

  it("bad rows -> 422 with every row/column error and zero rows saved", async () => {
    const body = [
      HEADER,
      csvRow("C010"), // row 2: valid
      "C011,Asha,2000-01-15,+919800000011,abc,70,80", // row 3: attendance not a number
      "C012,,2000-01-15,+919800000012,90,70,80", // row 4: name missing
      "C013,Ravi,2000-02-30,12,90,170,80", // row 5: bad dob, bad phone, theory out of range
      "C010,Dup,2000-01-15,+919800000010,90,70,80", // row 6: duplicate id
    ].join("\n");
    const res = await put(body);
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 3, column: "attendance_pct" }),
        expect.objectContaining({ row: 4, column: "name" }),
        expect.objectContaining({ row: 5, column: "dob" }),
        expect.objectContaining({ row: 5, column: "phone" }),
        expect.objectContaining({ row: 5, column: "theory_marks" }),
        expect.objectContaining({ row: 6, column: "candidate_id" }),
      ]),
    );
    expect(res.body.errors).toHaveLength(6);
    expect(await saved()).toEqual(["C001", "C002", "C003"]); // previous upload untouched
  });

  it("missing required column is reported against the header row", async () => {
    const res = await put("candidate_id,name,dob,phone,attendance_pct\nC020,A,2000-01-15,+919800000020,90");
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([expect.objectContaining({ row: 1, column: "theory_marks" })]);
  });

  it("only the batch's own centre can upload", async () => {
    expect((await put(csv(csvRow("C030")), "centreNashik")).status).toBe(403);
    expect((await put(csv(csvRow("C030")), "off1")).status).toBe(403);
    expect(await saved()).toEqual(["C001", "C002", "C003"]);
  });

  it("other centres cannot read the batch", async () => {
    const res = await request(env.app).get(`/batches/${batchId}`).set("authorization", `Bearer ${await env.token("centreNashik")}`);
    expect(res.status).toBe(403);
  });
});
