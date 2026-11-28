import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

export { inbox, outbox } from "@skillpass/shared";

const tsz = (name: string) => timestamp(name, { withTimezone: true });

export const CERT_STATUSES = ["PENDING", "VALID", "CANCELLED", "REPLACED"] as const;
export type CertStatus = (typeof CERT_STATUSES)[number];

/** One row per approved batch: drives `batch.issuance_completed` exactly once (moment 5). */
export const issuanceBatches = pgTable(
  "issuance_batches",
  {
    batchId: text("batch_id").primaryKey(),
    revision: integer("revision").notNull(),
    courseId: text("course_id").notNull(),
    expectedCount: integer("expected_count").notNull(),
    issuedCount: integer("issued_count").notNull().default(0),
    correlationId: text("correlation_id").notNull(),
    completedAt: tsz("completed_at"),
    createdAt: tsz("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("issuance_batches_expected_positive", sql`${t.expectedCount} > 0`),
    check("issuance_batches_issued_range", sql`${t.issuedCount} BETWEEN 0 AND ${t.expectedCount}`),
    check(
      "issuance_batches_completed_iff_full",
      sql`(${t.completedAt} IS NOT NULL) = (${t.issuedCount} = ${t.expectedCount})`,
    ),
  ],
);

export const certificates = pgTable(
  "certificates",
  {
    id: uuid("id").primaryKey(),
    certificateNumber: text("certificate_number").notNull().unique(), // NN-03
    batchId: text("batch_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    courseId: text("course_id").notNull(),
    holderName: text("holder_name").notNull(),
    dob: text("dob").notNull(),
    phone: text("phone").notNull(),
    centreId: text("centre_id").notNull(),
    centreName: text("centre_name").notNull(),
    ruleVersion: integer("rule_version").notNull(),
    eligible: boolean("eligible").notNull(),
    overrideActorId: text("override_actor_id"),
    overrideReason: text("override_reason"),
    status: text("status").$type<CertStatus>().notNull().default("PENDING"),
    aggregateVersion: integer("aggregate_version").notNull().default(0),
    /** Deterministic object key: a re-render overwrites the same file (moment 5). */
    pdfKey: text("pdf_key").notNull().unique(),
    issuedAt: tsz("issued_at"),
    replacesId: uuid("replaces_id").references((): AnyPgColumn => certificates.id),
    replacedById: uuid("replaced_by_id").references((): AnyPgColumn => certificates.id),
    correctionId: text("correction_id").unique(),
    cancelReason: text("cancel_reason"),
    cancelledBy: text("cancelled_by"),
    cancelledAt: tsz("cancelled_at"),
    renderAttempts: integer("render_attempts").notNull().default(0),
    lastError: text("last_error"),
    correlationId: text("correlation_id").notNull(),
    createdAt: tsz("created_at").notNull().defaultNow(),
    updatedAt: tsz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // NN-02: at most one VALID certificate per candidate and course.
    uniqueIndex("certificates_one_valid_per_candidate_course")
      .on(t.candidateId, t.courseId)
      .where(sql`${t.status} = 'VALID'`),
    // Moment 4: one issuance per (batch, candidate). Corrections (replaces_id set) are keyed by correction_id.
    uniqueIndex("certificates_issuance_key")
      .on(t.batchId, t.candidateId)
      .where(sql`${t.replacesId} IS NULL`),
    index("certificates_pending_idx").on(t.createdAt).where(sql`${t.status} = 'PENDING'`),
    index("certificates_batch_idx").on(t.batchId),
    check("certificates_status_known", sql`${t.status} IN ('PENDING','VALID','CANCELLED','REPLACED')`),
    check("certificates_number_format", sql`${t.certificateNumber} ~ '^SP-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{2}$'`),
    // NN-04: eligible, or a recorded override with actor and reason.
    check(
      "certificates_eligible_or_override",
      sql`${t.eligible} OR (${t.overrideActorId} IS NOT NULL AND coalesce(length(${t.overrideReason}), 0) > 0)`,
    ),
    check("certificates_issued_at", sql`(${t.status} = 'PENDING') = (${t.issuedAt} IS NULL)`),
    check("certificates_replaced_has_pointer", sql`(${t.status} = 'REPLACED') = (${t.replacedById} IS NOT NULL)`),
    check(
      "certificates_cancel_has_reason",
      sql`(${t.status} = 'CANCELLED') = (coalesce(length(${t.cancelReason}), 0) > 0 AND ${t.cancelledBy} IS NOT NULL AND ${t.cancelledAt} IS NOT NULL)`,
    ),
    check("certificates_correction_pair", sql`(${t.replacesId} IS NULL) = (${t.correctionId} IS NULL)`),
    check("certificates_not_self_replaced", sql`${t.replacedById} IS DISTINCT FROM ${t.id}`),
  ],
);

export type Certificate = typeof certificates.$inferSelect;

export const AUDIT_ACTIONS = ["ISSUED", "CANCELLED", "REPLACED", "ISSUANCE_FAILED"] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** FR-28 / NN-08: append-only (triggers in 0003). */
export const certificateAudit = pgTable(
  "certificate_audit",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    certificateId: uuid("certificate_id")
      .notNull()
      .references(() => certificates.id),
    action: text("action").$type<AuditAction>().notNull(),
    actorId: text("actor_id").notNull(),
    actorRole: text("actor_role").notNull(),
    onBehalfOf: text("on_behalf_of"),
    reason: text("reason"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    correlationId: text("correlation_id").notNull(),
    at: tsz("at").notNull().defaultNow(),
  },
  (t) => [
    index("certificate_audit_cert_idx").on(t.certificateId, t.id),
    check("certificate_audit_action_known", sql`${t.action} IN ('ISSUED','CANCELLED','REPLACED','ISSUANCE_FAILED')`),
  ],
);
