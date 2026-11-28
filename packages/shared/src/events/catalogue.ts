import { z } from "zod";
import { ActorSchema, EnvelopeSchema, type Envelope } from "./envelope.js";

/**
 * README 3.4 event catalogue. One payload schema per event in "Build scope: Built".
 * Events outside the built scope are listed with `null` (TODO) so routing/bindings
 * stay complete while their payload is validated only by the envelope.
 */

const id = z.string().min(1);
const ts = z.iso.datetime();
const reason = z.string().min(1);
const stage = z.enum(["DISTRICT", "QUALITY", "STATE"]);
const channel = z.enum(["WHATSAPP", "SMS"]);
const certStatus = z.enum(["PENDING", "VALID", "CANCELLED", "REPLACED"]);

const decision = z.object({
  officerId: id,
  stage,
  decision: z.enum(["APPROVE", "RETURN", "REJECT"]),
  reason: z.string().optional(),
  decidedAt: ts,
  onBehalfOf: id.optional(),
});

/** Full state carried by every certificate.* lifecycle event. */
export const CertificateStateSchema = z.object({
  certificateId: id,
  number: z.string().min(1),
  candidateId: id,
  courseId: id,
  batchId: id,
  holderName: z.string().min(1),
  centreName: z.string().min(1),
  issuedAt: ts,
  status: certStatus,
  replacesNumber: z.string().optional(),
  pdfKey: z.string().min(1),
  contact: z.object({ phone: z.string().min(1) }),
});

export const EventPayloadSchemas = {
  "rule.version_published": z.object({
    courseId: id,
    version: z.number().int().positive(),
    definition: z.record(z.string(), z.unknown()),
    reason,
    actor: ActorSchema,
  }),
  "batch.submitted": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    centreId: id,
    districtId: id,
    courseId: id,
    ruleVersion: z.number().int().positive(),
    candidateCount: z.number().int().nonnegative(),
    eligibleCount: z.number().int().nonnegative(),
  }),
  "batch.stage_changed": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    fromStage: stage,
    toStage: stage,
    decisions: z.array(decision),
  }),
  "batch.returned": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    stage,
    reason,
    actor: ActorSchema,
  }),
  "batch.rejected": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    stage,
    reason,
    actors: z.array(ActorSchema).min(1),
  }),
  "batch.approved": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    courseId: id,
    ruleVersion: z.number().int().positive(),
    centreId: id,
    /** Additive (schemaVersion 1): shown on the certificate. Consumers fall back to centreId. */
    centreName: z.string().min(1).optional(),
    candidates: z
      .array(
        z.object({
          candidateId: id,
          name: z.string().min(1),
          dob: z.iso.date(),
          phone: z.string().min(1),
          result: z.record(z.string(), z.unknown()),
          override: z.object({ actor: ActorSchema, reason }).optional(),
        }),
      )
      .min(1),
    approvalChain: z.array(decision).min(1),
  }),
  "task.assigned": z.object({ taskId: id, batchId: id, stage, assigneeId: id, dueAt: ts }),
  "task.reassigned": z.object({
    taskId: id,
    fromId: id,
    toId: id,
    cause: z.enum(["DELEGATION", "SLA", "MANUAL"]),
  }),
  "task.escalated": z.object({
    taskId: id,
    batchId: id,
    escalatedTo: id,
    overdueBy: z.number().int().nonnegative(), // seconds
  }),
  "delegation.started": z.object({
    delegationId: id,
    fromOfficerId: id,
    toOfficerId: id,
    validFrom: ts,
    validTo: ts,
  }),
  "delegation.ended": z.object({
    delegationId: id,
    fromOfficerId: id,
    toOfficerId: id,
    validFrom: ts,
    validTo: ts,
  }),
  "correction.requested": z.object({
    correctionId: id,
    certificateId: id,
    fieldsChanged: z.record(z.string(), z.unknown()),
    note: z.string().optional(),
  }),
  "correction.approved": z.object({
    correctionId: id,
    certificateId: id,
    newDetails: z.record(z.string(), z.unknown()),
    actor: ActorSchema,
    reason,
  }),
  "correction.rejected": z.object({ correctionId: id, certificateId: id, reason, actor: ActorSchema }),
  "certificate.issued": CertificateStateSchema,
  "certificate.revoked": CertificateStateSchema.extend({ reason, actor: ActorSchema, revokedAt: ts }),
  "certificate.replaced": CertificateStateSchema.extend({ replacedByNumber: z.string().min(1) }),
  "certificate.issuance_failed": z.object({
    certificateId: id,
    batchId: id,
    candidateId: id,
    error: z.string(),
    attempts: z.number().int().positive(),
  }),
  /** Internal work item on the `certificate.render` queue (default exchange, never routed to web). */
  "certificate.render_requested": z.object({ certificateId: id }),
  "batch.issuance_completed": z.object({
    batchId: id,
    revision: z.number().int().positive(),
    issuedCount: z.number().int().nonnegative(),
  }),
  "partner.webhook.requested": z.object({
    partnerId: id,
    certificateNumber: z.string().min(1),
    newStatus: certStatus,
    replacedByNumber: z.string().optional(),
    sourceEventId: z.uuid(),
  }),
  // TODO: partner key revocation is not in "Build scope: Built".
  "partner.key_revoked": null,
  "notification.delivered": z.object({
    certificateId: id,
    channel,
    providerMessageId: z.string().min(1),
    deliveredAt: ts,
    attempts: z.number().int().positive(),
  }),
  "notification.channel_failed": z.object({
    certificateId: id,
    channel,
    lastError: z.string(),
    attempts: z.number().int().positive(),
  }),
  "notification.failed": z.object({
    certificateId: id,
    attempts: z.array(z.object({ channel, error: z.string(), at: ts })).min(1),
  }),
  "webhook.delivered": z.object({ partnerId: id, webhookId: id, attempts: z.number().int().positive() }),
  "webhook.dead_lettered": z.object({ partnerId: id, webhookId: id, lastError: z.string() }),
} as const;

