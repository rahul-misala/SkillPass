import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate, type Tx } from "@skillpass/shared";
import type { FeatureDeps } from "../app.js";
import { loadBatch } from "../batches/access.js";
import { delegations, reviewTasks, users } from "../db/schema.js";
import { actorOf, claims, emit } from "../http/context.js";
import { conflict, forbidden, HttpError, notFound } from "../http/errors.js";
import { availableOfficers, scopeOf, taskAgg } from "./assign.js";

const IdParams = z.object({ id: z.uuid() });
const TaskParams = z.object({ taskId: z.uuid() });
const CreateDelegation = z
  .object({ toOfficerId: z.uuid(), validFrom: z.iso.datetime({ offset: true }).optional(), validTo: z.iso.datetime({ offset: true }) })
  .strict();
const ReassignBody = z.object({ toUserId: z.uuid() }).strict();

type Delegation = typeof delegations.$inferSelect;
const delegationPayload = (d: Delegation) => ({
  delegationId: d.id,
  fromOfficerId: d.fromOfficerId,
  toOfficerId: d.toOfficerId,
  validFrom: d.validFrom.toISOString(),
  validTo: d.validTo.toISOString(),
});
export const delegationAgg = (d: Delegation) => ({ type: "delegation", id: d.id, version: d.version });

/** Live delegations of `officer` in `direction` that overlap [from, to). */
async function overlapping(tx: Tx, officer: string, direction: "from" | "to", from: Date, to: Date) {
  const col = direction === "from" ? delegations.fromOfficerId : delegations.toOfficerId;
  return tx
    .select({ id: delegations.id })
    .from(delegations)
    .where(
      and(
        eq(col, officer),
        isNull(delegations.revokedAt),
        sql`tstzrange(${delegations.validFrom}, ${delegations.validTo}) && tstzrange(${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz)`,
      ),
    );
}

