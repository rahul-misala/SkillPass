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
import { buildHandlers } from "./handlers.js";
import { fileStore } from "./render/storage.js";
import { startSweeper } from "./render/sweeper.js";
import { buildRenderHandlers } from "./render/worker.js";

const SERVICE = "certificate";
const env = loadEnv();
const log = createLogger(SERVICE, env.LOG_LEVEL);

const dbh = createDb(env.DATABASE_URL);
await runMigrations(dbh.db, fileURLToPath(new URL("../drizzle", import.meta.url)));
log.info("migrations applied");

const topology: TopologyOptions = {
  service: SERVICE,
  bindings: CONSUMERS[SERVICE],
  workQueues: WORK_QUEUES[SERVICE],
};
const broker = connectBroker(env.RABBITMQ_URL, topology, log);
const relay = startOutboxRelay({ db: dbh.db, broker, log });

const store = fileStore(env.PDF_DIR);
const renderQueue = WORK_QUEUES.certificate[0];
const renderDeps = { store, verifyBaseUrl: env.VERIFY_BASE_URL };

// Domain events: batch.approved, correction.approved. Unhandled types are parked, never dropped.
const handlers: HandlerMap = buildHandlers({ renderQueue, ...renderDeps });
const consumer = startConsumer({ db: dbh.db, broker, topology, handlers, log });

// Moment 5: render jobs are a work queue with their own retry tiers and parking queue.
const renderTopology: TopologyOptions = { service: renderQueue, mainQueue: renderQueue, bindings: [] };
const renderConsumer = startConsumer({
  db: dbh.db,
  broker,
  topology: renderTopology,
  handlers: buildRenderHandlers(renderDeps),
  log,
  prefetch: env.RENDER_PREFETCH,
});
const sweeper = startSweeper(dbh.db, { renderQueue }, log, { everyMs: env.SWEEP_EVERY_MS, olderThanMs: env.SWEEP_STALE_MS });

const app = buildApp({
  log,
  features: {
    db: dbh.db,
    jwtSecret: env.JWT_SECRET,
    linkSecret: env.DOWNLOAD_LINK_SECRET,
    store,
    publicBaseUrl: env.PUBLIC_BASE_URL,
  },
  checks: {
    db: () => dbh.ping(),
    broker: () => broker.isConnected(),
  },
});
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, `${SERVICE} listening`));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  sweeper.stop();
  await renderConsumer.close();
  await consumer.close();
  await relay.stop();
  await broker.close();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
