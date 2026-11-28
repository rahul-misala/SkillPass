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
import { redisCache } from "./cache.js";
import { loadEnv } from "./config.js";
import { buildHandlers } from "./handlers.js";
import { redisLimiter } from "./limits.js";
import { httpFeed } from "./rebuild.js";
import { createLookup } from "./verify/lookup.js";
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

const cache = redisCache(redis, { log });
const limiter = redisLimiter(redis, { log });
const partnerDbh = createDb(env.DATABASE_URL, env.PARTNER_DB_POOL);

// Unhandled event types are parked, never dropped.
const handlers: HandlerMap = buildHandlers({ cache, log });
const consumer = startConsumer({ db: dbh.db, broker, topology, handlers, log });

const trustProxy =
  env.TRUST_PROXY === undefined ? undefined : /^\d+$/.test(env.TRUST_PROXY) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY === "true" || env.TRUST_PROXY;

const app = buildApp({
  log,
  checks: {
    db: () => dbh.ping(),
    broker: () => broker.isConnected(),
    redis: async () => (await redis.ping()) === "PONG",
  },
  ...(trustProxy !== undefined ? { trustProxy } : {}),
  features: {
    lookup: createLookup({ db: dbh.db, cache, log }),
    limiter,
    publicPerIpPerMin: env.PUBLIC_IP_PER_MIN,
    partnerDb: partnerDbh.db,
    jwtSecret: env.JWT_SECRET,
    rebuild: { db: dbh.db, cache, log, feed: httpFeed({ baseUrl: env.CERTIFICATE_FEED_URL, jwtSecret: env.JWT_SECRET }) },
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
  await partnerDbh.close();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
