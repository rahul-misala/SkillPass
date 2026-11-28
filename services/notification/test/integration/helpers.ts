import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import amqplib from "amqplib";
import pg from "pg";
import {
  connectBroker,
  createDb,
  createLogger,
  queues,
  RETRY_TIERS,
  runMigrations,
  type Broker,
  type DbHandle,
  type TopologyOptions,
} from "@skillpass/shared";

/**
 * Runs against the compose infra (docker compose up -d postgres rabbitmq):
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
 *   TEST_AMQP_URL=amqp://skillpass:skillpass@localhost:5672
 * CLAUDE.md: every run gets a fresh database; the outbox is never truncated.
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const AMQP_URL = process.env.TEST_AMQP_URL;
export const enabled = Boolean(ADMIN_URL && AMQP_URL);
export const log = createLogger("notification-itest", process.env.TEST_LOG_LEVEL ?? "silent");

export async function freshDb(name: string): Promise<DbHandle> {
  const dbName = `skillpass_notification_test_${name}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${dbName}`;
  const handle = createDb(url.toString());
  await runMigrations(handle.db, fileURLToPath(new URL("../../drizzle", import.meta.url)));
  return handle;
}

/** Isolated queue names with no bindings, so the running notification service never competes. */
export function testTopology(): TopologyOptions {
  return { service: `itest_notif_${randomUUID().slice(0, 8)}`, bindings: [] };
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

export async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function rows<T = Record<string, unknown>>(db: DbHandle, text: string, params: unknown[] = []) {
  return (await db.pool.query(text, params)).rows as T[];
}
