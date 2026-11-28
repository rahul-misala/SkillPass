import type { Response } from "express";

export function problem(res: Response, status: number, title: string, headers: Record<string, string> = {}) {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.status(status).type("application/problem+json").json({ status, title });
}

export const tooMany = (res: Response, retryAfterS: number) =>
  problem(res, 429, "rate limit exceeded", { "Retry-After": String(retryAfterS) });
