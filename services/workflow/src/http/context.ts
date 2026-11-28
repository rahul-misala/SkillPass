import type { Request } from "express";
import {
  currentCorrelationId,
  enqueue,
  EventPayloadSchemas,
  makeEnvelope,
  newCorrelationId,
  type Actor,
  type AuthedRequest,
  type Claims,
  type EventPayload,
  type EventType,
  type Tx,
} from "@skillpass/shared";

/** NN-01: identity comes from the verified token only. */
export const claims = (req: Request): Claims => (req as AuthedRequest).auth;
export const actorOf = (c: Claims): Actor => ({ id: c.sub, role: c.role });

/**
 * Validate the payload against the shared catalogue, then write it to the outbox
 * in the caller's transaction. A payload consumers would park never leaves.
 */
export async function emit<K extends EventType>(
  tx: Tx,
  type: K,
  agg: { type: string; id: string; version: number },
  payload: EventPayload<K>,
  actor?: Actor,
): Promise<void> {
  const schema = EventPayloadSchemas[type];
  const checked = schema ? (schema.parse(payload) as EventPayload<K>) : payload;
  await enqueue(
    tx,
    makeEnvelope({
      type,
      aggregateType: agg.type,
      aggregateId: agg.id,
      aggregateVersion: agg.version,
      correlationId: currentCorrelationId() ?? newCorrelationId(),
      ...(actor ? { actor } : {}),
      payload: checked,
    }),
  );
}
