import type { Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, type Db, type HealthCheck } from "@skillpass/shared";
import { authRouter } from "./auth/routes.js";
import { batchesRouter } from "./batches/routes.js";
import { decisionsRouter } from "./decisions/routes.js";
import { httpErrorHandler } from "./http/errors.js";
import { rulesRouter } from "./rules/routes.js";

export interface FeatureDeps {
  db: Db;
  jwtSecret: string;
  jwtTtl: string;
}

export interface AppDeps {
  log: Logger;
  checks: Record<string, HealthCheck>;
  /** Omitted only in health-only tests. */
  features?: FeatureDeps;
}

export function buildApp({ log, checks, features }: AppDeps): Express {
  const app = createApp(log);
  app.use(healthRouter("workflow", checks));
  if (features) {
    app.use(authRouter(features));
    app.use(rulesRouter(features));
    app.use(batchesRouter(features));
    app.use(decisionsRouter(features));
  }
  app.use(httpErrorHandler());
  app.use(errorHandler(log));
  return app;
}
