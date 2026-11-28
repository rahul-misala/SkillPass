import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export { inbox, outbox } from "@skillpass/shared";

export const partnerStatus = pgEnum("partner_status", ["ACTIVE", "SUSPENDED"]);

/** A-15 fair-use limits live per partner, so they are configurable without a deploy. */
export const partners = pgTable(
  "partners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    status: partnerStatus("status").notNull().default("ACTIVE"),
    dailyQuota: integer("daily_quota").notNull().default(100_000),
    requestsPerMin: integer("requests_per_min").notNull().default(60),
    lookupsPerMin: integer("lookups_per_min").notNull().default(20_000),
    maxConcurrent: integer("max_concurrent").notNull().default(4),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("partners_quota_positive", sql`${t.dailyQuota} > 0`),
    check(
      "partners_limits_positive",
      sql`${t.requestsPerMin} > 0 AND ${t.lookupsPerMin} > 0 AND ${t.maxConcurrent} > 0`,
    ),
  ],
);

/** API keys are stored only as SHA-256 hashes; the prefix identifies the key in logs. */
export const partnerApiKeys = pgTable(
  "partner_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partners.id),
    keyPrefix: text("key_prefix").notNull().unique(),
    keyHash: text("key_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [check("partner_api_keys_hash_len", sql`length(${t.keyHash}) = 64`)],
);

export const projectedStatus = pgEnum("projected_status", ["VALID", "CANCELLED", "REPLACED"]);

/**
 * README 3.3: read-optimised projection of certificate.* events. Highest aggregateVersion wins.
 * Derived data: rebuildable from certificate's event feed (moment 11), so it may be truncated.
 * Trigger in 0003: version must increase; CANCELLED/REPLACED never go back to VALID (NN-05).
 */
export const certificateStatus = pgTable(
  "certificate_status",
  {
    certificateId: text("certificate_id").primaryKey(),
    number: text("number").notNull().unique(),
    status: projectedStatus("status").notNull(),
    holderName: text("holder_name").notNull(),
    courseId: text("course_id").notNull(),
    centreName: text("centre_name").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    replacedByNumber: text("replaced_by_number"),
    lastAggregateVersion: integer("last_aggregate_version").notNull(),
    sourceEventId: uuid("source_event_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "certificate_status_replaced_by",
      sql`(${t.status} = 'REPLACED') = (${t.replacedByNumber} IS NOT NULL)`,
    ),
    check("certificate_status_version_nonneg", sql`${t.lastAggregateVersion} >= 0`),
  ],
);

/** A-16: which partner has checked which certificate. Source of truth here, never rebuilt. */
export const partnerLookups = pgTable(
  "partner_lookups",
  {
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partners.id),
    certificateNumber: text("certificate_number").notNull(),
    firstCheckedAt: timestamp("first_checked_at", { withTimezone: true }).notNull().defaultNow(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.partnerId, t.certificateNumber] }),
    index("partner_lookups_number_idx").on(t.certificateNumber),
  ],
);

export const rebuildState = pgEnum("rebuild_state", ["RUNNING", "SUCCEEDED", "FAILED"]);

/** Moment 11 runs. At most one RUNNING at a time, enforced by the partial unique index. */
export const rebuildRuns = pgTable(
  "rebuild_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    startedBy: text("started_by").notNull(),
    state: rebuildState("state").notNull().default("RUNNING"),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    applied: integer("applied").notNull().default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("rebuild_runs_one_running").on(t.state).where(sql`${t.state} = 'RUNNING'`)],
);

export type StatusRow = typeof certificateStatus.$inferSelect;
