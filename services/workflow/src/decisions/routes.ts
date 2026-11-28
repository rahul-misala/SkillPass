import { and, asc, eq, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate, type Claims, type Db, type Tx } from "@skillpass/shared";
import type { FeatureDeps } from "../app.js";
import { loadBatch, type Batch } from "../batches/access.js";
import { transition } from "../batches/transition.js";
import {
  batchRevisions,
  centres,
  courses,
  decisions,
  DecisionKinds,
  eligibilityOverrides,
  revisionCandidates,
  reviewTasks,
  type ReviewStage,
} from "../db/schema.js";
import { actorOf, claims, emit } from "../http/context.js";
import { conflict, forbidden, isUniqueViolation, notFound } from "../http/errors.js";
import { DISTRICT_VOTES_REQUIRED, dueAt, VOTES_FOR_STAGE, type SlaConfig } from "../policy.js";
import { cancelOpenTasks, claimTask, openTasks } from "../tasks/assign.js";

const BatchParams = z.object({ batchId: z.uuid() });
const reason = z.string().trim().min(1).max(1000);
const DecisionBody = z
  .object({ decision: z.enum(DecisionKinds), reason: reason.optional() })
  .refine((d) => d.decision === "APPROVE" || d.reason !== undefined, {
    message: "reason is required to return or reject",
    path: ["reason"],
  });
const OverrideBody = z.object({ candidateId: z.string().min(1).max(64), reason });

/** FR-09: who may decide at each review stage. */
const REVIEW = {
  DISTRICT_REVIEW: { stage: "DISTRICT", role: "DISTRICT_OFFICER" },
  QUALITY_REVIEW: { stage: "QUALITY", role: "QUALITY" },
  STATE_REVIEW: { stage: "STATE", role: "STATE_OFFICE" },
} as const satisfies Partial<Record<Batch["stage"], { stage: ReviewStage; role: Claims["role"] }>>;

type DecisionRow = typeof decisions.$inferSelect;
const asEventDecision = (d: DecisionRow) => ({
  officerId: d.actorId,
  stage: d.stage,
  decision: d.decision,
  ...(d.reason ? { reason: d.reason } : {}),
  ...(d.onBehalfOf ? { onBehalfOf: d.onBehalfOf } : {}),
  decidedAt: d.decidedAt.toISOString(),
});

async function currentRevision(tx: Tx, b: Batch) {
  const [rev] = await tx
    .select()
    .from(batchRevisions)
    .where(and(eq(batchRevisions.batchId, b.id), eq(batchRevisions.revision, b.currentRevision)));
  if (!rev) throw new Error(`batch ${b.id} has no revision ${b.currentRevision}`);
  return rev;
}
type Revision = Awaited<ReturnType<typeof currentRevision>>;

/**
 * NN-01, NN-09, A-03, A-07. Everything happens under the batch row lock, so the
 * role/district/stage check, the vote count and the transition see one consistent
 * state; without the lock two concurrent approvals would each count only their own.
 */
