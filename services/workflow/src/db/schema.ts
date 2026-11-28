import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { Roles } from "@skillpass/shared";
import type { RuleDefinition } from "../rules/definition.js";

export { inbox, outbox } from "@skillpass/shared";

export const userRole = pgEnum("user_role", Roles);

export const districts = pgTable("districts", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  // A-04: escalation target when a district task passes its deadline.
  seniorOfficerId: uuid("senior_officer_id").references((): AnyPgColumn => users.id),
});

export const centres = pgTable("centres", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  districtId: uuid("district_id")
    .notNull()
    .references(() => districts.id),
});

export const courses = pgTable(
  "courses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    // A-02: batches with more candidates than this go through QUALITY_REVIEW.
    qualityThreshold: integer("quality_threshold").notNull().default(50),
  },
  (t) => [check("courses_quality_threshold_positive", sql`${t.qualityThreshold} > 0`)],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull().unique(),
    name: text("name").notNull(),
    role: userRole("role").notNull(),
    passwordHash: text("password_hash").notNull(),
    districtId: uuid("district_id").references(() => districts.id),
    centreId: uuid("centre_id").references(() => centres.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("users_email_lowercase", sql`${t.email} = lower(${t.email})`),
    // README 1.1 scoping: centre staff -> one centre; district officer -> one district; others state-wide.
    check(
      "users_role_scope",
      sql`(${t.role} = 'CENTRE' AND ${t.centreId} IS NOT NULL AND ${t.districtId} IS NULL)
       OR (${t.role} = 'DISTRICT_OFFICER' AND ${t.districtId} IS NOT NULL AND ${t.centreId} IS NULL)
       OR (${t.role} IN ('QUALITY', 'STATE_OFFICE', 'SYSTEM') AND ${t.centreId} IS NULL AND ${t.districtId} IS NULL)`,
    ),
  ],
);

/** FR-01/02, NN-12: rules are data, one immutable row per version (append-only trigger). */
export const courseRules = pgTable(
  "course_rules",
  {
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id),
    version: integer("version").notNull(),
    definition: jsonb("definition").$type<RuleDefinition>().notNull(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.courseId, t.version] }),
    check("course_rules_version_positive", sql`${t.version} > 0`),
    check("course_rules_reason_present", sql`length(trim(${t.reason})) > 0`),
  ],
);

export const BatchStages = [
  "DRAFT",
  "SUBMITTED",
  "DISTRICT_REVIEW",
  "QUALITY_REVIEW",
  "STATE_REVIEW",
  "APPROVED",
  "RETURNED",
  "REJECTED",
] as const;
export type BatchStage = (typeof BatchStages)[number];
export const batchStage = pgEnum("batch_stage", BatchStages);

export const ReviewStages = ["DISTRICT", "QUALITY", "STATE"] as const;
export type ReviewStage = (typeof ReviewStages)[number];
export const reviewStage = pgEnum("review_stage", ReviewStages);

export const DecisionKinds = ["APPROVE", "RETURN", "REJECT"] as const;
export type DecisionKind = (typeof DecisionKinds)[number];
export const decisionKind = pgEnum("decision_kind", DecisionKinds);

export const batches = pgTable(
  "batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    centreId: uuid("centre_id")
      .notNull()
      .references(() => centres.id),
    districtId: uuid("district_id")
      .notNull()
      .references(() => districts.id),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id),
    stage: batchStage("stage").notNull().default("DRAFT"),
    currentRevision: integer("current_revision").notNull().default(0),
    /** Aggregate version: bumped on every transition (NN-09 conditional update). */
    version: integer("version").notNull().default(0),
    stageDueAt: timestamp("stage_due_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // A batch has a revision exactly when it has left DRAFT.
    check("batches_draft_has_no_revision", sql`(${t.stage} = 'DRAFT') = (${t.currentRevision} = 0)`),
    check("batches_version_nonnegative", sql`${t.version} >= 0`),
  ],
);

type ScoreCols = { attendancePct: unknown; theoryMarks: unknown; practicalMarks: unknown };
const scoreChecks = (prefix: string, t: ScoreCols) => [
  check(`${prefix}_attendance_range`, sql`${t.attendancePct} BETWEEN 0 AND 100`),
  check(`${prefix}_theory_range`, sql`${t.theoryMarks} BETWEEN 0 AND 100`),
  check(`${prefix}_practical_range`, sql`${t.practicalMarks} IS NULL OR ${t.practicalMarks} BETWEEN 0 AND 100`),
];

/** Editable working set of a DRAFT/RETURNED batch. Frozen into revision_candidates on submit. */
export const batchCandidates = pgTable(
  "batch_candidates",
  {
    batchId: uuid("batch_id")
      .notNull()
      .references(() => batches.id),
    candidateId: text("candidate_id").notNull(),
    name: text("name").notNull(),
    dob: date("dob", { mode: "string" }).notNull(),
    phone: text("phone").notNull(),
    attendancePct: doublePrecision("attendance_pct").notNull(),
    theoryMarks: doublePrecision("theory_marks").notNull(),
    practicalMarks: doublePrecision("practical_marks"),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.candidateId] }), ...scoreChecks("batch_candidates", t)],
);

