import type { ErrorRequestHandler } from "express";

/** A domain error with an HTTP status, rendered as application/problem+json. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(title);
    this.name = "HttpError";
  }
}

export const forbidden = (title = "forbidden") => new HttpError(403, title);
export const notFound = (title = "not found") => new HttpError(404, title);
export const conflict = (title: string) => new HttpError(409, title);

/** Postgres unique_violation, optionally for one named constraint. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = (err as { cause?: unknown })?.cause ?? err;
  const pgErr = e as { code?: string; constraint?: string };
  return pgErr?.code === "23505" && (!constraint || pgErr.constraint === constraint);
}

/** Runs before the shared errorHandler; anything that is not an HttpError passes through. */
export function httpErrorHandler(): ErrorRequestHandler {
  return (err, _req, res, next) => {
    if (!(err instanceof HttpError)) return next(err);
    res
      .status(err.status)
      .type("application/problem+json")
      .json({ status: err.status, title: err.title, ...err.extra });
  };
}
