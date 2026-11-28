import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { enqueue, makeEnvelope, type Db, type EventPayload, type EventType, type HandlerMap, type Tx } from "@skillpass/shared";
import { partnerEndpoints, webhookAttempts, webhooks } from "../db/schema.js";
import { DEFAULT_WORKER_POLICY, type WebhookPolicy, type WorkerPolicy } from "../policy.js";
import { afterWebhookFailure, buildWebhookBody, signatureHeaders } from "./sign.js";

type Webhook = typeof webhooks.$inferSelect;
type Outcome = { kind: "DELIVERED"; httpStatus: number } | { kind: "FAILED" | "TIMEOUT"; httpStatus?: number; error: string };

/** Inbox handler: one webhook per (partnerId, sourceEventId); body frozen here. */
export function webhookHandlers(deps: { clock: () => Date; policy: WebhookPolicy }): HandlerMap {
  return {
    "partner.webhook.requested": async (tx, event) => {
      const p = event.payload;
      const id = randomUUID();
      const now = deps.clock();
      await tx
        .insert(webhooks)
        .values({
          id,
          partnerId: p.partnerId,
          sourceEventId: p.sourceEventId,
          body: buildWebhookBody({
            webhookId: id,
            occurredAt: event.occurredAt,
            certificateNumber: p.certificateNumber,
            newStatus: p.newStatus,
            ...(p.replacedByNumber ? { replacedByNumber: p.replacedByNumber } : {}),
          }),
          status: "PENDING",
          nextAttemptAt: now,
          deadlineAt: new Date(now.getTime() + deps.policy.windowMs),
          correlationId: event.correlationId,
          causationId: event.eventId,
        })
        .onConflictDoNothing();
    },
  };
}

export interface WebhookWorkerDeps {
  db: Db;
  log: Logger;
  clock: () => Date;
  policy: WebhookPolicy;
  worker?: Partial<WorkerPolicy>;
  random?: () => number;
  fetch?: typeof fetch;
}

export interface WebhookWorker {
  tick(): Promise<number>;
  start(pollMs?: number): void;
  stop(): Promise<void>;
}