/** FR-08: every submission is an immutable revision pinned to one rule version (A-01). */
export const batchRevisions = pgTable(
  "batch_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => batches.id),
    revision: integer("revision").notNull(),
    courseId: uuid("course_id").notNull(),
    ruleVersion: integer("rule_version").notNull(),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => users.id),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    candidateCount: integer("candidate_count").notNull(),
    eligibleCount: integer("eligible_count").notNull(),
  },
  (t) => [
    unique("batch_revisions_batch_revision_unique").on(t.batchId, t.revision),
    foreignKey({
      name: "batch_revisions_rule_fk",
      columns: [t.courseId, t.ruleVersion],
      foreignColumns: [courseRules.courseId, courseRules.version],
    }),
    check(
      "batch_revisions_counts",
      sql`${t.candidateCount} > 0 AND ${t.eligibleCount} BETWEEN 0 AND ${t.candidateCount}`,
    ),
  ],
);

/** FR-03/06: candidates and their eligibility, frozen per revision. */
export const revisionCandidates = pgTable(
  "revision_candidates",
  {
    revisionId: uuid("revision_id")
      .notNull()
      .references(() => batchRevisions.id),
    candidateId: text("candidate_id").notNull(),
    name: text("name").notNull(),
    dob: date("dob", { mode: "string" }).notNull(),
    phone: text("phone").notNull(),
    attendancePct: doublePrecision("attendance_pct").notNull(),
    theoryMarks: doublePrecision("theory_marks").notNull(),
    practicalMarks: doublePrecision("practical_marks"),
    ruleVersion: integer("rule_version").notNull(),
    eligible: boolean("eligible").notNull(),
    reasons: jsonb("reasons").$type<string[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revisionId, t.candidateId] }),
    ...scoreChecks("revision_candidates", t),
    check("revision_candidates_reasons_iff_ineligible", sql`${t.eligible} = (jsonb_array_length(${t.reasons}) = 0)`),
  ],
);

/** NN-08 append-only decision log. One decision per person per revision (NN-09, A-07). */
export const decisions = pgTable(
  "decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => batches.id),
    revisionId: uuid("revision_id")
      .notNull()
      .references(() => batchRevisions.id),
    stage: reviewStage("stage").notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id),
    actorRole: userRole("actor_role").notNull(),
    decision: decisionKind("decision").notNull(),
    /** A-06: set when a delegate acts; the vote counts as this officer's. */
    onBehalfOf: uuid("on_behalf_of").references(() => users.id),
    reason: text("reason"),
    ruleVersion: integer("rule_version").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("decisions_revision_actor_unique").on(t.revisionId, t.actorId),
    // FR-12: reject and send-back always carry a reason.
    check(
      "decisions_reason_required",
      sql`${t.decision} = 'APPROVE' OR (${t.reason} IS NOT NULL AND length(trim(${t.reason})) > 0)`,
    ),
  ],
);

/** FR-15 / NN-04: state override of one candidate's eligibility, with a reason. Append-only. */
export const eligibilityOverrides = pgTable(
  "eligibility_overrides",
  {
    revisionId: uuid("revision_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.revisionId, t.candidateId] }),
    foreignKey({
      name: "eligibility_overrides_candidate_fk",
      columns: [t.revisionId, t.candidateId],
      foreignColumns: [revisionCandidates.revisionId, revisionCandidates.candidateId],
    }),
    check("eligibility_overrides_reason_present", sql`length(trim(${t.reason})) > 0`),
  ],
);

export const TaskStatuses = ["OPEN", "DONE", "CANCELLED"] as const;
export const taskStatus = pgEnum("task_status", TaskStatuses);

/**
 * FR-11/13/14: one review task per required vote. Only the assignee, or their
 * active delegate, may decide on it. assignee_id NULL = in the state office's stuck list.
 */
export const reviewTasks = pgTable(
  "review_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => batches.id),
    revisionId: uuid("revision_id")
      .notNull()
      .references(() => batchRevisions.id),
    stage: reviewStage("stage").notNull(),
    assigneeId: uuid("assignee_id").references(() => users.id),
    status: taskStatus("status").notNull().default("OPEN"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    slaReassignedAt: timestamp("sla_reassigned_at", { withTimezone: true }),
    /** A-05: who the SLA move took this task from; they get no other task on this revision. */
    slaFromId: uuid("sla_from_id").references(() => users.id),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    decisionId: uuid("decision_id").references(() => decisions.id),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    check("review_tasks_done_has_decision", sql`(${t.status} = 'DONE') = (${t.decisionId} IS NOT NULL)`),
    check("review_tasks_due_after_created", sql`${t.dueAt} > ${t.createdAt}`),
    // One open task per person per stage of a revision.
    uniqueIndex("review_tasks_one_open_per_assignee")
      .on(t.revisionId, t.stage, t.assigneeId)
      .where(sql`${t.status} = 'OPEN'`),
    index("review_tasks_open_due_idx").on(t.dueAt).where(sql`${t.status} = 'OPEN'`),
    index("review_tasks_open_assignee_idx").on(t.assigneeId).where(sql`${t.status} = 'OPEN'`),
  ],
);

/** FR-13, A-06: hand a queue to a same-district colleague for [valid_from, valid_to). */
export const delegations = pgTable(
  "delegations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromOfficerId: uuid("from_officer_id")
      .notNull()
      .references(() => users.id),
    toOfficerId: uuid("to_officer_id")
      .notNull()
      .references(() => users.id),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    validTo: timestamp("valid_to", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    startedEmitted: boolean("started_emitted").notNull().default(false),
    endedEmitted: boolean("ended_emitted").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("delegations_window", sql`${t.validTo} > ${t.validFrom}`),
    check("delegations_not_self", sql`${t.fromOfficerId} <> ${t.toOfficerId}`),
    index("delegations_to_idx").on(t.toOfficerId),
  ],
);
