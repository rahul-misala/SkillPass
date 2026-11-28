import { and, eq, isNull, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "@skillpass/shared";
import { batches, delegations, districts, reviewTasks } from "../db/schema.js";
import { emit } from "../http/context.js";
import { REASSIGN_AT } from "../policy.js";
import { availableOfficers, scopeOf, taskAgg } from "./assign.js";
import { delegationAgg } from "./routes.js";

const SYSTEM = { id: "sla-scheduler", role: "SYSTEM" } as const;
const BATCH = 100;

type TaskRow = typeof reviewTasks.$inferSelect;
type BatchRow = typeof batches.$inferSelect;

/**
 * Claim due rows with FOR UPDATE SKIP LOCKED: concurrent schedulers each take
 * different rows and never wait on one another. Every update is also conditional,
 * so a row is acted on once even if a claim were ever repeated.
 */
async function claim(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], where: ReturnType<typeof sql>) {
  const res = await tx.execute<{ id: string }>(sql`
    SELECT t.id FROM review_tasks t
     WHERE t.status = 'OPEN' AND ${where}
     ORDER BY t.due_at
     LIMIT ${BATCH}
       FOR UPDATE SKIP LOCKED`);
  if (res.rows.length === 0) return [];
  const rows: { task: TaskRow; batch: BatchRow }[] = [];
  for (const { id } of res.rows) {
    const [row] = await tx.select().from(reviewTasks).innerJoin(batches, eq(batches.id, reviewTasks.batchId)).where(eq(reviewTasks.id, id));
    rows.push({ task: row!.review_tasks, batch: row!.batches });
  }
  return rows;
}

/** A-04/A-05: past the deadline, go to the district's senior officer, else the state office. */
async function escalateOverdue(db: Db): Promise<number> {
  return db.transaction(async (tx) => {
    let n = 0;
    for (const { task, batch } of await claim(tx, sql`t.escalated_at IS NULL AND t.due_at <= now()`)) {
      let target: string | null = null;
      if (task.stage === "DISTRICT") {
        const [d] = await tx.select({ senior: districts.seniorOfficerId }).from(districts).where(eq(districts.id, batch.districtId));
        if (d?.senior && (await availableOfficers(tx, scopeOf(batch, task.revisionId, task.stage))).includes(d.senior)) target = d.senior;
      }
      const [updated] = await tx
        .update(reviewTasks)
        .set({ assigneeId: target, escalatedAt: sql`now()`, version: task.version + 1 })
        .where(and(eq(reviewTasks.id, task.id), eq(reviewTasks.status, "OPEN"), isNull(reviewTasks.escalatedAt)))
        .returning();
      if (!updated) continue;
      const [{ overdue }] = (await tx.execute<{ overdue: number }>(
        sql`SELECT floor(extract(epoch FROM now() - ${task.dueAt.toISOString()}::timestamptz))::int AS overdue`,
      )).rows as [{ overdue: number }];
      await emit(
        tx,
        "task.escalated",
        taskAgg(updated),
        { taskId: task.id, batchId: task.batchId, escalatedTo: target ?? "STATE_OFFICE", overdueBy: Math.max(0, overdue) },
        SYSTEM,
      );
      n++;
    }
    return n;
  });
}

/** A-05: once 75% of the SLA has passed, move the task once to the least-loaded available colleague. */
async function reassignLate(db: Db): Promise<number> {
  return db.transaction(async (tx) => {
    let n = 0;
    const due = sql`t.assignee_id IS NOT NULL AND t.sla_reassigned_at IS NULL AND t.escalated_at IS NULL
      AND now() < t.due_at AND now() >= t.created_at + (t.due_at - t.created_at) * ${REASSIGN_AT}`;
    for (const { task, batch } of await claim(tx, due)) {
      const [to] = await availableOfficers(tx, scopeOf(batch, task.revisionId, task.stage));
      const [updated] = await tx
        .update(reviewTasks)
        .set({ assigneeId: to ?? task.assigneeId, slaFromId: to ? task.assigneeId : null, slaReassignedAt: sql`now()`, version: task.version + 1 })
        .where(and(eq(reviewTasks.id, task.id), eq(reviewTasks.status, "OPEN"), isNull(reviewTasks.slaReassignedAt)))
        .returning();
      if (!updated || !to) continue; // nobody free: it stays put and escalates at the deadline
      await emit(tx, "task.reassigned", taskAgg(updated), { taskId: task.id, fromId: task.assigneeId!, toId: to, cause: "SLA" }, SYSTEM);
      n++;
    }
    return n;
  });
}

/** FR-13: announce delegations whose window opened or closed on its own. */
async function delegationLifecycle(db: Db): Promise<number> {
  return db.transaction(async (tx) => {
    let n = 0;
    const starting = await tx.execute<{ id: string }>(sql`
      SELECT id FROM delegations WHERE NOT started_emitted AND revoked_at IS NULL AND valid_from <= now()
       FOR UPDATE SKIP LOCKED LIMIT ${BATCH}`);
    for (const { id } of starting.rows) {
      const [d] = await tx.update(delegations).set({ startedEmitted: true, version: sql`${delegations.version} + 1` }).where(eq(delegations.id, id)).returning();
      await emit(tx, "delegation.started", delegationAgg(d!), payload(d!), SYSTEM);
      n++;
    }
    const ending = await tx.execute<{ id: string }>(sql`
      SELECT id FROM delegations WHERE started_emitted AND NOT ended_emitted AND revoked_at IS NULL AND valid_to <= now()
       FOR UPDATE SKIP LOCKED LIMIT ${BATCH}`);
    for (const { id } of ending.rows) {
      const [d] = await tx.update(delegations).set({ endedEmitted: true, version: sql`${delegations.version} + 1` }).where(eq(delegations.id, id)).returning();
      await emit(tx, "delegation.ended", delegationAgg(d!), payload(d!), SYSTEM);
      n++;
    }
    return n;
  });
}

const payload = (d: typeof delegations.$inferSelect) => ({
  delegationId: d.id,
  fromOfficerId: d.fromOfficerId,
  toOfficerId: d.toOfficerId,
  validFrom: d.validFrom.toISOString(),
  validTo: d.validTo.toISOString(),
});

/** One scheduler pass. Safe to run from many instances at once. */
export async function runSlaOnce(db: Db, log: Logger) {
  const escalated = await escalateOverdue(db);
  const reassigned = await reassignLate(db);
  const delegationEvents = await delegationLifecycle(db);
  if (escalated || reassigned || delegationEvents) log.info({ escalated, reassigned, delegationEvents }, "sla pass");
  return { escalated, reassigned, delegationEvents };
}

/** Poll every `everyMs`; a pass never overlaps the previous one in this process. */
export function startSlaScheduler(db: Db, log: Logger, everyMs: number) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runSlaOnce(db, log)
      .catch((err) => log.error({ err }, "sla pass failed"))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  return { stop: () => clearInterval(timer) };
}
