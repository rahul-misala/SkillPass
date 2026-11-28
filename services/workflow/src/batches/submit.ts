import { asc, eq } from "drizzle-orm";
import type { Claims, Db } from "@skillpass/shared";
import { batchCandidates, batchRevisions, revisionCandidates } from "../db/schema.js";
import { actorOf, emit } from "../http/context.js";
import { conflict } from "../http/errors.js";
import { dueAt, VOTES_FOR_STAGE, type SlaConfig } from "../policy.js";
import { openTasks } from "../tasks/assign.js";
import { evaluate } from "../rules/definition.js";
import { latestRule } from "../rules/routes.js";
import { assertOwnCentre, EDITABLE, loadBatch } from "./access.js";
import { transition } from "./transition.js";

/**
 * FR-07/08, A-01: submit or resubmit. Pins the rule version current now, freezes
 * candidates and eligibility into a new revision, and moves to DISTRICT_REVIEW.
 */
export async function submitBatch(db: Db, sla: SlaConfig, batchId: string, c: Claims) {
  return db.transaction(async (tx) => {
    const batch = await loadBatch(tx, batchId, true);
    assertOwnCentre(c, batch);
    if (!EDITABLE.includes(batch.stage)) throw conflict(`batch is ${batch.stage}; only DRAFT or RETURNED can be submitted`);
    const rows = await tx.select().from(batchCandidates).where(eq(batchCandidates.batchId, batchId)).orderBy(asc(batchCandidates.candidateId));
    if (rows.length === 0) throw conflict("batch has no candidates");
    const rule = await latestRule(tx, batch.courseId);
    if (!rule) throw conflict("course has no rule yet");

    const judged = rows.map((row) => ({ row, ...evaluate(rule.definition, row) }));
    const eligibleCount = judged.filter((j) => j.eligible).length;
    const revision = batch.currentRevision + 1;
    const [rev] = await tx
      .insert(batchRevisions)
      .values({
        batchId,
        revision,
        courseId: batch.courseId,
        ruleVersion: rule.version,
        submittedBy: c.sub,
        candidateCount: rows.length,
        eligibleCount,
      })
      .returning();
    await tx.insert(revisionCandidates).values(
      judged.map(({ row, eligible, reasons }) => ({
        revisionId: rev!.id,
        candidateId: row.candidateId,
        name: row.name,
        dob: row.dob,
        phone: row.phone,
        attendancePct: row.attendancePct,
        theoryMarks: row.theoryMarks,
        practicalMarks: row.practicalMarks,
        ruleVersion: rule.version,
        eligible,
        reasons,
      })),
    );
    const updated = await transition(tx, batch, {
      stage: "DISTRICT_REVIEW",
      currentRevision: revision,
      stageDueAt: dueAt(sla, "DISTRICT"),
    });
    // FR-11/14: one task per required district vote.
    await openTasks(tx, updated, rev!.id, "DISTRICT", sla, VOTES_FOR_STAGE.DISTRICT);
    await emit(
      tx,
      "batch.submitted",
      { type: "batch", id: batchId, version: updated.version },
      {
        batchId,
        revision,
        centreId: batch.centreId,
        districtId: batch.districtId,
        courseId: batch.courseId,
        ruleVersion: rule.version,
        candidateCount: rows.length,
        eligibleCount,
      },
      actorOf(c),
    );
    return updated;
  });
}
