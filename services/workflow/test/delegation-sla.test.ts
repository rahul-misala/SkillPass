import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSlaOnce } from "../src/tasks/sla.js";
import {
  assignees,
  bearer,
  csv,
  csvRow,
  decide,
  districtRoles,
  enabled,
  log,
  q,
  setup,
  stageOf,
  submittedBatch,
  type TestEnv,
  type Who,
} from "./support/harness.js";

// Moment 9 / FR-11, FR-13, FR-14, NN-01, A-04, A-05, A-06.
// SLA comes from config: this file runs with a 4-second SLA per stage and waits real time.
const SLA_SECONDS = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SLOW = 20_000;

describe.skipIf(!enabled)("tasks, delegation and SLA (M9)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup({ sla: { DISTRICT: SLA_SECONDS, QUALITY: SLA_SECONDS, STATE: SLA_SECONDS } });
  });
  afterAll(() => env?.close());

  const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
  const delegate = async (from: Who, to: Who, validTo = inMs(86_400_000)) =>
    request(env.app).post("/delegations").set(await bearer(env, from)).send({ toOfficerId: env.userId(to), validTo });
  const revoke = async (who: Who, id: string) => request(env.app).post(`/delegations/${id}/revoke`).set(await bearer(env, who));
  const taskOf = async (batchId: string, who: Who) =>
    (await q<{ id: string }>(env, `SELECT id FROM review_tasks WHERE batch_id = $1 AND assignee_id = $2 AND status = 'OPEN'`, [batchId, env.userId(who)]))[0]!.id;
  const tasksOf = async (batchId: string) => (await q<{ id: string }>(env, `SELECT id FROM review_tasks WHERE batch_id = $1`, [batchId])).map((r) => r.id);
  const events = (type: string, field: string, values: string[]) =>
    q<{ envelope: { payload: Record<string, unknown> } }>(
      env,
      `SELECT envelope FROM outbox WHERE event_type = $1 AND envelope->'payload'->>$2 = ANY($3)`,
      [type, field, values],
    );
  const queue = async (who: Who) => (await request(env.app).get("/queue").set(await bearer(env, who))).body as { batchId: string; onBehalfOf: string | null }[];
  const reassign = async (who: Who, taskId: string, to: Who) =>
    request(env.app).post(`/tasks/${taskId}/reassign`).set(await bearer(env, who)).send({ toUserId: env.userId(to) });
  const stuckIds = async () => ((await request(env.app).get("/tasks/stuck").set(await bearer(env, "state"))).body as { id: string; batchId: string }[]);
  const sla = () => runSlaOnce(env.dbh.db, log);
  const openLoad = async () =>
    Object.fromEntries(
      (await q<{ assignee_id: string; n: string }>(env, `SELECT assignee_id, count(*) AS n FROM review_tasks WHERE status = 'OPEN' AND assignee_id IS NOT NULL GROUP BY 1`)).map(
        (r) => [env.who(r.assignee_id), Number(r.n)],
      ),
    );

  it("tasks go to the least-loaded officers; an officer who is away gets none", async () => {
    for (let i = 0; i < 3; i++) await submittedBatch(env);
    expect(await openLoad()).toEqual({ off1: 2, off2: 2, off3: 2 }); // 6 tasks spread evenly

    const away = await delegate("off3", "off1");
    const b = await submittedBatch(env);
    expect(await assignees(env, b)).toEqual(["off1", "off2"]);
    expect(await events("task.assigned", "batchId", [b])).toHaveLength(2);
    await revoke("off3", away.body.id);
  });

  it("only assignees can decide; the queue shows my tasks", async () => {
    const b = await submittedBatch(env);
    const [a, , spare] = await districtRoles(env, b);
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(403);
    expect((await queue(spare)).map((t) => t.batchId)).not.toContain(b);
    expect((await queue(a)).map((t) => t.batchId)).toContain(b);
  });

  // Test 1 (NN-01)
  it("a delegate acts on behalf of the officer within the window", async () => {
    const b = await submittedBatch(env);
    const [a, b2, spare] = await districtRoles(env, b);
    const d = await delegate(a, spare);
    expect(d.status).toBe(201);
    expect(await events("delegation.started", "delegationId", [d.body.id])).toHaveLength(1);
    expect(await queue(spare)).toContainEqual(expect.objectContaining({ batchId: b, onBehalfOf: env.userId(a) }));

    expect((await decide(env, b, spare, "APPROVE")).status).toBe(201);
    const [row] = await q(env, `SELECT actor_id, on_behalf_of FROM decisions WHERE batch_id = $1`, [b]);
    expect(row).toEqual({ actor_id: env.userId(spare), on_behalf_of: env.userId(a) });
    expect((await decide(env, b, a, "APPROVE")).status).toBe(403); // a's vote is already cast
    expect((await decide(env, b, b2, "APPROVE")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("STATE_REVIEW");
    expect((await revoke(a, d.body.id)).status).toBe(200);
  });

  // Test 1 (NN-01)
  it("after revoke, or once the window has passed, the delegate gets 403", async () => {
    const b = await submittedBatch(env);
    const [a, , spare] = await districtRoles(env, b);
    const d1 = await delegate(a, spare);
    expect((await revoke(a, d1.body.id)).status).toBe(200);
    expect(await events("delegation.ended", "delegationId", [d1.body.id])).toHaveLength(1);
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(403);

    const d2 = await delegate(a, spare, inMs(1_500));
    expect(d2.status).toBe(201);
    await sleep(1_800);
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(403); // the database clock decides
    await sla();
    expect(await events("delegation.ended", "delegationId", [d2.body.id])).toHaveLength(1);
  }, SLOW);

  it("delegation rules: same district and role, not self, no overlap, no chains", async () => {
    expect((await delegate("off1", "offNashik")).status).toBe(400);
    expect((await delegate("off1", "off1")).status).toBe(400);
    expect((await delegate("centrePune", "off1")).status).toBe(403);
    const ok = await delegate("off1", "off2");
    expect(ok.status).toBe(201);
    expect((await delegate("off1", "off3")).status).toBe(409); // overlaps off1's live delegation
    expect((await delegate("off2", "off3")).status).toBe(409); // off2 is a delegate: no chains
    expect((await delegate("off3", "off1")).status).toBe(409); // off1 is away
    expect((await revoke("off2", ok.body.id)).status).toBe(403); // only the delegating officer or state
    expect((await revoke("state", ok.body.id)).status).toBe(200);
  });

  // Test 2 (A-06)
  it("an officer and their own delegate never count as two approvals", async () => {
    const b = await submittedBatch(env);
    const [a, b2] = await districtRoles(env, b);
    const d = await delegate(a, b2);
    expect((await decide(env, b, b2, "APPROVE")).status).toBe(201); // b2's own task
    expect((await decide(env, b, b2, "APPROVE")).status).toBe(403); // a's task, same person casting
    expect(await stageOf(env, b)).toBe("DISTRICT_REVIEW");
    await revoke(a, d.body.id);

    // And the other way round: the delegate votes for a, then a cannot vote again.
    const c = await submittedBatch(env);
    const [x, , spare] = await districtRoles(env, c);
    const d2 = await delegate(x, spare);
    expect((await decide(env, c, spare, "APPROVE")).status).toBe(201);
    await revoke(x, d2.body.id);
    expect((await decide(env, c, x, "APPROVE")).status).toBe(403);
    expect(await q(env, `SELECT 1 FROM decisions WHERE batch_id = $1`, [c])).toHaveLength(1);
  });

  // Test 3
  it("past 75% of the SLA a task moves to the least-loaded available officer", async () => {
    const b = await submittedBatch(env);
    const [a, b2, spare] = await districtRoles(env, b);
    await sleep(SLA_SECONDS * 1000 * 0.75 + 300);
    await sla();
    // Both tasks are past 75%; only one officer is free, so exactly one moves.
    const moved = await events("task.reassigned", "taskId", await tasksOf(b));
    expect(moved).toHaveLength(1);
    expect(moved[0]!.envelope.payload).toMatchObject({ toId: env.userId(spare), cause: "SLA" });
    const from = env.who(moved[0]!.envelope.payload.fromId as string);
    expect([a, b2]).toContain(from);
    expect((await decide(env, b, from, "APPROVE")).status).toBe(403);
    expect((await decide(env, b, spare, "APPROVE")).status).toBe(201);
  }, SLOW);

  // Test 3
  it("past the deadline: the district senior, else the state office; state reassigns", async () => {
    const b = await submittedBatch(env);
    // Make off2 and off3 the assignees so the senior (off1) is free to take one.
    const held = await assignees(env, b);
    if (held.includes("off1")) {
      const free = held.includes("off2") ? "off3" : "off2";
      expect((await reassign("state", await taskOf(b, "off1"), free)).status).toBe(200);
    }
    expect(await assignees(env, b)).toEqual(["off2", "off3"]);
    const ids = await tasksOf(b);

    await sleep(SLA_SECONDS * 1000 + 300);
    await sla();
    const escalated = (await events("task.escalated", "taskId", ids)).map((e) => e.envelope.payload.escalatedTo);
    expect(escalated.sort()).toEqual([env.userId("off1"), "STATE_OFFICE"].sort());
    expect(await assignees(env, b)).toEqual(["off1"]);
    const stuck = (await stuckIds()).find((t) => t.batchId === b)!;
    expect(stuck).toBeDefined();
    expect((await decide(env, b, "off2", "APPROVE")).status).toBe(403);
    expect((await decide(env, b, "off3", "APPROVE")).status).toBe(403);

    expect((await reassign("off1", stuck.id, "off2")).status).toBe(403); // state office only
    expect((await reassign("state", stuck.id, "off1")).status).toBe(409); // off1 already holds one
    expect((await reassign("state", stuck.id, "off2")).status).toBe(200);
    expect((await events("task.reassigned", "taskId", [stuck.id])).map((e) => e.envelope.payload.cause)).toContain("MANUAL");
    expect((await decide(env, b, "off2", "APPROVE")).status).toBe(201);
    expect((await decide(env, b, "off1", "APPROVE")).status).toBe(201);
    expect(await stageOf(env, b)).toBe("STATE_REVIEW");
  }, SLOW);

  // Test 4
  it("schedulers never process the same task: a locked task is skipped, and racing passes escalate once", async () => {
    const b = await submittedBatch(env);
    const [lockedTask, otherTask] = await tasksOf(b);
    await sleep(SLA_SECONDS * 1000 + 300);

    // Another scheduler instance holds lockedTask: this pass must skip it, not wait for it.
    const holder = await env.dbh.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM review_tasks WHERE id = $1 FOR UPDATE", [lockedTask]);
      const pass = await Promise.race([sla().then(() => "done"), sleep(3_000).then(() => "blocked")]);
      expect(pass).toBe("done");
      expect(await events("task.escalated", "taskId", [lockedTask!])).toHaveLength(0);
      expect(await events("task.escalated", "taskId", [otherTask!])).toHaveLength(1);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }

    await Promise.all([sla(), sla(), sla()]);
    expect(await events("task.escalated", "taskId", [lockedTask!])).toHaveLength(1);
  }, SLOW);

  it("a district with one officer sends the second task to the stuck list", async () => {
    const created = await request(env.app).post("/batches").set(await bearer(env, "centreNashik")).send({ courseId: env.courseId });
    const b = created.body.id as string;
    await request(env.app).put(`/batches/${b}/candidates`).set(await bearer(env, "centreNashik")).set("content-type", "text/csv").send(csv(csvRow("N001")));
    await request(env.app).post(`/batches/${b}/submit`).set(await bearer(env, "centreNashik"));
    expect(await assignees(env, b)).toEqual(["offNashik"]);
    expect((await stuckIds()).map((t) => t.batchId)).toContain(b);
    expect((await events("task.escalated", "batchId", [b]))[0]!.envelope.payload).toMatchObject({ escalatedTo: "STATE_OFFICE" });
  });
});
