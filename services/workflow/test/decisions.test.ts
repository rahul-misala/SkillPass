import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assignees,
  bearer,
  decide,
  districtRoles,
  enabled,
  outboxCount,
  q,
  setup,
  stageOf,
  submittedBatch,
  type TestEnv,
} from "./support/harness.js";

// District decisions come from the officers holding the batch's review tasks (M9).
describe.skipIf(!enabled)("decisions", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup();
  });
  afterAll(() => env?.close());

  // Test 4 / NN-01 / A-07
  it("403 for centre user, other district, wrong stage, unassigned officer and same officer twice", async () => {
    const b = await submittedBatch(env);
    const [a, b2, spare] = await districtRoles(env, b);
    expect((await decide(env, b, "centrePune", "APPROVE")).status).toBe(403);
    expect((await decide(env, b, "offNashik", "APPROVE")).status).toBe(403);
    expect((await decide(env, b, "quality", "APPROVE")).status).toBe(403); // wrong stage
    expect((await decide(env, b, "state", "APPROVE")).status).toBe(403); // wrong stage
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(403); // no task

    expect((await decide(env, b, a, "APPROVE")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("DISTRICT_REVIEW"); // one vote is not enough
    expect((await decide(env, b, a, "APPROVE")).status).toBe(403);
    expect((await decide(env, b, a, "REJECT", "changed my mind")).status).toBe(403);

    expect((await decide(env, b, b2, "APPROVE")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("STATE_REVIEW"); // 3 candidates: no quality stage
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(403); // district stage is over
  });

  it("actor comes from the token, never the body; reasons are mandatory for return/reject", async () => {
    const b = await submittedBatch(env);
    const [a, b2] = await districtRoles(env, b);
    expect((await decide(env, b, a, "RETURN")).status).toBe(400);
    expect((await decide(env, b, a, "REJECT", "   ")).status).toBe(400);
    expect((await decide(env, b, a, "APPROVE", undefined, { actorId: env.userId(b2) })).status).toBe(201);
    const rows = await q(env, `SELECT actor_id, rule_version FROM decisions WHERE batch_id = $1`, [b]);
    expect(rows).toEqual([{ actor_id: env.userId(a), rule_version: 1 }]);
  });

  // A single pair rarely overlaps in time, so fire many pairs at once to make the race real.
  // Verified: with the FOR UPDATE removed, batches get stuck in DISTRICT_REVIEW and this fails.
  const PAIRS = 15;

  it("two officers approving concurrently move the stage exactly once", async () => {
    const plans: { b: string; who: [string, string] }[] = [];
    for (let i = 0; i < PAIRS; i++) {
      const b = await submittedBatch(env);
      const [a, b2] = await districtRoles(env, b);
      plans.push({ b, who: [a, b2] });
    }
    const res = await Promise.all(
      plans.flatMap(({ b, who }) => who.map((w) => decide(env, b, w as Parameters<typeof decide>[2], "APPROVE"))),
    );
    expect(res.map((r) => r.status)).toEqual(Array(PAIRS * 2).fill(201));
    for (const { b } of plans) {
      expect(await stageOf(env, b)).toBe("STATE_REVIEW");
      expect(await outboxCount(env, "batch.stage_changed", b)).toBe(1);
      const [batch] = await q(env, `SELECT version FROM batches WHERE id = $1`, [b]);
      expect(batch!.version).toBe(2); // submit + one transition
    }
  });

  it("the same officer approving twice concurrently records one decision", async () => {
    const plans: { b: string; a: Parameters<typeof decide>[2] }[] = [];
    for (let i = 0; i < PAIRS; i++) {
      const b = await submittedBatch(env);
      plans.push({ b, a: (await districtRoles(env, b))[0] });
    }
    const res = await Promise.all(plans.flatMap(({ b, a }) => [decide(env, b, a, "APPROVE"), decide(env, b, a, "APPROVE")]));
    expect(res.filter((r) => r.status === 201)).toHaveLength(PAIRS);
    expect(res.filter((r) => r.status === 403)).toHaveLength(PAIRS);
    for (const { b } of plans) expect(await q(env, `SELECT 1 FROM decisions WHERE batch_id = $1`, [b])).toHaveLength(1);
  });

  it("reject needs two officers; a split vote opens a tie-break task for the third", async () => {
    const rejected = await submittedBatch(env);
    const [r1, r2] = await districtRoles(env, rejected);
    await decide(env, rejected, r1, "REJECT", "forged attendance sheets");
    expect(await stageOf(env, rejected)).toBe("DISTRICT_REVIEW");
    await decide(env, rejected, r2, "REJECT", "confirmed forgery");
    expect(await stageOf(env, rejected)).toBe("REJECTED");
    expect(await outboxCount(env, "batch.rejected", rejected)).toBe(1);
    expect(await assignees(env, rejected)).toEqual([]); // open tasks closed

    const split = await submittedBatch(env);
    const [a, b2, spare] = await districtRoles(env, split);
    await decide(env, split, a, "APPROVE");
    await decide(env, split, b2, "REJECT", "not convinced");
    expect(await stageOf(env, split)).toBe("DISTRICT_REVIEW");
    expect(await assignees(env, split)).toEqual([spare]); // tie-break task
    await decide(env, split, spare, "APPROVE");
    expect(await stageOf(env, split)).toBe("STATE_REVIEW");
  });

  // FR-08: send back, fix, resubmit as a new revision.
  it("one officer returns; the centre fixes a row and resubmits as revision 2", async () => {
    const b = await submittedBatch(env);
    const [a, b2] = await districtRoles(env, b);
    await decide(env, b, a, "APPROVE");
    expect((await decide(env, b, b2, "RETURN", "C002 attendance looks wrong")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("RETURNED");
    expect(await outboxCount(env, "batch.returned", b)).toBe(1);

    const fix = await request(env.app)
      .patch(`/batches/${b}/candidates/C002`)
      .set(await bearer(env, "centrePune"))
      .send({ attendancePct: 81 });
    expect(fix.status).toBe(200);
    const sub = await request(env.app).post(`/batches/${b}/submit`).set(await bearer(env, "centrePune"));
    expect(sub.body).toMatchObject({ stage: "DISTRICT_REVIEW", currentRevision: 2 });

    const revs = await q(env, `SELECT revision, eligible_count FROM batch_revisions WHERE batch_id = $1 ORDER BY revision`, [b]);
    expect(revs).toEqual([
      { revision: 1, eligible_count: 2 },
      { revision: 2, eligible_count: 3 },
    ]);
    // Revision 1 votes do not count for revision 2: its new assignees vote afresh.
    const [n1] = await districtRoles(env, b);
    expect((await decide(env, b, n1, "APPROVE")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("DISTRICT_REVIEW");
  });

  it("the queue lists my open tasks, minus what I already decided", async () => {
    const b = await submittedBatch(env);
    const [a, b2, spare] = await districtRoles(env, b);
    const ids = async (who: Parameters<typeof decide>[2]) =>
      ((await request(env.app).get("/queue").set(await bearer(env, who))).body as { batchId: string }[]).map((x) => x.batchId);
    await decide(env, b, a, "APPROVE");
    expect(await ids(a)).not.toContain(b);
    expect(await ids(b2)).toContain(b);
    expect(await ids(spare)).not.toContain(b);
    expect(await ids("offNashik")).not.toContain(b);
  });
});
