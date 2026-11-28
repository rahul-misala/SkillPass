import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEvent } from "@skillpass/shared";
import { bearer, csv, csvRow, decide, enabled, q, setup, stageOf, submittedBatch, type TestEnv } from "./support/harness.js";

describe.skipIf(!enabled)("state final approval and override (FR-15, NN-04)", () => {
  let env: TestEnv;
  const toState = async (body?: string) => {
    const b = await submittedBatch(env, body);
    await decide(env, b, "off1", "APPROVE");
    await decide(env, b, "off2", "APPROVE");
    return b;
  };
  const override = async (b: string, who: "state" | "off1" | "quality", body: object) =>
    request(env.app).post(`/batches/${b}/overrides`).set(await bearer(env, who)).send(body);
  const approvedEvent = async (b: string) => {
    const rows = await q(env, `SELECT envelope FROM outbox WHERE event_type = 'batch.approved' AND aggregate_id = $1`, [b]);
    expect(rows).toHaveLength(1);
    return parseEvent(rows[0]!.envelope) as ReturnType<typeof parseEvent> & { payload: any };
  };

  beforeAll(async () => {
    env = await setup();
  });
  afterAll(() => env?.close());

  it("without an override, an ineligible candidate is not certified", async () => {
    const b = await toState();
    expect((await decide(env, b, "state", "APPROVE")).body.stage).toBe("APPROVED");
    const ev = await approvedEvent(b);
    expect(ev.payload.candidates.map((c: { candidateId: string }) => c.candidateId)).toEqual(["C001", "C003"]);
    expect(ev.payload.candidates[0]).toMatchObject({
      name: "Candidate C001",
      dob: "2000-01-15",
      phone: expect.any(String),
      result: { attendancePct: 90, eligible: true, ruleVersion: 1 },
    });
    expect(ev.payload.candidates[0].override).toBeUndefined();
    expect(ev.payload).toMatchObject({ revision: 1, ruleVersion: 1, centreName: expect.any(String) });
    expect(ev.payload.approvalChain.map((d: { stage: string }) => d.stage)).toEqual(["DISTRICT", "DISTRICT", "STATE"]);
  });

  it("override rules: state office only, STATE_REVIEW only, reason required, ineligible only", async () => {
    const atDistrict = await submittedBatch(env);
    expect((await override(atDistrict, "state", { candidateId: "C002", reason: "medical leave" })).status).toBe(403);

    const b = await toState();
    expect((await override(b, "off1", { candidateId: "C002", reason: "x" })).status).toBe(403);
    expect((await override(b, "quality", { candidateId: "C002", reason: "x" })).status).toBe(403);
    expect((await override(b, "state", { candidateId: "C002" })).status).toBe(400);
    expect((await override(b, "state", { candidateId: "C002", reason: "  " })).status).toBe(400);
    expect((await override(b, "state", { candidateId: "C001", reason: "x" })).status).toBe(409); // already eligible
    expect((await override(b, "state", { candidateId: "C999", reason: "x" })).status).toBe(404);
  });

  it("an overridden candidate is certified and carries the override actor and reason", async () => {
    const b = await toState();
    const ok = await override(b, "state", { candidateId: "C002", reason: "Hospitalised; attendance certified by centre head" });
    expect(ok.status).toBe(201);
    expect((await override(b, "state", { candidateId: "C002", reason: "again" })).status).toBe(409);

    await decide(env, b, "state", "APPROVE");
    const ev = await approvedEvent(b);
    const c002 = ev.payload.candidates.find((c: { candidateId: string }) => c.candidateId === "C002");
    expect(c002).toMatchObject({
      result: { eligible: false, reasons: ["attendance 68% < 75%"] },
      override: { actor: { id: env.userId("state"), role: "STATE_OFFICE" }, reason: "Hospitalised; attendance certified by centre head" },
    });
    expect(ev.payload.candidates).toHaveLength(3);
  });

  it("final approval with nobody certifiable is 409 and records nothing", async () => {
    const b = await toState(csv(csvRow("C001", { att: 10 }), csvRow("C002", { theory: 5 })));
    expect((await decide(env, b, "state", "APPROVE")).status).toBe(409);
    expect(await stageOf(env, b)).toBe("STATE_REVIEW");
    expect(await q(env, `SELECT 1 FROM decisions WHERE batch_id = $1 AND stage = 'STATE'`, [b])).toHaveLength(0);
    expect((await decide(env, b, "state", "REJECT", "no candidate qualifies")).body.stage).toBe("REJECTED");
  });

  it("a batch of more than 50 goes district -> quality -> state (A-02)", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => csvRow(`Q${String(i).padStart(3, "0")}`));
    const b = await submittedBatch(env, csv(...rows));
    await decide(env, b, "off1", "APPROVE");
    await decide(env, b, "off2", "APPROVE");
    expect(await stageOf(env, b)).toBe("QUALITY_REVIEW");
    expect((await decide(env, b, "state", "APPROVE")).status).toBe(403); // not yet
    expect((await decide(env, b, "quality", "APPROVE")).body.stage).toBe("STATE_REVIEW");
    expect((await decide(env, b, "state", "APPROVE")).body.stage).toBe("APPROVED");
    expect((await approvedEvent(b)).payload.candidates).toHaveLength(51);
  });
});
