import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export { inbox, outbox } from "@skillpass/shared";

const tsz = (name: string) => timestamp(name, { withTimezone: true });

/** partner_id is verification's partner id: same value, no cross-DB foreign key. */
export const partnerEndpoints = pgTable(
  "partner_endpoints",
  {
    partnerId: uuid("partner_id").primaryKey(),
    url: text("url").notNull(),
    signingSecret: text("signing_secret").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: tsz("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("partner_endpoints_url_http", sql`${t.url} ~ '^https?://'`),
    check("partner_endpoints_secret_len", sql`length(${t.signingSecret}) >= 16`),
  ],
);

export const DELIVERY_STATUSES = ["PENDING", "SENDING", "AWAITING_RECEIPT", "DELIVERED", "FAILED", "CANCELLED"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type Channel = "WHATSAPP" | "SMS";

/**
 * One row per (certificate, channel) (A-12). The row is also the work item:
 * PENDING rows with next_attempt_at <= now are claimed with SKIP LOCKED + lease.
 */
export const deliveries = pgTable(
  "deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    certificateId: text("certificate_id").notNull(),
    certificateNumber: text("certificate_number").notNull(),
    channel: text("channel").$type<Channel>().notNull(),
    phone: text("phone").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<DeliveryStatus>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    nextAttemptAt: tsz("next_attempt_at"),
    leaseUntil: tsz("lease_until"),
    receiptDeadlineAt: tsz("receipt_deadline_at"),
    /** Same key on every attempt for this channel: the provider dedupes retries. */
    idempotencyKey: text("idempotency_key").notNull().unique(),
    providerMessageId: text("provider_message_id"),
    lastError: text("last_error"),
    correlationId: text("correlation_id").notNull(),
    causationId: text("causation_id"),
    version: integer("version").notNull().default(0),
    createdAt: tsz("created_at").notNull().defaultNow(),
    updatedAt: tsz("updated_at").notNull().defaultNow(),
    deliveredAt: tsz("delivered_at"),
  },
  (t) => [
    unique("deliveries_certificate_channel_unique").on(t.certificateId, t.channel),
    unique("deliveries_provider_message_unique").on(t.channel, t.providerMessageId),
    check("deliveries_channel_check", sql`${t.channel} IN ('WHATSAPP', 'SMS')`),
    check(
      "deliveries_status_check",
      sql`${t.status} IN ('PENDING', 'SENDING', 'AWAITING_RECEIPT', 'DELIVERED', 'FAILED', 'CANCELLED')`,
    ),
    check("deliveries_attempts_check", sql`${t.maxAttempts} > 0 AND ${t.attempts} BETWEEN 0 AND ${t.maxAttempts}`),
    check("deliveries_pending_has_next", sql`${t.status} <> 'PENDING' OR ${t.nextAttemptAt} IS NOT NULL`),
    check("deliveries_sending_has_lease", sql`${t.status} <> 'SENDING' OR ${t.leaseUntil} IS NOT NULL`),
    check(
      "deliveries_awaiting_has_message",
      sql`${t.status} <> 'AWAITING_RECEIPT' OR (${t.providerMessageId} IS NOT NULL AND ${t.receiptDeadlineAt} IS NOT NULL)`,
    ),
    check("deliveries_delivered_has_ts", sql`${t.status} <> 'DELIVERED' OR ${t.deliveredAt} IS NOT NULL`),
    index("deliveries_due_idx").on(t.nextAttemptAt).where(sql`${t.status} = 'PENDING'`),
    index("deliveries_lease_idx").on(t.leaseUntil).where(sql`${t.status} = 'SENDING'`),
    index("deliveries_receipt_idx").on(t.receiptDeadlineAt).where(sql`${t.status} = 'AWAITING_RECEIPT'`),
  ],
);

/** Append-only (trigger in 0003). One row per finished provider call. */
export const deliveryAttempts = pgTable(
  "delivery_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    deliveryId: uuid("delivery_id")
      .notNull()
      .references(() => deliveries.id),
    attemptNo: integer("attempt_no").notNull(),
    startedAt: tsz("started_at").notNull(),
    finishedAt: tsz("finished_at").notNull().defaultNow(),
    outcome: text("outcome").$type<"ACCEPTED" | "FAILED" | "TIMEOUT">().notNull(),
    httpStatus: integer("http_status"),
    error: text("error"),
    providerMessageId: text("provider_message_id"),
  },
  (t) => [
    unique("delivery_attempts_no_unique").on(t.deliveryId, t.attemptNo),
    check("delivery_attempts_outcome_check", sql`${t.outcome} IN ('ACCEPTED', 'FAILED', 'TIMEOUT')`),
  ],
);

