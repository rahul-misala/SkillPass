import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Moment 6 / NN-06, end to end against the Compose stack (README 9, "End to end" layer):
 *   approve with RabbitMQ stopped -> batch.approved waits in workflow's outbox, unpublished
 *   -> RabbitMQ back -> the relay publishes it -> certificate issues the batch.
 * Meanwhile verification still answers (NN-10).
 *
 * Run:  docker compose up -d --build   then   E2E=1 npm run test:e2e
 * It stops and starts the shared rabbitmq container; don't run it alongside other integration suites.
 * Postgres is read only as an observer (outbox row, certificate rows); services are driven over HTTP.
 */
const E2E = process.env.E2E === "1";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = process.env.E2E_WORKFLOW_URL ?? "http://localhost:4001";
const VERIFY = process.env.E2E_VERIFICATION_URL ?? "http://localhost:4004";
const PG = process.env.E2E_PG_URL ?? "postgres://postgres:postgres@localhost:5432";
const PASSWORD = process.env.DEMO_USER_PASSWORD ?? "demo1234";

const compose = (args: string) => execSync(`docker compose ${args}`, { cwd: ROOT, stdio: "pipe" }).toString();
const brokerHealth = () => compose("ps rabbitmq --format {{.Health}}").trim();

async function waitFor<T>(what: string, f: () => Promise<T | undefined | false>, timeoutMs = 90_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Docker Desktop's port proxy can reset pooled keep-alive sockets while `compose stop` reshapes the
 * network, so retry on a network error (never on an HTTP status). Callers check the outcome in the
 * database, so a retried request that had in fact landed is still caught.
 */
async function fetchRetry(url: string, init?: RequestInit, tries = 4): Promise<Response> {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (i >= tries) throw new Error(`${init?.method ?? "GET"} ${url}: ${(err as Error).message} after ${tries} tries`);
      await new Promise((r) => setTimeout(r, 500 * i));
    }
  }
}

async function call(method: string, path: string, token?: string, body?: unknown, contentType = "application/json") {
  const res = await fetchRetry(`${WORKFLOW}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": contentType } : {}) },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

const login = async (email: string) => {
  const r = await call("POST", "/auth/login", undefined, { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status}`);
  return r.body.token as string;
};

