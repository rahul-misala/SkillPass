import type { Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, type HealthCheck } from "@skillpass/shared";

export interface AppDeps {
  log: Logger;
  checks: Record<string, HealthCheck>;
}

export function buildApp({ log, checks }: AppDeps): Express {
  const app = createApp(log);
  app.use(healthRouter("notification", checks));
  // Feature routers mount here.
  app.use(errorHandler(log));
  return app;
}
