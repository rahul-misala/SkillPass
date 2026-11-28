import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { pino, type DestinationStream, type Logger } from "pino";

export interface LogContext {
  correlationId: string;
  eventId?: string;
  causationId?: string | null;
}

const als = new AsyncLocalStorage<LogContext>();

export function currentContext(): LogContext | undefined {
  return als.getStore();
}

export function currentCorrelationId(): string | undefined {
  return als.getStore()?.correlationId;
}

/** Run fn with a correlation context; every log line inside carries it. */
export function withCorrelation<T>(ctx: LogContext | string, fn: () => T): T {
  const store = typeof ctx === "string" ? { correlationId: ctx } : ctx;
  return als.run(store, fn);
}

export function newCorrelationId(): string {
  return randomUUID();
}

export function createLogger(
  service: string,
  level = process.env.LOG_LEVEL ?? "info",
  destination?: DestinationStream,
): Logger {
  const opts = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const ctx = als.getStore();
      return ctx ? { ...ctx } : {};
    },
  };
  return destination ? pino(opts, destination) : pino(opts);
}
