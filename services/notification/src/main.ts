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
  type TopologyOptions,
} from "@skillpass/shared";
import { buildApp } from "./app.js";
import { createDeliveryWorker, httpProviderClient } from "./delivery/worker.js";
import { buildHandlers } from "./handlers.js";
import { DEFAULT_DELIVERY_POLICY, DEFAULT_WEBHOOK_POLICY, DEFAULT_WORKER_POLICY } from "./policy.js";
import { createWebhookWorker, webhookHandlers } from "./webhooks/worker.js";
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

const clock = () => new Date();
const handlers = buildHandlers(
  { clock, policy: DEFAULT_DELIVERY_POLICY, verifyBaseUrl: env.VERIFY_BASE_URL },
  webhookHandlers({ clock, policy: DEFAULT_WEBHOOK_POLICY }),
);
const consumer = startConsumer({ db: dbh.db, broker, topology, handlers, log });

// README 3.3: long-horizon retries are rows in notification_db, claimed with SKIP LOCKED + lease.
const deliveryWorker = createDeliveryWorker({
  db: dbh.db,
  log,
  clock,
  policy: DEFAULT_DELIVERY_POLICY,
  provider: httpProviderClient({
    urls: { WHATSAPP: env.WHATSAPP_URL, SMS: env.SMS_URL },
    callbackUrl: env.RECEIPT_CALLBACK_URL,
    timeoutMs: DEFAULT_WORKER_POLICY.httpTimeoutMs,
  }),
});
const webhookWorker = createWebhookWorker({ db: dbh.db, log, clock, policy: DEFAULT_WEBHOOK_POLICY });
deliveryWorker.start(env.WORKER_POLL_MS);
webhookWorker.start(env.WORKER_POLL_MS);

const app = buildApp({
  log,
  checks: {
    db: () => dbh.ping(),
    broker: () => broker.isConnected(),
  },
  receipts: { token: env.PROVIDER_CALLBACK_TOKEN, apply: (r) => deliveryWorker.applyReceipt(r) },
});
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, `${SERVICE} listening`));

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  server.close();
  await consumer.close();
  await deliveryWorker.stop();
  await webhookWorker.stop();
  await relay.stop();
  await broker.close();
  await dbh.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
