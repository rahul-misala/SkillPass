import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "../db/types.js";
import type { Broker } from "./connection.js";

export interface RelayOptions {
  db: Db;
  broker: Pick<Broker, "publisher" | "isConnected">;
  log: Logger;
  batchSize?: number;
  pollMs?: number;
  publishTimeoutMs?: number;
}

export interface OutboxRelay {
  /** Claim, publish and mark one batch. Returns rows published. */
  runOnce(): Promise<number>;
  /** Start the polling loop. */
  start(): void;
  stop(): Promise<void>;
}

interface ClaimedRow {
  seq: string;
  event_id: string;
  exchange: string;
  routing_key: string;
  event_type: string;
  envelope: unknown;
  headers: Record<string, string>;
}

/**
 * README 3.3 outbox relay: claim with FOR UPDATE SKIP LOCKED (many relays are
 * safe), publish with publisher confirms, then set published_at.
 * Rows are never deleted. A crash between publish and mark republishes; the
 * consumer inbox absorbs the duplicate.
 */
export function createOutboxRelay(opts: RelayOptions): OutboxRelay {
  const { db, broker, log } = opts;
  const batchSize = opts.batchSize ?? 100;
  const pollMs = opts.pollMs ?? 250;
  const publishTimeoutMs = opts.publishTimeoutMs ?? 10_000;

  async function runOnce(): Promise<number> {
    if (!broker.isConnected()) return 0;
    return db.transaction(async (tx) => {
      const res = await tx.execute(sql`
        SELECT seq, event_id, exchange, routing_key, event_type, envelope, headers
        FROM outbox
        WHERE published_at IS NULL
        ORDER BY seq
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED`);
      const rows = res.rows as unknown as ClaimedRow[];
      if (rows.length === 0) return 0;

      const results = await Promise.allSettled(
        rows.map((r) =>
          broker.publisher.publish(r.exchange, r.routing_key, Buffer.from(JSON.stringify(r.envelope)), {
            persistent: true,
            contentType: "application/json",
            messageId: r.event_id,
            type: r.event_type,
            headers: r.headers,
            timeout: publishTimeoutMs,
          }),
        ),
      );

      const ok: string[] = [];
      for (const [i, result] of results.entries()) {
        const row = rows[i]!;
        if (result.status === "fulfilled") {
          ok.push(row.seq);
        } else {
          const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
          log.warn({ eventId: row.event_id, err: msg }, "outbox publish failed");
          await tx.execute(
            sql`UPDATE outbox SET attempts = attempts + 1, last_error = ${msg} WHERE seq = ${row.seq}`,
          );
        }
      }
      if (ok.length > 0) {
        await tx.execute(sql`
          UPDATE outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL
          WHERE seq IN (${sql.join(ok.map((s) => sql`${s}`), sql`, `)})`);
      }
      return ok.length;
    });
  }

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const tick = () => {
    if (stopped) return;
    running = runOnce()
      .then((n) => {
        if (!stopped) timer = setTimeout(tick, n >= batchSize ? 0 : pollMs);
      })
      .catch((err: unknown) => {
        log.error({ err }, "outbox relay tick failed");
        if (!stopped) timer = setTimeout(tick, pollMs * 4);
      });
  };

  return {
    runOnce,
    start() {
      tick();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

export function startOutboxRelay(opts: RelayOptions): OutboxRelay {
  const relay = createOutboxRelay(opts);
  relay.start();
  return relay;
}
