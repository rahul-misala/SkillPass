import { eq } from "drizzle-orm";
import { Router } from "express";
import { requireAuth, requireRole, validate, type AuthedRequest } from "@skillpass/shared";
import { z } from "zod";
import { rebuildRuns } from "../db/schema.js";
import { startRebuild, type RebuildDeps } from "../rebuild.js";
import { problem } from "./problem.js";

/** State office operations. The actor always comes from the JWT. */
export function adminRouter(deps: { jwtSecret: string; rebuild: RebuildDeps }): Router {
  const r = Router();
  const guard = [requireAuth(deps.jwtSecret), requireRole("STATE_OFFICE")];

  r.post("/admin/rebuild", ...guard, async (req, res) => {
    const started = await startRebuild(deps.rebuild, (req as AuthedRequest).auth.sub);
    if (!started) return problem(res, 409, "a rebuild is already running");
    res.status(202).json({ runId: started.runId });
  });

  r.get("/admin/rebuild/:id", ...guard, validate("params", z.object({ id: z.uuid() })), async (req, res) => {
    const [run] = await deps.rebuild.db.select().from(rebuildRuns).where(eq(rebuildRuns.id, req.params.id as string));
    if (!run) return problem(res, 404, "no such rebuild");
    res.json({ ...run, error: run.error ?? undefined });
  });

  return r;
}