export async function recordDecision(db: Db, sla: SlaConfig, batchId: string, c: Claims, body: z.infer<typeof DecisionBody>) {
  return db.transaction(async (tx) => {
    const batch = await loadBatch(tx, batchId, true);
    const review = REVIEW[batch.stage as keyof typeof REVIEW];
    if (!review) throw forbidden(`batch is ${batch.stage}, not awaiting review`);
    if (c.role !== review.role) throw forbidden(`only ${review.role} can decide at ${batch.stage}`);
    if (review.stage === "DISTRICT" && c.districtId !== batch.districtId) throw forbidden("batch is in another district");

    const rev = await currentRevision(tx, batch);
    // FR-13/14, NN-01: only the task's assignee, or their live delegate (DB clock), may act.
    const claim = await claimTask(tx, rev.id, review.stage, c.sub);
    if (!claim) throw forbidden("no open task on this batch is assigned or delegated to you");
    const counted = claim.onBehalfOf ?? c.sub;
    // A-06: one counted vote per officer, whoever casts it.
    const [already] = await tx
      .select({ id: decisions.id })
      .from(decisions)
      .where(
        and(
          eq(decisions.revisionId, rev.id),
          or(eq(decisions.actorId, c.sub), eq(decisions.actorId, counted), eq(decisions.onBehalfOf, counted)),
        ),
      );
    if (already) throw forbidden("this officer has already decided on this revision");

    let row: DecisionRow;
    try {
      [row] = (await tx
        .insert(decisions)
        .values({
          batchId,
          revisionId: rev.id,
          stage: review.stage,
          actorId: c.sub,
          actorRole: c.role,
          onBehalfOf: claim.onBehalfOf,
          decision: body.decision,
          reason: body.reason ?? null,
          ruleVersion: rev.ruleVersion,
        })
        .returning()) as [DecisionRow];
    } catch (err) {
      if (isUniqueViolation(err)) throw forbidden("this officer has already decided on this revision");
      throw err;
    }
    await tx
      .update(reviewTasks)
      .set({ status: "DONE", decisionId: row.id, version: sql`${reviewTasks.version} + 1` })
      .where(and(eq(reviewTasks.id, claim.task.id), eq(reviewTasks.status, "OPEN")));

    const votes = await tx
      .select()
      .from(decisions)
      .where(and(eq(decisions.revisionId, rev.id), eq(decisions.stage, review.stage)))
      .orderBy(asc(decisions.decidedAt));
    const matching = votes.filter((v) => v.decision === body.decision);
    const needed = review.stage === "DISTRICT" ? DISTRICT_VOTES_REQUIRED : 1;
    const agg = (b: Batch) => ({ type: "batch", id: batchId, version: b.version });
    const actor = { ...actorOf(c), ...(claim.onBehalfOf ? { onBehalfOf: claim.onBehalfOf } : {}) };
    let after = batch;

    if (body.decision === "RETURN") {
      // A-03: one send-back is enough; it ends this revision and voids its pending votes.
      after = await transition(tx, batch, { stage: "RETURNED", stageDueAt: null });
      await cancelOpenTasks(tx, rev.id);
      await emit(tx, "batch.returned", agg(after), { batchId, revision: rev.revision, stage: review.stage, reason: body.reason!, actor }, actor);
    } else if (body.decision === "REJECT" && matching.length >= needed) {
      after = await transition(tx, batch, { stage: "REJECTED", stageDueAt: null });
      await cancelOpenTasks(tx, rev.id);
      await emit(
        tx,
        "batch.rejected",
        agg(after),
        {
          batchId,
          revision: rev.revision,
          stage: review.stage,
          reason: body.reason!,
          actors: matching.map((v) => ({ id: v.actorId, role: v.actorRole })),
        },
        actor,
      );
    } else if (body.decision === "APPROVE" && matching.length >= needed) {
      if (review.stage === "STATE") {
        after = await finalApprove(tx, batch, rev);
        await cancelOpenTasks(tx, rev.id);
      } else {
        const [course] = await tx.select().from(courses).where(eq(courses.id, batch.courseId));
        const toQuality = review.stage === "DISTRICT" && rev.candidateCount > course!.qualityThreshold; // A-02
        const next = toQuality ? "QUALITY" : "STATE";
        after = await transition(tx, batch, { stage: `${next}_REVIEW`, stageDueAt: dueAt(sla, next) });
        await cancelOpenTasks(tx, rev.id);
        await openTasks(tx, after, rev.id, next, sla, VOTES_FOR_STAGE[next]);
        await emit(
          tx,
          "batch.stage_changed",
          agg(after),
          { batchId, revision: rev.revision, fromStage: review.stage, toStage: next, decisions: votes.map(asEventDecision) },
          actor,
        );
      }
    } else {
      // No outcome yet. If every task is used up (a split district vote), open a tie-break task.
      const [open] = await tx
        .select({ id: reviewTasks.id })
        .from(reviewTasks)
        .where(and(eq(reviewTasks.revisionId, rev.id), eq(reviewTasks.stage, review.stage), eq(reviewTasks.status, "OPEN")));
      if (!open) await openTasks(tx, batch, rev.id, review.stage, sla, 1);
    }
    return { decision: row, stage: after.stage, version: after.version };
  });
}

/**
 * FR-15, NN-04: the final approval certifies eligible candidates plus those with a
 * recorded state override, and carries every candidate's full data (event-carried state).
 */
