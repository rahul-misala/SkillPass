import { createLogger, loadConfig, BaseEnvSchema } from "@skillpass/shared";
import { buildApp } from "./app.js";

const env = loadConfig(BaseEnvSchema);
const log = createLogger("mocks", env.LOG_LEVEL);
const server = buildApp({ log }).listen(env.PORT, () => log.info({ port: env.PORT }, "mocks listening"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
