import { Router } from "express";

export type HealthCheck = () => Promise<boolean> | boolean;

/** GET /health -> 200 when every dependency check passes, else 503. */
export function healthRouter(service: string, checks: Record<string, HealthCheck>): Router {
  const router = Router();
  router.get("/health", async (_req, res) => {
    const entries = await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
        try {
          const ok = await Promise.race([
            Promise.resolve(check()),
            new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
          ]);
          return [name, ok ? "up" : "down"] as const;
        } catch {
          return [name, "down"] as const;
        }
      }),
    );
    const ok = entries.every(([, s]) => s === "up");
    res.status(ok ? 200 : 503).json({ service, status: ok ? "ok" : "degraded", deps: Object.fromEntries(entries) });
  });
  return router;
}
