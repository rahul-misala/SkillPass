import type { Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, type Db, type HealthCheck } from "@skillpass/shared";
import { downloadRouter } from "./download/routes.js";
import { feedRouter } from "./feed/routes.js";
import { httpErrorHandler } from "./http/errors.js";
import { cancelRouter } from "./lifecycle/cancel.js";
import type { PdfStore } from "./render/storage.js";

export interface FeatureDeps {
  db: Db;
  jwtSecret: string;
  /** HMAC key for candidate download links (A-09). */
  linkSecret: string;
  store: PdfStore;
  /** Public base URL of this service, for download links. */
  publicBaseUrl: string;
}

export interface AppDeps {
  log: Logger;
  checks: Record<string, HealthCheck>;
  /** Omitted only in health-only tests. */
  features?: FeatureDeps;
}

export function buildApp({ log, checks, features }: AppDeps): Express {
  const app = createApp(log);
  app.use(healthRouter("certificate", checks));
  if (features) {
    app.use(cancelRouter(features));
    app.use(downloadRouter(features));
    app.use(feedRouter(features));
  }
  app.use(httpErrorHandler());
  app.use(errorHandler(log));
  return app;
}
