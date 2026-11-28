import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import amqplib from "amqplib";
import pg from "pg";
import {
  connectBroker,
  createDb,
  createLogger,
  makeEnvelope,
  queues,
  RETRY_TIERS,
  runMigrations,
  type Broker,
  type DbHandle,
  type EventPayload,
  type TopologyOptions,
} from "@skillpass/shared";

/**
 * Runs against the compose infra (docker compose up -d postgres rabbitmq):
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 *   TEST_AMQP_URL=amqp://skillpass:skillpass@localhost:5672
 * CLAUDE.md: every file gets a fresh database; the outbox is never truncated.
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const AMQP_URL = process.env.TEST_AMQP_URL;
export const dbEnabled = Boolean(ADMIN_URL);
export const enabled = Boolean(ADMIN_URL && AMQP_URL);
export const log = createLogger("certificate-itest", process.env.TEST_LOG_LEVEL ?? "silent");
export const JWT_SECRET = "test-secret-that-is-at-least-32-characters";
export const LINK_SECRET = "download-link-secret-0123456789abcdef";

export async function freshDb(name: string): Promise<DbHandle & { drop(): Promise<void> }> {
  const dbName = `skillpass_certificate_test_${name}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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
    async drop() {
      await handle.close();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

export async function tempPdfDir() {
  const dir = await mkdtemp(join(tmpdir(), "skillpass-pdf-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Isolated, unbound queue names so the running certificate service never competes. */
export function testTopologies() {
  const tag = `itest_cert_${randomUUID().slice(0, 8)}`;
  const events: TopologyOptions = { service: tag, bindings: [] };
  const render: TopologyOptions = { service: `${tag}.render`, mainQueue: `${tag}.render`, bindings: [] };
  return { events, render };
}

export async function connect(topology: TopologyOptions): Promise<Broker> {
  const broker = connectBroker(AMQP_URL!, topology, log);
  await broker.publisher.waitForConnect();
  return broker;
}

export async function deleteQueues(...tops: TopologyOptions[]): Promise<void> {
  const conn = await amqplib.connect(AMQP_URL!);
  const ch = await conn.createChannel();
  for (const t of tops) {
    const main = t.mainQueue ?? queues.main(t.service);
    for (const q of [main, queues.parking(t.service), ...RETRY_TIERS.map((r) => queues.retry(t.service, r.name))]) {
      await ch.deleteQueue(q).catch(() => undefined);
    }
  }
  await conn.close();
}

export async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function rows<T = Record<string, unknown>>(db: DbHandle, text: string, params: unknown[] = []) {
  return (await db.pool.query(text, params)).rows as T[];
}

export async function count(db: DbHandle, text: string, params: unknown[] = []): Promise<number> {
  const [r] = await rows<{ n: string }>(db, text, params);
  return Number(r!.n);
}

type Approved = EventPayload<"batch.approved">;

/** A batch.approved envelope with `n` eligible candidates C001..Cnnn. */
export function batchApproved(n: number, o: { batchId?: string; courseId?: string; ineligible?: string[]; overridden?: string[] } = {}) {
  const batchId = o.batchId ?? randomUUID();
  const candidates: Approved["candidates"] = Array.from({ length: n }, (_, i) => {
    const candidateId = `C${String(i + 1).padStart(3, "0")}`;
    const failing = o.ineligible?.includes(candidateId) || o.overridden?.includes(candidateId);
    return {
      candidateId,
      name: `Candidate ${candidateId}`,
      dob: "2000-01-15",
      phone: `+91980000${String(i + 1).padStart(4, "0")}`,
      result: { attendancePct: failing ? 60 : 90, theoryMarks: 70, eligible: !failing, ruleVersion: 1 },
      ...(o.overridden?.includes(candidateId)
        ? { override: { actor: { id: "state-1", role: "STATE_OFFICE" as const }, reason: "medical leave" } }
        : {}),
    };
  });
  return makeEnvelope({
    type: "batch.approved" as const,
    aggregateType: "batch",
    aggregateId: batchId,
    aggregateVersion: 7,
    correlationId: randomUUID(),
    actor: { id: "state-1", role: "STATE_OFFICE" },
    payload: {
      batchId,
      revision: 1,
      courseId: o.courseId ?? "course-elec-101",
      ruleVersion: 1,
      centreId: "centre-pune",
      centreName: "Pune Skills Centre",
      candidates,
      approvalChain: [
        { officerId: "off-1", stage: "DISTRICT", decision: "APPROVE", decidedAt: new Date().toISOString() },
        { officerId: "state-1", stage: "STATE", decision: "APPROVE", decidedAt: new Date().toISOString() },
      ],
    } satisfies Approved,
  });
}
