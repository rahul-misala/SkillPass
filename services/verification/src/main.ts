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
import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { loadEnv } from "./config.js";
import { seed } from "./seed.js";

const SERVICE = "verification";
const env = loadEnv();
const log = createLogger(SERVICE, env.LOG_LEVEL);

const dbh = createDb(env.DATABASE_URL);
await runMigrations(dbh.db, fileURLToPath(new URL("../drizzle", import.meta.url)));
log.info("migrations applied");
await seed(dbh.db, env, log);

const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: false });
redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));

const topology: TopologyOptions = {
  service: SERVICE,
  bindings: CONSUMERS[SERVICE],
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
    redis: async () => (await redis.ping()) === "PONG",
  },
});
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, `${SERVICE} listening`));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  await consumer.close();
  await relay.stop();
  await broker.close();
  redis.disconnect();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
