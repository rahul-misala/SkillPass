import { randomUUID } from "node:crypto";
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
  type TopologyOptions,
} from "../../src/index.js";

/**
 * Integration tests run against the compose infra:
 *   docker compose up -d postgres rabbitmq
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 *   TEST_AMQP_URL=amqp://skillpass:skillpass@localhost:5672
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const AMQP_URL = process.env.TEST_AMQP_URL;
export const enabled = Boolean(ADMIN_URL && AMQP_URL);

export const log = createLogger("itest", process.env.TEST_LOG_LEVEL ?? "silent");
const TEST_DB = "skillpass_shared_test";

/** Fresh database with the same outbox/inbox migrations every service uses. */
export async function freshDb(): Promise<DbHandle & { url: string }> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${TEST_DB}`;
  const handle = createDb(url.toString());
  await runMigrations(handle.db, fileURLToPath(new URL("./migrations", import.meta.url)));
  await handle.pool.query(`CREATE TABLE test_effects (id serial PRIMARY KEY, event_id uuid NOT NULL)`);
  return { ...handle, url: url.toString() };
}

/** Isolated topology: no bindings, so nothing reaches the running services. */
export function testTopology(): TopologyOptions {
  return { service: `itest_${randomUUID().slice(0, 8)}`, bindings: [] };
}

export async function connect(topology: TopologyOptions): Promise<Broker> {
  const broker = connectBroker(AMQP_URL!, topology, log);
  await broker.publisher.waitForConnect();
  return broker;
}

export async function deleteQueues(topology: TopologyOptions): Promise<void> {
  const conn = await amqplib.connect(AMQP_URL!);
  const ch = await conn.createChannel();
  const svc = topology.service;
  for (const q of [queues.main(svc), queues.parking(svc), ...RETRY_TIERS.map((t) => queues.retry(svc, t.name))]) {
    await ch.deleteQueue(q).catch(() => undefined);
  }
  await conn.close();
}

export function sampleEvent() {
  const now = new Date().toISOString();
  return makeEnvelope({
    type: "certificate.issued",
    aggregateType: "certificate",
    aggregateId: randomUUID(),
    aggregateVersion: 1,
    correlationId: randomUUID(),
    payload: {
      certificateId: randomUUID(),
      number: `SP-TEST-${Math.floor(Math.random() * 1e9)}`,
      candidateId: "cand-1",
      courseId: "course-1",
      batchId: "batch-1",
      holderName: "Test Holder",
      centreName: "Test Centre",
      issuedAt: now,
      status: "VALID",
      pdfKey: "pdf/test.pdf",
      contact: { phone: "+919800000001" },
    },
  });
}

export async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function count(db: DbHandle, sql: string): Promise<number> {
  const res = await db.pool.query<{ n: string }>(sql);
  return Number(res.rows[0]!.n);
}