/** Same scheduling model as deliveries: rows are work items, SKIP LOCKED + lease, I/O outside the tx. */
export function createWebhookWorker(deps: WebhookWorkerDeps): WebhookWorker {
  const { db, log, clock, policy } = deps;
  const wp = { ...DEFAULT_WORKER_POLICY, ...deps.worker };
  const doFetch = deps.fetch ?? fetch;

  function emit<K extends EventType>(tx: Tx, type: K, w: Webhook, payload: EventPayload<K>) {
    return enqueue(
      tx,
      makeEnvelope({
        type,
        aggregateType: "webhook",
        aggregateId: w.id,
        aggregateVersion: w.version,
        correlationId: w.correlationId,
        causationId: w.causationId,
        payload,
      }),
    );
  }

  async function update(tx: Tx, w: Webhook, set: Partial<typeof webhooks.$inferInsert>): Promise<Webhook> {
    const [row] = await tx
      .update(webhooks)
      .set({ ...set, version: sql`${webhooks.version} + 1`, updatedAt: clock() })
      .where(eq(webhooks.id, w.id))
      .returning();
    return row!;
  }

  async function reclaimLeases(now: Date) {
    await db
      .update(webhooks)
      .set({
        status: "PENDING",
        attempts: sql`${webhooks.attempts} - 1`,
        nextAttemptAt: now,
        leaseUntil: null,
        version: sql`${webhooks.version} + 1`,
        updatedAt: now,
      })
      .where(and(eq(webhooks.status, "SENDING"), lte(webhooks.leaseUntil, now)));
  }

  async function claim(now: Date): Promise<Webhook[]> {
    const due = db
      .select({ id: webhooks.id })
      .from(webhooks)
      .where(and(eq(webhooks.status, "PENDING"), lte(webhooks.nextAttemptAt, now)))
      .orderBy(asc(webhooks.nextAttemptAt))
      .limit(wp.batchSize)
      .for("update", { skipLocked: true });
    return db
      .update(webhooks)
      .set({
        status: "SENDING",
        attempts: sql`${webhooks.attempts} + 1`,
        leaseUntil: new Date(now.getTime() + wp.leaseMs),
        version: sql`${webhooks.version} + 1`,
        updatedAt: now,
      })
      .where(inArray(webhooks.id, due))
      .returning();
  }

  async function post(url: string, secret: string, w: Webhook): Promise<Outcome> {
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: signatureHeaders({ secret, eventId: w.id, body: w.body, now: clock() }),
        body: w.body,
        signal: AbortSignal.timeout(wp.httpTimeoutMs),
      });
      await res.arrayBuffer().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) return { kind: "DELIVERED", httpStatus: res.status };
      return { kind: "FAILED", httpStatus: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError") return { kind: "TIMEOUT", error: "timeout" };
      return { kind: "FAILED", error: (err as Error)?.message ?? String(err) };
    }
  }

  async function finish(claimed: Webhook, outcome: Outcome, startedAt: Date, noEndpoint = false) {
    const now = clock();
    await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(webhooks).where(eq(webhooks.id, claimed.id)).for("update");
      if (!cur || cur.status !== "SENDING" || cur.version !== claimed.version) {
        log.warn({ webhookId: claimed.id }, "stale webhook result ignored (lease was reclaimed)");
        return;
      }
      await tx.insert(webhookAttempts).values({
        webhookId: cur.id,
        attemptNo: cur.attempts,
        startedAt,
        finishedAt: now,
        outcome: outcome.kind,
        httpStatus: outcome.httpStatus ?? null,
        error: outcome.kind === "DELIVERED" ? null : outcome.error,
      });
      if (outcome.kind === "DELIVERED") {
        const row = await update(tx, cur, { status: "DELIVERED", deliveredAt: now, leaseUntil: null, lastError: null });
        await emit(tx, "webhook.delivered", row, { partnerId: row.partnerId, webhookId: row.id, attempts: row.attempts });
        return;
      }
      const next = noEndpoint ? ({ status: "DEAD_LETTERED" } as const) : afterWebhookFailure(cur, now, policy, deps.random);
      if (next.status === "PENDING") {
        await update(tx, cur, { status: "PENDING", nextAttemptAt: next.nextAttemptAt, leaseUntil: null, lastError: outcome.error });
        return;
      }
      const row = await update(tx, cur, { status: "DEAD_LETTERED", leaseUntil: null, nextAttemptAt: null, lastError: outcome.error });
      log.error({ webhookId: row.id, partnerId: row.partnerId, err: outcome.error }, "webhook dead-lettered");
      await emit(tx, "webhook.dead_lettered", row, { partnerId: row.partnerId, webhookId: row.id, lastError: outcome.error });
    });
  }

  async function sendOne(w: Webhook) {
    const startedAt = clock();
    // Endpoint and secret are read per attempt, so a rotated secret or fixed URL is picked up.
    const [ep] = await db
      .select()
      .from(partnerEndpoints)
      .where(and(eq(partnerEndpoints.partnerId, w.partnerId), eq(partnerEndpoints.active, true)));
    if (!ep) return finish(w, { kind: "FAILED", error: "no active partner endpoint" }, startedAt, true);
    const outcome = await post(ep.url, ep.signingSecret, w);
    if (outcome.kind !== "DELIVERED") log.warn({ webhookId: w.id, attempt: w.attempts, err: outcome.error }, "webhook attempt failed");
    await finish(w, outcome, startedAt);
  }

  async function tick(): Promise<number> {
    const now = clock();
    await reclaimLeases(now);
    const claimed = await claim(now);
    await Promise.all(
      claimed.map((w) => sendOne(w).catch((err: unknown) => log.error({ err, webhookId: w.id }, "webhook finalisation failed"))),
    );
    return claimed.length;
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  return {
    tick,
    start(pollMs = 1_000) {
      const loop = () => {
        if (stopped) return;
        running = tick()
          .catch((err: unknown) => log.error({ err }, "webhook worker tick failed"))
          .finally(() => {
            if (!stopped) timer = setTimeout(loop, pollMs);
          });
      };
      loop();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
