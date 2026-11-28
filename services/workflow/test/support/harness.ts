import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import pg from "pg";
import { createDb, createLogger, runMigrations, signToken, type DbHandle } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import type { Env } from "../../src/config.js";
import { courses, users } from "../../src/db/schema.js";
import { DEFAULT_SLA, type SlaConfig } from "../../src/policy.js";
import { seed } from "../../src/seed.js";

/**
 * Service integration tests need a Postgres admin URL, e.g.
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 * Each test file gets its own freshly migrated database (CLAUDE.md: never TRUNCATE the outbox).
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const enabled = Boolean(ADMIN_URL);

export const JWT_SECRET = "test-secret-that-is-at-least-32-characters";
export const PASSWORD = "demo1234";
export const log = createLogger("workflow-test", process.env.TEST_LOG_LEVEL ?? "silent");

export const EMAILS = {
  centrePune: "centre.pune@skillpass.demo",
  centreNashik: "centre.nashik@skillpass.demo",
  off1: "officer1.pune@skillpass.demo",
  off2: "officer2.pune@skillpass.demo",
  off3: "officer3.pune@skillpass.demo",
  offNashik: "officer1.nashik@skillpass.demo",
  quality: "quality@skillpass.demo",
  state: "state@skillpass.demo",
} as const;
export type Who = keyof typeof EMAILS;

export interface TestEnv {
  dbh: DbHandle;
  app: ReturnType<typeof buildApp>;
  courseId: string;
  userId(who: Who): string;
  /** Reverse of userId. */
  who(userId: string): Who;
  token(who: Who): Promise<string>;
  close(): Promise<void>;
}

