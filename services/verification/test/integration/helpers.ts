import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import pg from "pg";
import {
  createDb,
  createLogger,
  makeEnvelope,
  runMigrations,
  type DbHandle,
  type DomainEvent,
  type EventPayload,
  type HandlerContext,
} from "@skillpass/shared";

/**
 * Runs against the compose infra (docker compose up -d postgres redis):
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 *   TEST_REDIS_URL=redis://localhost:6379
 * CLAUDE.md: every file gets a fresh database; the outbox is never truncated.
 * Redis keys are isolated by a random prefix per file.
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const REDIS_URL = process.env.TEST_REDIS_URL;
export const enabled = Boolean(ADMIN_URL && REDIS_URL);
export const log = createLogger("verification-itest", process.env.TEST_LOG_LEVEL ?? "silent");
export const JWT_SECRET = "test-secret-that-is-at-least-32-characters";
export const ctx: HandlerContext = { attempt: 0, redelivered: false, log };

export type TestDb = DbHandle & { drop(): Promise<void>; url: string };

export async function freshDb(name: string): Promise<TestDb> {
  const dbName = `skillpass_verification_test_${name}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${dbName}`;
  const handle = createDb(url.toString());
  await runMigrations(handle.db, fileURLToPath(new URL("../../drizzle", import.meta.url)));
  return {
    ...handle,
    url: url.toString(),
    async drop() {
      await handle.close();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

export function freshRedis(): { redis: Redis; prefix: string; cleanup(): Promise<void> } {
  const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
  const prefix = `vtest:${randomUUID().slice(0, 8)}:`;
  return {
    redis,
    prefix,
    async cleanup() {
      const keys = await redis.keys(`${prefix}*`);
      if (keys.length) await redis.del(...keys);
      redis.disconnect();
    },
  };
}

export async function rows<T = Record<string, unknown>>(db: DbHandle, text: string, params: unknown[] = []) {
  return (await db.pool.query(text, params)).rows as T[];
}

export async function count(db: DbHandle, text: string, params: unknown[] = []): Promise<number> {
  const [r] = await rows<{ n: string }>(db, text, params);
  return Number(r!.n);
}

export async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

let n = 0;
/** A random-looking but unique certificate number in the SP-XXXX-XXXX-XX shape. */
export function number(): string {
  const s = (Date.now().toString(36) + (n++).toString(36).padStart(4, "0")).toUpperCase().slice(-10).padStart(10, "0");
  return `SP-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

export interface Cert {
  certificateId: string;
  number: string;
  holderName?: string;
}

export function newCert(o: Partial<Cert> = {}): Cert {
  return { certificateId: o.certificateId ?? randomUUID(), number: o.number ?? number(), holderName: o.holderName ?? "Asha Patil" };
}

function state(c: Cert, status: "VALID" | "CANCELLED" | "REPLACED"): EventPayload<"certificate.issued"> {
  return {
    certificateId: c.certificateId,
    number: c.number,
    candidateId: "C001",
    courseId: "course-elec-101",
    batchId: "batch-1",
    holderName: c.holderName ?? "Asha Patil",
    centreName: "Pune Skills Centre",
    issuedAt: "2026-11-01T10:00:00.000Z",
    status,
    pdfKey: `certificates/${c.certificateId}.pdf`,
    contact: { phone: "+919800000001" },
  };
}

const env = <K extends "certificate.issued" | "certificate.revoked" | "certificate.replaced">(
  type: K,
  c: Cert,
  version: number,
  payload: EventPayload<K>,
) =>
  makeEnvelope({
    type,
    aggregateType: "certificate",
    aggregateId: c.certificateId,
    aggregateVersion: version,
    correlationId: randomUUID(),
    actor: { id: "certificate-service", role: "SYSTEM" },
    payload,
  }) as DomainEvent<K>;

export const issued = (c: Cert, v = 1) => env("certificate.issued", c, v, state(c, "VALID"));
export const revoked = (c: Cert, v = 2) =>
  env("certificate.revoked", c, v, {
    ...state(c, "CANCELLED"),
    reason: "fraudulent",
    actor: { id: "state-1", role: "STATE_OFFICE" },
    revokedAt: "2026-11-02T10:00:00.000Z",
  });
export const replaced = (c: Cert, by: string, v = 2) =>
  env("certificate.replaced", c, v, { ...state(c, "REPLACED"), replacedByNumber: by });
