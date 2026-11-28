import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import pg from "pg";
import { createDb, createLogger, runMigrations, signToken, type DbHandle } from "@skillpass/shared";
import { buildApp } from "../../src/app.js";
import type { Env } from "../../src/config.js";
import { courses, users } from "../../src/db/schema.js";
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
  token(who: Who): Promise<string>;
  close(): Promise<void>;
}

export async function setup(): Promise<TestEnv> {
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
  const app = buildApp({ log, checks: {}, features: { db: dbh.db, jwtSecret: JWT_SECRET, jwtTtl: "15m" } });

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
