import type { Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, type HealthCheck } from "@skillpass/shared";
import { publicRouter, type PublicDeps } from "./http/public.js";

export type Features = PublicDeps;

export interface AppDeps {
  log: Logger;
  checks: Record<string, HealthCheck>;
  /** Express "trust proxy": only when a known proxy sets X-Forwarded-For. */
  trustProxy?: boolean | number | string;
  features?: Features;
}

export function buildApp({ log, checks, trustProxy, features }: AppDeps): Express {
  const app = createApp(log);
  if (trustProxy !== undefined) app.set("trust proxy", trustProxy);
  app.use(healthRouter("verification", checks));
  if (features) {
    app.use(publicRouter(features));
  }
  app.use(errorHandler(log));
  return app;
}
