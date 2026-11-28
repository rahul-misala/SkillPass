import type { ErrorRequestHandler } from "express";

/** A domain error with an HTTP status, rendered as application/problem+json. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
  ) {
    super(title);
    this.name = "HttpError";
  }
}

export const forbidden = (title = "forbidden") => new HttpError(403, title);
export const notFound = (title = "not found") => new HttpError(404, title);
export const conflict = (title: string) => new HttpError(409, title);

/** Runs before the shared errorHandler; anything that is not an HttpError passes through. */
export function httpErrorHandler(): ErrorRequestHandler {
  return (err, _req, res, next) => {
    if (!(err instanceof HttpError)) return next(err);
    res.status(err.status).type("application/problem+json").json({ status: err.status, title: err.title });
  };
}
