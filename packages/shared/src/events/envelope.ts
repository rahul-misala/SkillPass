import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RoleSchema } from "../auth/roles.js";

/** README 3.3 "Event envelope". */
export const ActorSchema = z.object({
  id: z.string().min(1),
  role: RoleSchema,
  onBehalfOf: z.string().min(1).optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const EnvelopeSchema = z.object({
  eventId: z.uuid(),
  type: z.string().regex(/^[a-z_]+(\.[a-z_]+)+$/),
  schemaVersion: z.number().int().positive(),
  aggregateType: z.string().min(1),
  aggregateId: z.string().min(1),
  aggregateVersion: z.number().int().nonnegative(),
  occurredAt: z.iso.datetime(),
  correlationId: z.string().min(1),
  causationId: z.string().min(1).nullable(),
  traceparent: z.string().optional(),
  actor: ActorSchema.optional(),
  payload: z.unknown(),
});

export type Envelope<T = unknown, K extends string = string> = Omit<
  z.infer<typeof EnvelopeSchema>,
  "payload" | "type"
> & { type: K; payload: T };

export interface MakeEnvelopeInput<T, K extends string> {
  type: K;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  correlationId: string;
  causationId?: string | null;
  actor?: Actor;
  payload: T;
  schemaVersion?: number;
  traceparent?: string;
}

export function makeEnvelope<T, K extends string>(input: MakeEnvelopeInput<T, K>): Envelope<T, K> {
  return {
    eventId: randomUUID(),
    type: input.type,
    schemaVersion: input.schemaVersion ?? 1,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    aggregateVersion: input.aggregateVersion,
    occurredAt: new Date().toISOString(),
    correlationId: input.correlationId,
    causationId: input.causationId ?? null,
    ...(input.traceparent ? { traceparent: input.traceparent } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    payload: input.payload,
  };
}