export type EventType = keyof typeof EventPayloadSchemas;
export const EventTypes = Object.keys(EventPayloadSchemas) as EventType[];

type Schemas = typeof EventPayloadSchemas;
export type EventPayload<K extends EventType> = Schemas[K] extends z.ZodType
  ? z.infer<Schemas[K]>
  : unknown;
export type DomainEvent<K extends EventType = EventType> = Envelope<EventPayload<K>, K>;

export function isEventType(t: string): t is EventType {
  return Object.prototype.hasOwnProperty.call(EventPayloadSchemas, t);
}

export class EventSchemaError extends Error {
  constructor(
    message: string,
    readonly issues: unknown,
  ) {
    super(message);
    this.name = "EventSchemaError";
  }
}

/** Validates envelope + payload. Throws EventSchemaError (non-retryable). */
export function parseEvent(raw: unknown): DomainEvent {
  const env = EnvelopeSchema.safeParse(raw);
  if (!env.success) throw new EventSchemaError("invalid envelope", env.error.issues);
  const { type } = env.data;
  if (!isEventType(type)) throw new EventSchemaError(`unknown event type ${type}`, []);
  const schema = EventPayloadSchemas[type] as z.ZodType | null;
  if (!schema) return env.data as DomainEvent;
  const payload = schema.safeParse(env.data.payload);
  if (!payload.success) throw new EventSchemaError(`invalid payload for ${type}`, payload.error.issues);
  return { ...env.data, payload: payload.data } as DomainEvent;
}

/** Work items, not domain events: never bound to any service's events queue. */
export const INTERNAL_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>(["certificate.render_requested"]);

export type ServiceName = "workflow" | "certificate" | "notification" | "verification" | "web";

/** README 3.4 "Consumers" column: which service queues bind which routing keys. */
export const CONSUMERS: Record<ServiceName, readonly EventType[]> = {
  workflow: [
    "certificate.issued",
    "certificate.issuance_failed",
    "batch.issuance_completed",
    "notification.delivered",
    "notification.failed",
  ],
  certificate: ["batch.approved", "correction.approved"],
  notification: [
    "task.escalated",
    "correction.rejected",
    "certificate.issued",
    "partner.webhook.requested",
    "partner.key_revoked",
  ],
  verification: ["certificate.issued", "certificate.revoked", "certificate.replaced"],
  web: EventTypes.filter((t) => !INTERNAL_EVENT_TYPES.has(t)),
};

/** README 3.4 "Producer" column. */
export const PRODUCERS: Record<EventType, Exclude<ServiceName, "web">> = {
  "rule.version_published": "workflow",
  "batch.submitted": "workflow",
  "batch.stage_changed": "workflow",
  "batch.returned": "workflow",
  "batch.rejected": "workflow",
  "batch.approved": "workflow",
  "task.assigned": "workflow",
  "task.reassigned": "workflow",
  "task.escalated": "workflow",
  "delegation.started": "workflow",
  "delegation.ended": "workflow",
  "correction.requested": "workflow",
  "correction.approved": "workflow",
  "correction.rejected": "workflow",
  "certificate.issued": "certificate",
  "certificate.revoked": "certificate",
  "certificate.replaced": "certificate",
  "certificate.issuance_failed": "certificate",
  "certificate.render_requested": "certificate",
  "batch.issuance_completed": "certificate",
  "partner.webhook.requested": "verification",
  "partner.key_revoked": "verification",
  "notification.delivered": "notification",
  "notification.channel_failed": "notification",
  "notification.failed": "notification",
  "webhook.delivered": "notification",
  "webhook.dead_lettered": "notification",
};
