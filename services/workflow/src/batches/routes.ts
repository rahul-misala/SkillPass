import { and, asc, desc, eq, sql } from "drizzle-orm";
import express, { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate } from "@skillpass/shared";
import type { FeatureDeps } from "../app.js";
import {
  batchCandidates,
  batches,
  batchRevisions,
  centres,
  courses,
  decisions,
  eligibilityOverrides,
  revisionCandidates,
  reviewTasks,
} from "../db/schema.js";
import { claims } from "../http/context.js";
import { conflict, HttpError, notFound } from "../http/errors.js";
import { evaluate } from "../rules/definition.js";
import { latestRule } from "../rules/routes.js";
import { assertOwnCentre, assertView, canView, EDITABLE, loadBatch } from "./access.js";
import { parseCandidatesCsv } from "./csv.js";
import { submitBatch } from "./submit.js";

const BatchParams = z.object({ batchId: z.uuid() });
const CandidateParams = BatchParams.extend({ candidateId: z.string().min(1).max(64) });
const CreateBody = z.object({ courseId: z.uuid() });
const score = z.number().min(0).max(100);
const PatchBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    dob: z.iso.date(),
    phone: z.string().regex(/^\+?[0-9]{10,15}$/),
    attendancePct: score,
    theoryMarks: score,
    practicalMarks: score.nullable(),
  })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, "nothing to change");

