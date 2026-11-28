import { outbox } from "../db/outbox-schema.js";
import type { Tx } from "../db/types.js";
import type { Envelope } from "../events/envelope.js";
import { EVENTS_EXCHANGE } from "../events/queues.js";

export interface EnqueueOptions {
  /** Defaults to the domain events exchange. Use "" (default exchange) for work queues. */
  exchange?: string;
  /** Defaults to envelope.type. For work queues, the queue name. */
  routingKey?: string;
}

/**
 * Write an event to the outbox. MUST be called with the same transaction that
 * performs the state change (CLAUDE.md: state change + outbox row in ONE tx).
 */
export async function enqueue(tx: Tx, envelope: Envelope, opts: EnqueueOptions = {}): Promise<void> {
  const headers: Record<string, string> = { correlationId: envelope.correlationId };
  if (envelope.traceparent) headers.traceparent = envelope.traceparent;
  await tx.insert(outbox).values({
    eventId: envelope.eventId,
    exchange: opts.exchange ?? EVENTS_EXCHANGE,
    routingKey: opts.routingKey ?? envelope.type,
    eventType: envelope.type,
    aggregateType: envelope.aggregateType,
    aggregateId: envelope.aggregateId,
    aggregateVersion: envelope.aggregateVersion,
    envelope,
    headers,
  });
}