export function tasksRouter({ db, jwtSecret }: FeatureDeps): Router {
  const r = Router();
  r.use(["/delegations", "/tasks"], requireAuth(jwtSecret));

  // FR-13, A-06: hand my queue to a same-district colleague for [validFrom, validTo).
  r.post("/delegations", requireRole("DISTRICT_OFFICER"), validate("body", CreateDelegation), async (req, res) => {
    const c = claims(req);
    const body = req.body as z.infer<typeof CreateDelegation>;
    const from = body.validFrom ? new Date(body.validFrom) : new Date();
    const to = new Date(body.validTo);
    if (body.toOfficerId === c.sub) throw new HttpError(400, "cannot delegate to yourself");
    if (to <= from) throw new HttpError(400, "validTo must be after validFrom");
    if (to <= new Date()) throw new HttpError(400, "validTo must be in the future");

    const row = await db.transaction(async (tx) => {
      // Lock both officers so concurrent delegations cannot form a chain.
      const locked = await tx
        .select()
        .from(users)
        .where(inArray(users.id, [c.sub, body.toOfficerId]))
        .orderBy(asc(users.id))
        .for("update");
      const target = locked.find((u) => u.id === body.toOfficerId);
      if (!target || target.role !== "DISTRICT_OFFICER" || target.districtId !== c.districtId) {
        throw new HttpError(400, "delegate must be a district officer in your district");
      }
      if ((await overlapping(tx, c.sub, "from", from, to)).length) throw conflict("you already have a delegation in that window");
      if ((await overlapping(tx, c.sub, "to", from, to)).length) throw conflict("you are a delegate in that window; delegations cannot chain");
      if ((await overlapping(tx, body.toOfficerId, "from", from, to)).length) throw conflict("that officer is away in that window");

      const startsNow = from <= new Date();
      let inserted: Delegation;
      try {
        [inserted] = (await tx
          .insert(delegations)
          .values({
            fromOfficerId: c.sub,
            toOfficerId: body.toOfficerId,
            validFrom: body.validFrom ? from : sql`now()`,
            validTo: to,
            startedEmitted: startsNow,
          })
          .returning()) as [Delegation];
      } catch (err) {
        const code = ((err as { cause?: { code?: string } }).cause ?? (err as { code?: string }))?.code;
        if (code === "23P01") throw conflict("you already have a delegation in that window");
        throw err;
      }
      if (startsNow) await emit(tx, "delegation.started", delegationAgg(inserted), delegationPayload(inserted), actorOf(c));
      return inserted;
    });
    res.status(201).json(row);
  });

  r.get("/delegations", async (req, res) => {
    const c = claims(req);
    const where = c.role === "STATE_OFFICE" ? undefined : or(eq(delegations.fromOfficerId, c.sub), eq(delegations.toOfficerId, c.sub));
    res.json(await db.select().from(delegations).where(where).orderBy(asc(delegations.validFrom)));
  });

  // FR-13: revoke early. The delegating officer or the state office.
  r.post("/delegations/:id/revoke", validate("params", IdParams), async (req, res) => {
    const c = claims(req);
    const { id } = req.params as z.infer<typeof IdParams>;
    const row = await db.transaction(async (tx) => {
      const [d] = await tx.select().from(delegations).where(eq(delegations.id, id)).for("update");
      if (!d) throw notFound("delegation not found");
      if (d.fromOfficerId !== c.sub && c.role !== "STATE_OFFICE") throw forbidden("only the delegating officer or the state office can revoke");
      const [updated] = await tx
        .update(delegations)
        .set({ revokedAt: sql`now()`, startedEmitted: true, endedEmitted: true, version: d.version + 1 })
        .where(and(eq(delegations.id, id), isNull(delegations.revokedAt), sql`${delegations.validTo} > now()`))
        .returning();
      if (!updated) throw conflict("delegation has already ended");
      // Only announce an end for a delegation that had started.
      if (d.startedEmitted && !d.endedEmitted) await emit(tx, "delegation.ended", delegationAgg(updated), delegationPayload(updated), actorOf(c));
      return updated;
    });
    res.json(row);
  });

  // FR-16 (part): tasks nobody could take, waiting for the state office.
  r.get("/tasks/stuck", requireRole("STATE_OFFICE"), async (_req, res) => {
    res.json(
      await db
        .select()
        .from(reviewTasks)
        .where(and(eq(reviewTasks.status, "OPEN"), isNull(reviewTasks.assigneeId)))
        .orderBy(asc(reviewTasks.dueAt)),
    );
  });

  // The state office moves a task to an available officer. It never casts the vote itself.
  r.post("/tasks/:taskId/reassign", requireRole("STATE_OFFICE"), validate("params", TaskParams), validate("body", ReassignBody), async (req, res) => {
    const c = claims(req);
    const { taskId } = req.params as z.infer<typeof TaskParams>;
    const { toUserId } = req.body as z.infer<typeof ReassignBody>;
    const row = await db.transaction(async (tx) => {
      const [peek] = await tx.select({ batchId: reviewTasks.batchId }).from(reviewTasks).where(eq(reviewTasks.id, taskId));
      if (!peek) throw notFound("task not found");
      const batch = await loadBatch(tx, peek.batchId, true); // same lock order as decisions: batch, then task
      const [task] = await tx.select().from(reviewTasks).where(eq(reviewTasks.id, taskId)).for("update");
      if (task!.status !== "OPEN") throw conflict("task is no longer open");
      const available = await availableOfficers(tx, scopeOf(batch, task!.revisionId, task!.stage));
      if (!available.includes(toUserId)) throw conflict("that officer cannot take this task");
      const [updated] = await tx
        .update(reviewTasks)
        .set({ assigneeId: toUserId, version: task!.version + 1 })
        .where(eq(reviewTasks.id, taskId))
        .returning();
      await emit(
        tx,
        "task.reassigned",
        taskAgg(updated!),
        { taskId, fromId: task!.assigneeId ?? "STATE_OFFICE", toId: toUserId, cause: "MANUAL" },
        actorOf(c),
      );
      return updated!;
    });
    res.json(row);
  });

  return r;
}