export function batchesRouter({ db, jwtSecret, sla }: FeatureDeps): Router {
  const r = Router();
  r.use(["/batches", "/queue"], requireAuth(jwtSecret));

  r.post("/batches", requireRole("CENTRE"), validate("body", CreateBody), async (req, res) => {
    const c = claims(req);
    const { courseId } = req.body as z.infer<typeof CreateBody>;
    const [centre] = await db.select().from(centres).where(eq(centres.id, c.centreId!));
    const [course] = await db.select().from(courses).where(eq(courses.id, courseId));
    if (!centre || !course) throw notFound("centre or course not found");
    const [batch] = await db
      .insert(batches)
      .values({ centreId: centre.id, districtId: centre.districtId, courseId, createdBy: c.sub })
      .returning();
    res.status(201).json(batch);
  });

  r.get("/batches", async (req, res) => {
    const c = claims(req);
    const where =
      c.role === "CENTRE"
        ? eq(batches.centreId, c.centreId!)
        : c.role === "DISTRICT_OFFICER"
          ? eq(batches.districtId, c.districtId!)
          : undefined;
    res.json(await db.select().from(batches).where(where).orderBy(desc(batches.createdAt)));
  });

  // FR-07: current stage plus full history.
  r.get("/batches/:batchId", validate("params", BatchParams), async (req, res) => {
    const { batchId } = req.params as z.infer<typeof BatchParams>;
    const batch = await loadBatch(db, batchId);
    assertView(claims(req), batch);
    const revisions = await db.select().from(batchRevisions).where(eq(batchRevisions.batchId, batchId)).orderBy(asc(batchRevisions.revision));
    const history = await db.select().from(decisions).where(eq(decisions.batchId, batchId)).orderBy(asc(decisions.decidedAt));
    // FR-07: who holds it now.
    const holders = await db
      .select({ taskId: reviewTasks.id, stage: reviewTasks.stage, assigneeId: reviewTasks.assigneeId, dueAt: reviewTasks.dueAt })
      .from(reviewTasks)
      .where(and(eq(reviewTasks.batchId, batchId), eq(reviewTasks.status, "OPEN")))
      .orderBy(asc(reviewTasks.dueAt));
    res.json({ ...batch, revisions, decisions: history, openTasks: holders });
  });

  // FR-04/05: replace the working set from a CSV, all rows or none.
  r.put(
    "/batches/:batchId/candidates",
    validate("params", BatchParams),
    express.text({ type: ["text/csv", "text/plain"], limit: "2mb" }),
    async (req, res) => {
      const { batchId } = req.params as z.infer<typeof BatchParams>;
      const c = claims(req);
      assertOwnCentre(c, await loadBatch(db, batchId));
      if (typeof req.body !== "string") throw new HttpError(415, "send the file as text/csv");
      const parsed = parseCandidatesCsv(req.body);
      if ("errors" in parsed) throw new HttpError(422, "upload rejected", { errors: parsed.errors });
      await db.transaction(async (tx) => {
        const batch = await loadBatch(tx, batchId, true);
        if (!EDITABLE.includes(batch.stage)) throw conflict(`batch is ${batch.stage}; only DRAFT or RETURNED can be edited`);
        await tx.delete(batchCandidates).where(eq(batchCandidates.batchId, batchId));
        await tx.insert(batchCandidates).values(parsed.rows.map((row) => ({ ...row, batchId })));
      });
      res.json({ rows: parsed.rows.length });
    },
  );

  // FR-08: fix one row of a returned (or draft) batch.
  r.patch("/batches/:batchId/candidates/:candidateId", validate("params", CandidateParams), validate("body", PatchBody), async (req, res) => {
    const { batchId, candidateId } = req.params as z.infer<typeof CandidateParams>;
    const c = claims(req);
    const row = await db.transaction(async (tx) => {
      const batch = await loadBatch(tx, batchId, true);
      assertOwnCentre(c, batch);
      if (!EDITABLE.includes(batch.stage)) throw conflict(`batch is ${batch.stage}; only DRAFT or RETURNED can be edited`);
      const [updated] = await tx
        .update(batchCandidates)
        .set(req.body as z.infer<typeof PatchBody>)
        .where(and(eq(batchCandidates.batchId, batchId), eq(batchCandidates.candidateId, candidateId)))
        .returning();
      if (!updated) throw notFound("candidate not found");
      return updated;
    });
    res.json(row);
  });

  // FR-06: eligibility and reasons. Draft: against the current rule. Submitted: the pinned, frozen result.
  r.get("/batches/:batchId/eligibility", validate("params", BatchParams), async (req, res) => {
    const { batchId } = req.params as z.infer<typeof BatchParams>;
    const batch = await loadBatch(db, batchId);
    assertView(claims(req), batch);
    if (EDITABLE.includes(batch.stage)) {
      const rule = await latestRule(db, batch.courseId);
      if (!rule) throw conflict("course has no rule yet");
      const rows = await db.select().from(batchCandidates).where(eq(batchCandidates.batchId, batchId)).orderBy(asc(batchCandidates.candidateId));
      res.json({
        ruleVersion: rule.version,
        pinned: false,
        candidates: rows.map((row) => ({ candidateId: row.candidateId, ...evaluate(rule.definition, row) })),
      });
      return;
    }
    const [rev] = await db
      .select()
      .from(batchRevisions)
      .where(and(eq(batchRevisions.batchId, batchId), eq(batchRevisions.revision, batch.currentRevision)));
    const rows = await db.select().from(revisionCandidates).where(eq(revisionCandidates.revisionId, rev!.id)).orderBy(asc(revisionCandidates.candidateId));
    const overrides = await db.select().from(eligibilityOverrides).where(eq(eligibilityOverrides.revisionId, rev!.id));
    const byCandidate = new Map(overrides.map((o) => [o.candidateId, o]));
    res.json({
      ruleVersion: rev!.ruleVersion,
      pinned: true,
      candidates: rows.map((row) => {
        const o = byCandidate.get(row.candidateId);
        return {
          candidateId: row.candidateId,
          eligible: row.eligible,
          reasons: row.reasons,
          override: o ? { actorId: o.actorId, reason: o.reason } : null,
        };
      }),
    });
  });

  r.post("/batches/:batchId/submit", validate("params", BatchParams), async (req, res) => {
    const { batchId } = req.params as z.infer<typeof BatchParams>;
    res.json(await submitBatch(db, sla, batchId, claims(req)));
  });

  // FR-11/13: my open tasks plus those of officers who delegated to me now, by deadline.
  r.get("/queue", async (req, res) => {
    const c = claims(req);
    if (!["DISTRICT_OFFICER", "QUALITY", "STATE_OFFICE"].includes(c.role)) throw new HttpError(403, "no review queue for this role");
    const rows = await db.execute(sql`
      SELECT t.id AS "taskId", t.batch_id AS "batchId", t.stage, t.due_at AS "dueAt",
             CASE WHEN t.assignee_id = ${c.sub} THEN NULL ELSE t.assignee_id END AS "onBehalfOf"
        FROM review_tasks t
       WHERE t.status = 'OPEN'
         AND (t.assignee_id = ${c.sub}
              OR t.assignee_id IN (SELECT g.from_officer_id FROM delegations g
                                    WHERE g.to_officer_id = ${c.sub} AND g.revoked_at IS NULL
                                      AND g.valid_from <= now() AND now() < g.valid_to))
       ORDER BY t.due_at`);
    res.json(rows.rows);
  });

  return r;
}
