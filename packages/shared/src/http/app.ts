import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { pinoHttp } from "pino-http";
import type { Logger } from "pino";
import { z, ZodError } from "zod";
import { newCorrelationId, withCorrelation } from "../logger.js";

export const CORRELATION_HEADER = "x-correlation-id";

/** Reads or creates x-correlation-id and runs the request inside that context. */
export function correlationMiddleware(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header(CORRELATION_HEADER);
    const id = incoming && incoming.length <= 128 ? incoming : newCorrelationId();
    res.setHeader(CORRELATION_HEADER, id);
    withCorrelation(id, () => next());
  };
}

type Part = "body" | "query" | "params";

/** Zod validation for any request part. The parsed value replaces the original. */
export function validate<S extends z.ZodType>(part: Part, schema: S): RequestHandler {
  return (req, _res, next) => {
    const parsed = schema.safeParse(req[part]);
    if (!parsed.success) return next(parsed.error);
    // Express 5 exposes req.query as a getter, so redefine instead of assigning.
    Object.defineProperty(req, part, { value: parsed.data, writable: true, configurable: true });
    next();
  };
}

export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof ZodError) {
      res.status(400).type("application/problem+json").json({
        status: 400,
        title: "validation failed",
        errors: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
      return;
    }
    log.error({ err }, "unhandled error");
    res.status(500).type("application/problem+json").json({ status: 500, title: "internal error" });
  };
}

export function createApp(log: Logger): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(correlationMiddleware());
  app.use(pinoHttp({ logger: log, autoLogging: { ignore: (req) => req.url === "/health" } }));
  app.use(express.json({ limit: "1mb" }));
  return app;
}
