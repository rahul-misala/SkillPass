import { fileURLToPath } from "node:url";
import {
  connectBroker,
  CONSUMERS,
  createDb,
  createLogger,
  runMigrations,
  startConsumer,
  startOutboxRelay,
  WORK_QUEUES,
  type HandlerMap,
  type TopologyOptions,
} from "@skillpass/shared";
import { buildApp } from "./app.js";
import { loadEnv } from "./config.js";
import { seed } from "./seed.js";

const SERVICE = "notification";
const env = loadEnv();
const log = createLogger(SERVICE, env.LOG_LEVEL);

const dbh = createDb(env.DATABASE_URL);
await runMigrations(dbh.db, fileURLToPath(new URL("../drizzle", import.meta.url)));
log.info("migrations applied");
await seed(dbh.db, env, log);

const topology: TopologyOptions = {
  service: SERVICE,
  bindings: CONSUMERS[SERVICE],
  workQueues: WORK_QUEUES[SERVICE],
};
const broker = connectBroker(env.RABBITMQ_URL, topology, log);
const relay = startOutboxRelay({ db: dbh.db, broker, log });

// Feature handlers register here. Unhandled event types are parked, never dropped.
const handlers: HandlerMap = {};
const consumer = startConsumer({ db: dbh.db, broker, topology, handlers, log });

const app = buildApp({
  log,
  checks: {
    db: () => dbh.ping(),
    broker: () => broker.isConnected(),
  },
});
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, `${SERVICE} listening`));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  await consumer.close();
  await relay.stop();
  await broker.close();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
