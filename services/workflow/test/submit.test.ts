import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csv, csvRow, enabled, q, setup, type TestEnv } from "./support/harness.js";

// FR-06/07, A-01: submitting pins the current rule version and freezes eligibility.
describe.skipIf(!enabled)("submit", () => {
  let env: TestEnv;
  let batchId: string;
  const auth = async (who: Parameters<TestEnv["token"]>[0]) => ({ authorization: `Bearer ${await env.token(who)}` });

  beforeAll(async () => {
    env = await setup();
    batchId = (await request(env.app).post("/batches").set(await auth("centrePune")).send({ courseId: env.courseId })).body.id;
  });
  afterAll(() => env?.close());

  it("an empty batch cannot be submitted", async () => {
    expect((await request(env.app).post(`/batches/${batchId}/submit`).set(await auth("centrePune"))).status).toBe(409);
  });

  it("pins rule v1, freezes eligibility with reasons, moves to DISTRICT_REVIEW, writes batch.submitted", async () => {
    await request(env.app)
      .put(`/batches/${batchId}/candidates`)
      .set(await auth("centrePune"))
      .set("content-type", "text/csv")
      .send(csv(csvRow("C001"), csvRow("C002", { att: 68 }), csvRow("C003")));

    expect((await request(env.app).post(`/batches/${batchId}/submit`).set(await auth("centreNashik"))).status).toBe(403);

    const res = await request(env.app).post(`/batches/${batchId}/submit`).set(await auth("centrePune"));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ stage: "DISTRICT_REVIEW", currentRevision: 1 });

    const elig = await request(env.app).get(`/batches/${batchId}/eligibility`).set(await auth("off1"));
    expect(elig.body).toMatchObject({ ruleVersion: 1, pinned: true });
    expect(elig.body.candidates.find((x: { candidateId: string }) => x.candidateId === "C002")).toMatchObject({
      eligible: false,
      reasons: ["attendance 68% < 75%"],
    });

    const [rev] = await q(env, `SELECT rule_version, candidate_count, eligible_count FROM batch_revisions WHERE batch_id = $1`, [batchId]);
    expect(rev).toEqual({ rule_version: 1, candidate_count: 3, eligible_count: 2 });
    const events = await q(env, `SELECT envelope FROM outbox WHERE event_type = 'batch.submitted' AND aggregate_id = $1`, [batchId]);
    expect(events).toHaveLength(1);
    expect(events[0]!.envelope).toMatchObject({ aggregateVersion: 1, payload: { revision: 1, ruleVersion: 1, eligibleCount: 2 } });
  });

  it("a batch under review cannot be edited or resubmitted", async () => {
    const put = await request(env.app)
      .put(`/batches/${batchId}/candidates`)
      .set(await auth("centrePune"))
      .set("content-type", "text/csv")
      .send(csv(csvRow("C009")));
    expect(put.status).toBe(409);
    expect((await request(env.app).post(`/batches/${batchId}/submit`).set(await auth("centrePune"))).status).toBe(409);
  });
});
