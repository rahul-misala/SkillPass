import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { enqueue, makeEnvelope, type Db, type EventPayload, type EventType, type Tx } from "@skillpass/shared";
import { deliveries, deliveryAttempts, receipts, type Channel } from "../db/schema.js";
import { DEFAULT_WORKER_POLICY, type DeliveryPolicy, type WorkerPolicy } from "../policy.js";
import { afterSend, onLateReceiptSibling, type SendOutcome } from "./decide.js";

type Delivery = typeof deliveries.$inferSelect;

export interface ProviderClient {
  send(channel: Channel, msg: { to: string; text: string }, idempotencyKey: string): Promise<SendOutcome>;
  setCallbackUrl(url: string): void;
}

/** WhatsApp/SMS over HTTP. The same Idempotency-Key is sent on every attempt for a channel. */
export function httpProviderClient(opts: {
  urls: Record<Channel, string>;
  callbackUrl: string;
  timeoutMs: number;
  fetch?: typeof fetch;
}): ProviderClient {
  const doFetch = opts.fetch ?? fetch;
  let callbackUrl = opts.callbackUrl;
  return {
    setCallbackUrl(url) {
      callbackUrl = url;
    },
    async send(channel, msg, idempotencyKey) {
      try {
        const res = await doFetch(`${opts.urls[channel].replace(/\/$/, "")}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
          body: JSON.stringify({ to: msg.to, text: msg.text, callbackUrl }),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        if (!res.ok) return { kind: "failed", error: `HTTP ${res.status}`, httpStatus: res.status };
        const body = (await res.json()) as { messageId?: unknown };
        if (typeof body.messageId !== "string" || !body.messageId) {
          return { kind: "failed", error: "provider response has no messageId", httpStatus: res.status };
        }
        return { kind: "accepted", providerMessageId: body.messageId };
      } catch (err) {
        const name = (err as Error)?.name;
        if (name === "TimeoutError" || name === "AbortError") return { kind: "timeout", error: "provider timeout" };
        return { kind: "failed", error: (err as Error)?.message ?? String(err) };
      }
    },
  };
}

export interface Receipt {
  channel: Channel;
  messageId: string;
  idempotencyKey: string;
  status: "DELIVERED";
}
export type ReceiptResult = "duplicate" | "unmatched" | "recorded" | "delivered" | "late";

export interface DeliveryWorkerDeps {
  db: Db;
  log: Logger;
  clock: () => Date;
  policy: DeliveryPolicy;
  provider: ProviderClient;
  worker?: Partial<WorkerPolicy>;
}

export interface DeliveryWorker {
  /** One scheduling pass: expire receipts, reclaim dead leases, claim due rows and send. */
  tick(): Promise<number>;
  applyReceipt(r: Receipt): Promise<ReceiptResult>;
  setCallbackUrl(url: string): void;
  start(pollMs?: number): void;
  stop(): Promise<void>;
}

/**
 * README 3.3 (long-horizon retries): delivery rows are the work items. Claimed
 * with FOR UPDATE SKIP LOCKED + a lease, the provider call runs OUTSIDE any
 * transaction, and the result is applied with its outbox rows in one transaction.
 * `version` is bumped on every change and doubles as the claim token.
 */
export function createDeliveryWorker(deps: DeliveryWorkerDeps): DeliveryWorker {
  const { db, log, clock, policy, provider } = deps;
  const wp = { ...DEFAULT_WORKER_POLICY, ...deps.worker };

  function emit<K extends EventType>(tx: Tx, type: K, d: Delivery, payload: EventPayload<K>) {
    return enqueue(
      tx,
      makeEnvelope({
        type,
        aggregateType: "delivery",
        aggregateId: d.id,
        aggregateVersion: d.version,
        correlationId: d.correlationId,
        causationId: d.causationId,
        payload,
      }),
    );
  }

  async function update(tx: Tx, d: Delivery, set: Partial<typeof deliveries.$inferInsert>): Promise<Delivery> {
    const [row] = await tx
      .update(deliveries)
      .set({ ...set, version: sql`${deliveries.version} + 1`, updatedAt: clock() })
      .where(eq(deliveries.id, d.id))
      .returning();
    return row!;
  }

  async function markDelivered(tx: Tx, d: Delivery, providerMessageId: string, now: Date) {
    const row = await update(tx, d, {
      status: "DELIVERED",
      providerMessageId,
      deliveredAt: now,
      leaseUntil: null,
      nextAttemptAt: null,
      lastError: null,
    });
    await emit(tx, "notification.delivered", row, {
      certificateId: row.certificateId,
      channel: row.channel,
      providerMessageId,
      deliveredAt: now.toISOString(),
      attempts: Math.max(row.attempts, 1),
    });
  }

  /** The channel has given up: WhatsApp falls back to SMS; SMS ends the delivery as FAILED. */
  async function channelExhausted(tx: Tx, d: Delivery, now: Date) {
    if (d.channel === "WHATSAPP") {
      await tx
        .insert(deliveries)
        .values({
          certificateId: d.certificateId,
          certificateNumber: d.certificateNumber,
          channel: "SMS",
          phone: d.phone,
          body: d.body,
          status: "PENDING",
          maxAttempts: policy.SMS.maxAttempts,
          nextAttemptAt: now,
          idempotencyKey: `notif:${d.certificateId}:SMS`,
          correlationId: d.correlationId,
          causationId: d.causationId,
        })
        .onConflictDoNothing();
      await emit(tx, "notification.channel_failed", d, {
        certificateId: d.certificateId,
        channel: "WHATSAPP",
        lastError: d.lastError ?? "unknown",
        attempts: Math.max(d.attempts, 1),
      });
      return;
    }
    const history = await tx
      .select({ channel: deliveries.channel, outcome: deliveryAttempts.outcome, error: deliveryAttempts.error, at: deliveryAttempts.finishedAt })
      .from(deliveryAttempts)
      .innerJoin(deliveries, eq(deliveries.id, deliveryAttempts.deliveryId))
      .where(eq(deliveries.certificateId, d.certificateId))
      .orderBy(asc(deliveryAttempts.id));
    const attempts = history.map((h) => ({
      channel: h.channel,
      error: h.error ?? (h.outcome === "ACCEPTED" ? "accepted, no delivery receipt" : h.outcome),
      at: h.at.toISOString(),
    }));
    if (attempts.length === 0) attempts.push({ channel: "SMS", error: d.lastError ?? "unknown", at: now.toISOString() });
    await emit(tx, "notification.failed", d, { certificateId: d.certificateId, attempts });
  }

  async function expireReceipts(now: Date) {
    await db.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.status, "AWAITING_RECEIPT"), lte(deliveries.receiptDeadlineAt, now)))
        .limit(wp.batchSize)
        .for("update", { skipLocked: true });
      for (const d of due) {
        const mins = Math.round(policy[d.channel].receiptTimeoutMs / 60_000);
        const row = await update(tx, d, {
          status: "FAILED",
          lastError: `no delivery receipt within ${mins}m`,
          receiptDeadlineAt: null,
        });
        log.info({ deliveryId: d.id, channel: d.channel }, "no receipt in time; channel abandoned");
        await channelExhausted(tx, row, now);
      }
    });
  }

  /**
   * A worker died mid-call. The outcome is unknown, so the attempt is handed
   * back (attempts - 1); resending is safe because the idempotency key is reused.
   */
  async function reclaimLeases(now: Date) {
    const reclaimed = await db
      .update(deliveries)
      .set({
        status: "PENDING",
        attempts: sql`${deliveries.attempts} - 1`,
        nextAttemptAt: now,
        leaseUntil: null,
        version: sql`${deliveries.version} + 1`,
        updatedAt: now,
      })
      .where(and(eq(deliveries.status, "SENDING"), lte(deliveries.leaseUntil, now)))
      .returning({ id: deliveries.id });
    if (reclaimed.length) log.warn({ count: reclaimed.length }, "reclaimed expired delivery leases");
  }

  async function claim(now: Date): Promise<Delivery[]> {
    const due = db
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(and(eq(deliveries.status, "PENDING"), lte(deliveries.nextAttemptAt, now)))
      .orderBy(asc(deliveries.nextAttemptAt))
      .limit(wp.batchSize)
      .for("update", { skipLocked: true });
    return db
      .update(deliveries)
      .set({
        status: "SENDING",
        attempts: sql`${deliveries.attempts} + 1`,
        leaseUntil: new Date(now.getTime() + wp.leaseMs),
        version: sql`${deliveries.version} + 1`,
        updatedAt: now,
      })
      .where(inArray(deliveries.id, due))
      .returning();
  }

  async function finish(claimed: Delivery, outcome: SendOutcome, startedAt: Date) {
    const now = clock();
    await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(deliveries).where(eq(deliveries.id, claimed.id)).for("update");
      if (!cur || cur.status !== "SENDING" || cur.version !== claimed.version) {
        log.warn({ deliveryId: claimed.id }, "stale send result ignored (lease was reclaimed)");
        return;
      }
      await tx.insert(deliveryAttempts).values({
        deliveryId: cur.id,
        attemptNo: cur.attempts,
        startedAt,
        finishedAt: now,
        outcome: outcome.kind === "accepted" ? "ACCEPTED" : outcome.kind === "timeout" ? "TIMEOUT" : "FAILED",
        httpStatus: outcome.kind === "accepted" ? 202 : (outcome.httpStatus ?? null),
        error: outcome.kind === "accepted" ? null : outcome.error,
        providerMessageId: outcome.kind === "accepted" ? outcome.providerMessageId : null,
      });

      const next = afterSend(cur, outcome, now, policy);
      if (next.status === "AWAITING_RECEIPT") {
        // The receipt may have beaten the HTTP response.
        const [early] = await tx.select().from(receipts).where(eq(receipts.deliveryId, cur.id)).limit(1);
        if (early) return markDelivered(tx, cur, next.providerMessageId, now);
        await update(tx, cur, {
          status: "AWAITING_RECEIPT",
          providerMessageId: next.providerMessageId,
          receiptDeadlineAt: next.receiptDeadlineAt,
          leaseUntil: null,
          lastError: null,
        });
      } else if (next.status === "PENDING") {
        await update(tx, cur, { status: "PENDING", nextAttemptAt: next.nextAttemptAt, leaseUntil: null, lastError: next.lastError });
      } else {
        const row = await update(tx, cur, { status: "FAILED", leaseUntil: null, lastError: next.lastError });
        await channelExhausted(tx, row, now);
      }
    });
  }

  async function sendOne(d: Delivery) {
    const startedAt = clock();
    const outcome = await provider.send(d.channel, { to: d.phone, text: d.body }, d.idempotencyKey);
    if (outcome.kind !== "accepted") log.warn({ deliveryId: d.id, channel: d.channel, attempt: d.attempts, err: outcome.error }, "send failed");
    await finish(d, outcome, startedAt);
  }

  async function tick(): Promise<number> {
    const now = clock();
    await expireReceipts(now);
    await reclaimLeases(now);
    const claimed = await claim(now);
    await Promise.all(
      claimed.map((d) => sendOne(d).catch((err: unknown) => log.error({ err, deliveryId: d.id }, "send finalisation failed"))),
    );
    return claimed.length;
  }

  async function applyReceipt(r: Receipt): Promise<ReceiptResult> {
    const now = clock();
    return db.transaction(async (tx) => {
      const [d] = await tx.select().from(deliveries).where(eq(deliveries.idempotencyKey, r.idempotencyKey)).for("update");
      const late = d?.status === "FAILED" || d?.status === "CANCELLED";
      const inserted = await tx
        .insert(receipts)
        .values({ channel: r.channel, providerMessageId: r.messageId, deliveryId: d?.id ?? null, status: r.status, late, receivedAt: now })
        .onConflictDoNothing()
        .returning({ id: receipts.providerMessageId });
      if (inserted.length === 0) return "duplicate";
      if (!d || d.channel !== r.channel) {
        log.warn({ receipt: r }, "receipt for unknown delivery recorded");
        return "unmatched";
      }
      // SENDING: finish() will see this receipt. DELIVERED: nothing more to do.
      if (d.status === "SENDING" || d.status === "DELIVERED") return "recorded";

      await markDelivered(tx, d, r.messageId, now);
      if (!late) return "delivered";

      // A-12: late WhatsApp receipt after the SMS fallback.
      log.info({ deliveryId: d.id, channel: d.channel }, "late delivery receipt recorded");
      if (d.channel === "WHATSAPP") {
        const [sms] = await tx
          .select()
          .from(deliveries)
          .where(and(eq(deliveries.certificateId, d.certificateId), eq(deliveries.channel, "SMS")))
          .for("update");
        if (sms && onLateReceiptSibling(sms.status) === "CANCEL") {
          await update(tx, sms, { status: "CANCELLED", nextAttemptAt: null, lastError: "WhatsApp delivered late" });
        }
      }
      return "late";
    });
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;

  return {
    tick,
    applyReceipt,
    setCallbackUrl: (url) => provider.setCallbackUrl(url),
    start(pollMs = 1_000) {
      const loop = () => {
        if (stopped) return;
        running = tick()
          .catch((err: unknown) => log.error({ err }, "delivery worker tick failed"))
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
