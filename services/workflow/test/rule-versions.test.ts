import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approveDistrict, bearer, csv, csvRow, decide, districtRoles, enabled, q, setup, submittedBatch, type TestEnv } from "./support/harness.js";

// Moment 2 / FR-02, FR-03, A-01: raising the pass mark never re-judges a batch already submitted.
describe.skipIf(!enabled)("rule change mid-flight (M2)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup();
  });
  afterAll(() => env?.close());

  const rows = () => csv(csvRow("C001"), csvRow("C002", { att: 78 }));
  const ruleVersions = async (b: string) =>
    (await q(env, `SELECT DISTINCT rule_version FROM decisions WHERE batch_id = $1`, [b])).map((r) => r.rule_version);

  it("decided and in-flight batches keep v1; a new batch uses v2; every decision stores its version", async () => {
    // Batch A: decided entirely under v1.
    const a = await submittedBatch(env, rows());
    await approveDistrict(env, a);
    await decide(env, a, "state", "APPROVE");

    // Batch C: submitted under v1, still in review when the rule changes.
    const c = await submittedBatch(env, rows());
    const [c1, c2] = await districtRoles(env, c);
    await decide(env, c, c1, "APPROVE");

    const v2 = await request(env.app)
      .post(`/courses/${env.courseId}/rules`)
      .set(await bearer(env, "state"))
      .send({ definition: { minAttendancePct: 80, minTheoryMarks: 40, practical: { minMarks: 50 } }, reason: "Raise attendance to 80%" });
    expect(v2.body.version).toBe(2);

    // Batch B: submitted after the change.
    const b = await submittedBatch(env, rows());
    await decide(env, c, c2, "APPROVE");
    await approveDistrict(env, b);

    const elig = async (id: string) => (await request(env.app).get(`/batches/${id}/eligibility`).set(await bearer(env, "state"))).body;
    expect((await elig(a)).ruleVersion).toBe(1);
    expect((await elig(c)).ruleVersion).toBe(1);
    expect((await elig(c)).candidates.find((x: { candidateId: string }) => x.candidateId === "C002").eligible).toBe(true);
    expect((await elig(b)).ruleVersion).toBe(2);
    expect((await elig(b)).candidates.find((x: { candidateId: string }) => x.candidateId === "C002")).toMatchObject({
      eligible: false,
      reasons: ["attendance 78% < 80%"],
    });

    expect(await ruleVersions(a)).toEqual([1]);
    expect(await ruleVersions(c)).toEqual([1]); // decided after v2, judged by v1
    expect(await ruleVersions(b)).toEqual([2]);
    const nulls = await q(env, `SELECT 1 FROM decisions WHERE rule_version IS NULL`);
    expect(nulls).toHaveLength(0);
  });

  it("a returned batch is re-judged against the rule current at resubmission (A-01)", async () => {
    const r = await submittedBatch(env, rows()); // now pinned to v2
    await decide(env, r, (await districtRoles(env, r))[0], "RETURN", "check C002");
    await request(env.app)
      .post(`/courses/${env.courseId}/rules`)
      .set(await bearer(env, "state"))
      .send({ definition: { minAttendancePct: 70, minTheoryMarks: 40 }, reason: "Relax for monsoon term" });
    await request(env.app).post(`/batches/${r}/submit`).set(await bearer(env, "centrePune"));
    const revs = await q(env, `SELECT revision, rule_version FROM batch_revisions WHERE batch_id = $1 ORDER BY revision`, [r]);
    expect(revs).toEqual([
      { revision: 1, rule_version: 2 },
      { revision: 2, rule_version: 3 },
    ]);
  });
});