describe.skipIf(!E2E)("moment 6 / NN-06: approval while RabbitMQ is down is published on restart and issued", () => {
  let wf: pg.Client;
  let cert: pg.Client;
  let batchId: string;
  const tag = randomUUID().slice(0, 6).toUpperCase();

  beforeAll(async () => {
    wf = new pg.Client({ connectionString: `${PG}/workflow_db` });
    cert = new pg.Client({ connectionString: `${PG}/certificate_db` });
    await wf.connect();
    await cert.connect();
    expect(brokerHealth()).toBe("healthy");
  }, 30_000);

  afterAll(async () => {
    // Never leave the shared stack without its broker.
    compose("start rabbitmq");
    await waitFor("rabbitmq healthy", async () => brokerHealth() === "healthy", 120_000).catch(() => undefined);
    await wf?.end();
    await cert?.end();
  }, 150_000);

  it("drives a Pune batch to STATE_REVIEW over HTTP", async () => {
    const [course] = (await wf.query(`SELECT id FROM courses WHERE code = 'ELEC-101'`)).rows;
    const centre = await login("centre.pune@skillpass.demo");
    const created = await call("POST", "/batches", centre, { courseId: course.id });
    expect(created.status).toBe(201);
    batchId = created.body.id as string;

    const rows = ["candidate_id,name,dob,phone,attendance_pct,theory_marks,practical_marks"];
    for (let i = 1; i <= 3; i++) rows.push(`M6${tag}${i},Moment Six ${i},2000-01-15,+91980006${String(i).padStart(4, "0")},90,70,80`);
    expect((await call("PUT", `/batches/${batchId}/candidates`, centre, rows.join("\n"), "text/csv")).status).toBe(200);
    expect((await call("POST", `/batches/${batchId}/submit`, centre)).status).toBe(200);

    // Both district assignees approve (A-03: two officers); whoever holds a task on this batch.
    let approvals = 0;
    for (const n of [1, 2, 3]) {
      const t = await login(`officer${n}.pune@skillpass.demo`);
      const queue = (await fetchRetry(`${WORKFLOW}/queue`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.json())) as Array<{ batchId: string }>;
      if (!queue.some((q) => q.batchId === batchId)) continue;
      expect((await call("POST", `/batches/${batchId}/decisions`, t, { decision: "APPROVE" })).status).toBe(201);
      approvals++;
    }
    expect(approvals).toBe(2);
    const [b] = (await wf.query(`SELECT stage FROM batches WHERE id = $1`, [batchId])).rows;
    expect(b.stage).toBe("STATE_REVIEW");
  }, 60_000);

  it("RabbitMQ stopped: final approval succeeds, batch.approved waits unpublished, nothing issued", async () => {
    expect(batchId).toBeDefined();
    compose("stop rabbitmq");
    expect(brokerHealth()).not.toBe("healthy");

    const state = await login("state@skillpass.demo");
    const approved = await call("POST", `/batches/${batchId}/decisions`, state, { decision: "APPROVE" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect((await wf.query(`SELECT stage FROM batches WHERE id = $1`, [batchId])).rows[0].stage).toBe("APPROVED");

    const outbox = async () =>
      (await wf.query(`SELECT event_id, published_at FROM outbox WHERE event_type = 'batch.approved' AND aggregate_id = $1`, [batchId])).rows;
    expect(await outbox()).toHaveLength(1);
    // Give the relay several polling rounds: it must not mark the row published while the broker is down.
    await new Promise((r) => setTimeout(r, 5_000));
    const [row] = await outbox();
    expect(row.published_at).toBeNull();
    expect((await cert.query(`SELECT count(*)::int n FROM certificates WHERE batch_id = $1`, [batchId])).rows[0].n).toBe(0);

    // NN-10: verification keeps answering with the broker down.
    const v = await fetchRetry(`${VERIFY}/api/verify/SP-0000-0000-00`);
    expect(v.status).toBe(200);
    expect(await v.json()).toEqual({ number: "SP-0000-0000-00", status: "NOT_FOUND" });
  }, 60_000);

  it("RabbitMQ back: the same event is published once and every candidate gets one VALID certificate", async () => {
    compose("start rabbitmq");
    await waitFor("rabbitmq healthy", async () => brokerHealth() === "healthy", 120_000);

    const published = await waitFor("batch.approved published", async () => {
      const [r] = (await wf.query(`SELECT published_at FROM outbox WHERE event_type = 'batch.approved' AND aggregate_id = $1`, [batchId])).rows;
      return r?.published_at ? r : undefined;
    });
    expect(published.published_at).toBeInstanceOf(Date);

    const certs = await waitFor("3 VALID certificates", async () => {
      const rows = (await cert.query(`SELECT candidate_id, certificate_number, status FROM certificates WHERE batch_id = $1`, [batchId])).rows;
      return rows.length === 3 && rows.every((c) => c.status === "VALID") ? rows : undefined;
    });
    expect(new Set(certs.map((c) => c.candidate_id)).size).toBe(3);
    expect((await wf.query(`SELECT count(*)::int n FROM outbox WHERE event_type = 'batch.approved' AND aggregate_id = $1`, [batchId])).rows[0].n).toBe(1);

    // And the read side caught up: verification shows the new certificate as VALID.
    const number = certs[0]!.certificate_number as string;
    const v = await waitFor("verification shows VALID", async () => {
      const body = (await (await fetchRetry(`${VERIFY}/api/verify/${number}`)).json()) as { status: string };
      return body.status === "VALID" ? body : undefined;
    });
    expect(v).toMatchObject({ number, status: "VALID", holderName: expect.stringMatching(/^Moment Six/) });
  }, 240_000);
});
