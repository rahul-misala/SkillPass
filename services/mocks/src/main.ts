import { BaseEnvSchema, createLogger, loadConfig } from "@skillpass/shared";
import { z } from "zod";
import { buildApp } from "./app.js";

const env = loadConfig(
  BaseEnvSchema.extend({
    PROVIDER_CALLBACK_TOKEN: z.string().min(16),
    PARTNER_WEBHOOK_SECRET: z.string().min(16),
  }),
);
const log = createLogger("mocks", env.LOG_LEVEL);
const app = buildApp({ log, providerToken: env.PROVIDER_CALLBACK_TOKEN, partnerSecret: env.PARTNER_WEBHOOK_SECRET });
const server = app.listen(env.PORT, () => log.info({ port: env.PORT }, "mocks listening"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