async function finalApprove(tx: Tx, batch: Batch, rev: Revision): Promise<Batch> {
  const candidates = await tx
    .select()
    .from(revisionCandidates)
    .where(eq(revisionCandidates.revisionId, rev.id))
    .orderBy(asc(revisionCandidates.candidateId));
  const overrides = new Map(
    (await tx.select().from(eligibilityOverrides).where(eq(eligibilityOverrides.revisionId, rev.id))).map((o) => [o.candidateId, o]),
  );
  const certifiable = candidates.filter((x) => x.eligible || overrides.has(x.candidateId));
  if (certifiable.length === 0) throw conflict("no eligible or overridden candidate to certify; return or reject instead");

  const chain = await tx
    .select()
    .from(decisions)
    .where(and(eq(decisions.revisionId, rev.id), eq(decisions.decision, "APPROVE")))
    .orderBy(asc(decisions.decidedAt));
  const after = await transition(tx, batch, { stage: "APPROVED", stageDueAt: null });
  const stateActor = chain.find((d) => d.stage === "STATE")!;
  const [centre] = await tx.select({ name: centres.name }).from(centres).where(eq(centres.id, batch.centreId));
  await emit(
    tx,
    "batch.approved",
    { type: "batch", id: batch.id, version: after.version },
    {
      batchId: batch.id,
      revision: rev.revision,
      courseId: batch.courseId,
      ruleVersion: rev.ruleVersion,
      centreId: batch.centreId,
      ...(centre ? { centreName: centre.name } : {}),
      candidates: certifiable.map((x) => {
        const o = overrides.get(x.candidateId);
        return {
          candidateId: x.candidateId,
          name: x.name,
          dob: x.dob,
          phone: x.phone,
          result: {
            attendancePct: x.attendancePct,
            theoryMarks: x.theoryMarks,
            practicalMarks: x.practicalMarks,
            eligible: x.eligible,
            reasons: x.reasons,
            ruleVersion: x.ruleVersion,
          },
          ...(o ? { override: { actor: { id: o.actorId, role: "STATE_OFFICE" as const }, reason: o.reason } } : {}),
        };
      }),
      approvalChain: chain.map(asEventDecision),
    },
    { id: stateActor.actorId, role: stateActor.actorRole },
  );
  return after;
}

export function decisionsRouter({ db, jwtSecret, sla }: FeatureDeps): Router {
  const r = Router();
  r.use("/batches", requireAuth(jwtSecret));

  r.post("/batches/:batchId/decisions", validate("params", BatchParams), validate("body", DecisionBody), async (req, res) => {
    const { batchId } = req.params as z.infer<typeof BatchParams>;
    res.status(201).json(await recordDecision(db, sla, batchId, claims(req), req.body as z.infer<typeof DecisionBody>));
  });

  // FR-15: override one ineligible candidate, state office only, at STATE_REVIEW only.
  r.post(
    "/batches/:batchId/overrides",
    requireRole("STATE_OFFICE"),
    validate("params", BatchParams),
    validate("body", OverrideBody),
    async (req, res) => {
      const { batchId } = req.params as z.infer<typeof BatchParams>;
      const { candidateId, reason: why } = req.body as z.infer<typeof OverrideBody>;
      const c = claims(req);
      const row = await db.transaction(async (tx) => {
        const batch = await loadBatch(tx, batchId, true);
        if (batch.stage !== "STATE_REVIEW") throw forbidden("overrides are only allowed at STATE_REVIEW");
        const rev = await currentRevision(tx, batch);
        const [cand] = await tx
          .select()
          .from(revisionCandidates)
          .where(and(eq(revisionCandidates.revisionId, rev.id), eq(revisionCandidates.candidateId, candidateId)));
        if (!cand) throw notFound("candidate not in this revision");
        if (cand.eligible) throw conflict("candidate is already eligible");
        const [existing] = await tx
          .select()
          .from(eligibilityOverrides)
          .where(and(eq(eligibilityOverrides.revisionId, rev.id), eq(eligibilityOverrides.candidateId, candidateId)));
        if (existing) throw conflict("candidate already overridden");
        const [inserted] = await tx
          .insert(eligibilityOverrides)
          .values({ revisionId: rev.id, candidateId, actorId: c.sub, reason: why })
          .returning();
        return inserted!;
      });
      res.status(201).json(row);
    },
  );
  return r;
}
