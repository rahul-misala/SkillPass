import { fileURLToPath } from "node:url";
import {
  connectBroker,
  CONSUMERS,
  createDb,
  createLogger,
  runMigrations,
  startConsumer,
  startOutboxRelay,
  type HandlerMap,
  type TopologyOptions,
} from "@skillpass/shared";
import { buildApp } from "./app.js";
import { loadEnv } from "./config.js";
import { buildHandlers } from "./handlers.js";
import { seed } from "./seed.js";
import { startSlaScheduler } from "./tasks/sla.js";

const SERVICE = "workflow";
const env = loadEnv();
const log = createLogger(SERVICE, env.LOG_LEVEL);

const dbh = createDb(env.DATABASE_URL);
await runMigrations(dbh.db, fileURLToPath(new URL("../drizzle", import.meta.url)));
log.info("migrations applied");
await seed(dbh.db, env, log);

const topology: TopologyOptions = {
  service: SERVICE,
  bindings: CONSUMERS[SERVICE],
};
const broker = connectBroker(env.RABBITMQ_URL, topology, log);
const relay = startOutboxRelay({ db: dbh.db, broker, log });

// A-05 SLA scheduler: reassign at 75%, escalate at the deadline. Safe with many replicas (SKIP LOCKED).
const sla = { DISTRICT: env.SLA_DISTRICT_SECONDS, QUALITY: env.SLA_QUALITY_SECONDS, STATE: env.SLA_STATE_SECONDS };
const scheduler = startSlaScheduler(dbh.db, log, env.SLA_POLL_MS);

// Bound events workflow does not use yet are acked (src/handlers.ts); anything else is parked, never dropped.
const handlers: HandlerMap = buildHandlers();
const consumer = startConsumer({ db: dbh.db, broker, topology, handlers, log });

const app = buildApp({
  log,
  checks: {
    db: () => dbh.ping(),
    broker: () => broker.isConnected(),
  },
  features: { db: dbh.db, jwtSecret: env.JWT_SECRET, jwtTtl: env.JWT_TTL, sla },
});
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, `${SERVICE} listening`));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  await consumer.close();
  scheduler.stop();
  await relay.stop();
  await broker.close();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
