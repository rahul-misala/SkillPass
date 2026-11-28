import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyToken } from "@skillpass/shared";
import { enabled, JWT_SECRET, PASSWORD, q, setup, type TestEnv } from "./support/harness.js";

describe.skipIf(!enabled)("login and course rules", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup();
  });
  afterAll(() => env?.close());

  it("login returns a JWT carrying role and scope; wrong password is 401", async () => {
    const ok = await request(env.app).post("/auth/login").send({ email: "Officer1.Pune@skillpass.demo", password: PASSWORD });
    expect(ok.status).toBe(200);
    const claims = await verifyToken(ok.body.token, JWT_SECRET);
    expect(claims).toMatchObject({ sub: env.userId("off1"), role: "DISTRICT_OFFICER" });
    expect(claims.districtId).toBeTruthy();
    expect(ok.body.expiresIn).toBe(900);

    const bad = await request(env.app).post("/auth/login").send({ email: "officer1.pune@skillpass.demo", password: "nope-nope" });
    expect(bad.status).toBe(401);
    const unknown = await request(env.app).post("/auth/login").send({ email: "who@x.demo", password: PASSWORD });
    expect(unknown.status).toBe(401);
  });

  it("only the state office publishes rules; each change is a new immutable version", async () => {
    const path = `/courses/${env.courseId}/rules`;
    const def = { minAttendancePct: 80, minTheoryMarks: 40, practical: { minMarks: 50 } };

    const denied = await request(env.app).post(path).set("authorization", `Bearer ${await env.token("off1")}`).send({ definition: def, reason: "x" });
    expect(denied.status).toBe(403);
    const noReason = await request(env.app).post(path).set("authorization", `Bearer ${await env.token("state")}`).send({ definition: def });
    expect(noReason.status).toBe(400);

    const v2 = await request(env.app).post(path).set("authorization", `Bearer ${await env.token("state")}`).send({ definition: def, reason: "Raise attendance to 80%" });
    expect(v2.status).toBe(201);
    expect(v2.body).toMatchObject({ version: 2, definition: def, authorId: env.userId("state") });

    const list = await request(env.app).get(path).set("authorization", `Bearer ${await env.token("centrePune")}`);
    expect(list.body.map((r: { version: number }) => r.version)).toEqual([2, 1]);
    const v1 = await request(env.app).get(`${path}/1`).set("authorization", `Bearer ${await env.token("centrePune")}`);
    expect(v1.body.definition.minAttendancePct).toBe(75); // old version untouched

    const events = await q(env, `SELECT envelope FROM outbox WHERE event_type = 'rule.version_published'`);
    expect(events).toHaveLength(1);
    expect(events[0]!.envelope).toMatchObject({ payload: { version: 2, reason: "Raise attendance to 80%" } });
  });

  it("concurrent publishes get distinct versions", async () => {
    const path = `/courses/${env.courseId}/rules`;
    const token = await env.token("state");
    const def = { minAttendancePct: 70, minTheoryMarks: 40 };
    const res = await Promise.all(
      [1, 2, 3].map(() => request(env.app).post(path).set("authorization", `Bearer ${token}`).send({ definition: def, reason: "r" })),
    );
    expect(res.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(res.map((r) => r.body.version).sort()).toEqual([3, 4, 5]);
  });
});