export async function setup(opts: { sla?: SlaConfig } = {}): Promise<TestEnv> {
  const name = `workflow_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${name}`;
  const dbh = createDb(url.toString());
  await runMigrations(dbh.db, fileURLToPath(new URL("../../drizzle", import.meta.url)));
  await seed(dbh.db, { DEMO_USER_PASSWORD: PASSWORD } as Env, log);

  const rows = await dbh.db.select().from(users);
  const byEmail = new Map(rows.map((u) => [u.email, u]));
  const [course] = await dbh.db.select().from(courses).where(eq(courses.code, "ELEC-101"));
  const app = buildApp({ log, checks: {}, features: { db: dbh.db, jwtSecret: JWT_SECRET, jwtTtl: "15m", sla: opts.sla ?? DEFAULT_SLA } });

  const user = (who: Who) => {
    const u = byEmail.get(EMAILS[who]);
    if (!u) throw new Error(`no seeded user ${who}`);
    return u;
  };
  return {
    dbh,
    app,
    courseId: course!.id,
    userId: (who) => user(who).id,
    who: (id) => {
      const entry = (Object.keys(EMAILS) as Who[]).find((w) => byEmail.get(EMAILS[w])?.id === id);
      if (!entry) throw new Error(`unknown user id ${id}`);
      return entry;
    },
    token: (who) => {
      const u = user(who);
      return signToken(
        {
          sub: u.id,
          role: u.role,
          ...(u.centreId ? { centreId: u.centreId } : {}),
          ...(u.districtId ? { districtId: u.districtId } : {}),
        },
        JWT_SECRET,
        "15m",
      );
    },
    async close() {
      await dbh.close();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** Raw SQL helper for assertions. */
export async function q<T extends pg.QueryResultRow = Record<string, unknown>>(
  env: TestEnv,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await env.dbh.pool.query<T>(text, params)).rows;
}

export const HEADER = "candidate_id,name,dob,phone,attendance_pct,theory_marks,practical_marks";

/** One CSV line per candidate. Defaults pass the seeded v1 rule (75% / 40 / practical 50). */
export function csvRow(id: string, o: { att?: number; theory?: number; practical?: number | "" } = {}): string {
  return `${id},Candidate ${id},2000-01-15,+919800000${id.replace(/\D/g, "").padStart(3, "0").slice(-3)},${o.att ?? 90},${o.theory ?? 70},${o.practical ?? 80}`;
}
export const csv = (...rows: string[]) => [HEADER, ...rows].join("\n");

export const bearer = async (env: TestEnv, who: Who) => ({ authorization: `Bearer ${await env.token(who)}` });

/** A Pune batch already in DISTRICT_REVIEW. Default: C001, C003 eligible; C002 fails attendance. */
export async function submittedBatch(env: TestEnv, body = csv(csvRow("C001"), csvRow("C002", { att: 68 }), csvRow("C003"))) {
  const { default: request } = await import("supertest");
  const created = await request(env.app).post("/batches").set(await bearer(env, "centrePune")).send({ courseId: env.courseId });
  const batchId: string = created.body.id;
  const up = await request(env.app)
    .put(`/batches/${batchId}/candidates`)
    .set(await bearer(env, "centrePune"))
    .set("content-type", "text/csv")
    .send(body);
  if (up.status !== 200) throw new Error(`upload failed: ${JSON.stringify(up.body)}`);
  const sub = await request(env.app).post(`/batches/${batchId}/submit`).set(await bearer(env, "centrePune"));
  if (sub.status !== 200) throw new Error(`submit failed: ${JSON.stringify(sub.body)}`);
  return batchId;
}

/** POST a decision as `who`. */
export async function decide(env: TestEnv, batchId: string, who: Who, decision: string, reason?: string, extra: object = {}) {
  const { default: request } = await import("supertest");
  return request(env.app)
    .post(`/batches/${batchId}/decisions`)
    .set(await bearer(env, who))
    .send({ decision, ...(reason ? { reason } : {}), ...extra });
}

export async function stageOf(env: TestEnv, batchId: string): Promise<string> {
  return (await q<{ stage: string }>(env, `SELECT stage FROM batches WHERE id = $1`, [batchId]))[0]!.stage;
}

export async function outboxCount(env: TestEnv, type: string, batchId: string): Promise<number> {
  return (await q(env, `SELECT 1 FROM outbox WHERE event_type = $1 AND aggregate_id = $2`, [type, batchId])).length;
}

export const PUNE_OFFICERS = ["off1", "off2", "off3"] as const;
export type PuneOfficer = (typeof PUNE_OFFICERS)[number];

/** Officers holding OPEN tasks on the batch's current revision at `stage`, sorted. */
export async function assignees(env: TestEnv, batchId: string, stage = "DISTRICT"): Promise<Who[]> {
  const rows = await q<{ assignee_id: string | null }>(
    env,
    `SELECT t.assignee_id FROM review_tasks t
       JOIN batches b ON b.id = t.batch_id
       JOIN batch_revisions r ON r.id = t.revision_id AND r.revision = b.current_revision
      WHERE t.batch_id = $1 AND t.stage = $2 AND t.status = 'OPEN' AND t.assignee_id IS NOT NULL`,
    [batchId, stage],
  );
  return rows.map((r) => env.who(r.assignee_id!)).sort();
}

/** [first assignee, second assignee, the Pune officer with no task]. */
export async function districtRoles(env: TestEnv, batchId: string): Promise<[PuneOfficer, PuneOfficer, PuneOfficer]> {
  const [a, b] = (await assignees(env, batchId)) as PuneOfficer[];
  const spare = PUNE_OFFICERS.find((o) => o !== a && o !== b)!;
  return [a!, b!, spare];
}

/** Both district assignees approve. */
export async function approveDistrict(env: TestEnv, batchId: string): Promise<void> {
  const [a, b] = await districtRoles(env, batchId);
  for (const who of [a, b]) {
    const res = await decide(env, batchId, who, "APPROVE");
    if (res.status !== 201) throw new Error(`${who} approve failed: ${JSON.stringify(res.body)}`);
  }
}
