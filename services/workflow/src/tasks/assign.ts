import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@skillpass/shared";
import type { Batch } from "../batches/access.js";
import { reviewTasks, type ReviewStage } from "../db/schema.js";
import { emit } from "../http/context.js";
import { ROLE_FOR_STAGE, type SlaConfig } from "../policy.js";

export interface TaskScope {
  revisionId: string;
  stage: ReviewStage;
  /** District stage only: candidates must belong to this district. */
  districtId: string | null;
}

export const scopeOf = (batch: Batch, revisionId: string, stage: ReviewStage): TaskScope => ({
  revisionId,
  stage,
  districtId: stage === "DISTRICT" ? batch.districtId : null,
});

/**
 * A-05/A-06: officers who could take a task on this revision, least loaded first.
 * Excludes anyone who already voted on the revision (directly or through a delegate),
 * anyone holding an open task on it, anyone a task on it was taken from for lateness,
 * and anyone away on a live delegation (DB clock).
 */
export async function availableOfficers(tx: Tx, s: TaskScope): Promise<string[]> {
  const res = await tx.execute<{ id: string }>(sql`
    SELECT u.id
      FROM users u
     WHERE u.role = ${ROLE_FOR_STAGE[s.stage]}::user_role
       AND (${s.districtId}::uuid IS NULL OR u.district_id = ${s.districtId}::uuid)
       AND NOT EXISTS (SELECT 1 FROM decisions d
                        WHERE d.revision_id = ${s.revisionId} AND (d.actor_id = u.id OR d.on_behalf_of = u.id))
       AND NOT EXISTS (SELECT 1 FROM review_tasks t
                        WHERE t.revision_id = ${s.revisionId} AND t.status = 'OPEN' AND t.assignee_id = u.id)
       AND NOT EXISTS (SELECT 1 FROM review_tasks t
                        WHERE t.revision_id = ${s.revisionId} AND t.sla_from_id = u.id)
       AND NOT EXISTS (SELECT 1 FROM delegations g
                        WHERE g.from_officer_id = u.id AND g.revoked_at IS NULL
                          AND g.valid_from <= now() AND now() < g.valid_to)
     ORDER BY (SELECT count(*) FROM review_tasks t WHERE t.assignee_id = u.id AND t.status = 'OPEN'), u.email`);
  return res.rows.map((r) => r.id);
}

type TaskRow = typeof reviewTasks.$inferSelect;
export const taskAgg = (t: Pick<TaskRow, "id" | "version">) => ({ type: "task", id: t.id, version: t.version });

/**
 * Open `count` tasks at `stage` for the batch's revision. Each goes to the least-loaded
 * available officer; with nobody available it lands in the state office's stuck list.
 * due_at is computed on the database clock so SLA checks never mix clocks.
 */
export async function openTasks(tx: Tx, batch: Batch, revisionId: string, stage: ReviewStage, sla: SlaConfig, count: number) {
  const scope = scopeOf(batch, revisionId, stage);
  for (let i = 0; i < count; i++) {
    const [assignee] = await availableOfficers(tx, scope);
    const [task] = await tx
      .insert(reviewTasks)
      .values({
        batchId: batch.id,
        revisionId,
        stage,
        assigneeId: assignee ?? null,
        dueAt: sql`now() + make_interval(secs => ${sla[stage]})`,
        escalatedAt: assignee ? null : sql`now()`,
      })
      .returning();
    if (assignee) {
      await emit(tx, "task.assigned", taskAgg(task!), {
        taskId: task!.id,
        batchId: batch.id,
        stage,
        assigneeId: assignee,
        dueAt: task!.dueAt.toISOString(),
      });
    } else {
      await emit(tx, "task.escalated", taskAgg(task!), { taskId: task!.id, batchId: batch.id, escalatedTo: "STATE_OFFICE", overdueBy: 0 });
    }
  }
}

/** Close every open task of a revision (it was returned, rejected, approved or moved on). */
export async function cancelOpenTasks(tx: Tx, revisionId: string): Promise<void> {
  await tx
    .update(reviewTasks)
    .set({ status: "CANCELLED", version: sql`${reviewTasks.version} + 1` })
    .where(and(eq(reviewTasks.revisionId, revisionId), eq(reviewTasks.status, "OPEN")));
}

/**
 * NN-01: the open task the caller may act on, locked. Their own first; otherwise one
 * whose assignee has delegated to them, with the window checked on the database clock.
 */
export async function claimTask(tx: Tx, revisionId: string, stage: ReviewStage, userId: string) {
  const [own] = await tx
    .select()
    .from(reviewTasks)
    .where(
      and(
        eq(reviewTasks.revisionId, revisionId),
        eq(reviewTasks.stage, stage),
        eq(reviewTasks.status, "OPEN"),
        eq(reviewTasks.assigneeId, userId),
      ),
    )
    .for("update");
  if (own) return { task: own, onBehalfOf: null as string | null };
  const res = await tx.execute<{ id: string; assignee_id: string }>(sql`
    SELECT t.id, t.assignee_id
      FROM review_tasks t
      JOIN delegations g ON g.from_officer_id = t.assignee_id
     WHERE t.revision_id = ${revisionId} AND t.stage = ${stage} AND t.status = 'OPEN'
       AND g.to_officer_id = ${userId} AND g.revoked_at IS NULL
       AND g.valid_from <= now() AND now() < g.valid_to
     ORDER BY t.due_at
     LIMIT 1
       FOR UPDATE OF t`);
  const row = res.rows[0];
  if (!row) return null;
  const [task] = await tx.select().from(reviewTasks).where(eq(reviewTasks.id, row.id));
  return { task: task!, onBehalfOf: row.assignee_id };
}