/** Provider delivery receipts; PK dedupes a receipt that arrives twice. */
export const receipts = pgTable(
  "receipts",
  {
    channel: text("channel").$type<Channel>().notNull(),
    providerMessageId: text("provider_message_id").notNull(),
    deliveryId: uuid("delivery_id").references(() => deliveries.id),
    status: text("status").notNull(),
    late: boolean("late").notNull().default(false),
    receivedAt: tsz("received_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.channel, t.providerMessageId] }),
    check("receipts_channel_check", sql`${t.channel} IN ('WHATSAPP', 'SMS')`),
  ],
);

export const WEBHOOK_STATUSES = ["PENDING", "SENDING", "DELIVERED", "DEAD_LETTERED"] as const;
export type WebhookStatus = (typeof WEBHOOK_STATUSES)[number];

/** One signed webhook per (partner, source event). `id` is sent as X-SkillPass-Event-Id. */
export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id").notNull(),
    sourceEventId: uuid("source_event_id").notNull(),
    /** Frozen at creation: every retry signs exactly the same bytes. */
    body: text("body").notNull(),
    status: text("status").$type<WebhookStatus>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tsz("next_attempt_at"),
    leaseUntil: tsz("lease_until"),
    deadlineAt: tsz("deadline_at").notNull(),
    lastError: text("last_error"),
    correlationId: text("correlation_id").notNull(),
    causationId: text("causation_id"),
    version: integer("version").notNull().default(0),
    createdAt: tsz("created_at").notNull().defaultNow(),
    updatedAt: tsz("updated_at").notNull().defaultNow(),
    deliveredAt: tsz("delivered_at"),
  },
  (t) => [
    unique("webhooks_partner_source_unique").on(t.partnerId, t.sourceEventId),
    check("webhooks_status_check", sql`${t.status} IN ('PENDING', 'SENDING', 'DELIVERED', 'DEAD_LETTERED')`),
    check("webhooks_attempts_check", sql`${t.attempts} >= 0`),
    check("webhooks_pending_has_next", sql`${t.status} <> 'PENDING' OR ${t.nextAttemptAt} IS NOT NULL`),
    check("webhooks_sending_has_lease", sql`${t.status} <> 'SENDING' OR ${t.leaseUntil} IS NOT NULL`),
    check("webhooks_delivered_has_ts", sql`${t.status} <> 'DELIVERED' OR ${t.deliveredAt} IS NOT NULL`),
    index("webhooks_due_idx").on(t.nextAttemptAt).where(sql`${t.status} = 'PENDING'`),
    index("webhooks_lease_idx").on(t.leaseUntil).where(sql`${t.status} = 'SENDING'`),
  ],
);

/** Append-only (trigger in 0003). */
export const webhookAttempts = pgTable(
  "webhook_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id),
    attemptNo: integer("attempt_no").notNull(),
    startedAt: tsz("started_at").notNull(),
    finishedAt: tsz("finished_at").notNull().defaultNow(),
    outcome: text("outcome").$type<"DELIVERED" | "FAILED" | "TIMEOUT">().notNull(),
    httpStatus: integer("http_status"),
    error: text("error"),
  },
  (t) => [
    unique("webhook_attempts_no_unique").on(t.webhookId, t.attemptNo),
    check("webhook_attempts_outcome_check", sql`${t.outcome} IN ('DELIVERED', 'FAILED', 'TIMEOUT')`),
  ],
);
