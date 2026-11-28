CREATE TYPE "public"."batch_stage" AS ENUM('DRAFT', 'SUBMITTED', 'DISTRICT_REVIEW', 'QUALITY_REVIEW', 'STATE_REVIEW', 'APPROVED', 'RETURNED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."decision_kind" AS ENUM('APPROVE', 'RETURN', 'REJECT');--> statement-breakpoint
CREATE TYPE "public"."review_stage" AS ENUM('DISTRICT', 'QUALITY', 'STATE');--> statement-breakpoint
CREATE TABLE "batch_candidates" (
	"batch_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"attendance_pct" double precision NOT NULL,
	"theory_marks" double precision NOT NULL,
	"practical_marks" double precision,
	CONSTRAINT "batch_candidates_batch_id_candidate_id_pk" PRIMARY KEY("batch_id","candidate_id"),
	CONSTRAINT "batch_candidates_attendance_range" CHECK ("batch_candidates"."attendance_pct" BETWEEN 0 AND 100),
	CONSTRAINT "batch_candidates_theory_range" CHECK ("batch_candidates"."theory_marks" BETWEEN 0 AND 100),
	CONSTRAINT "batch_candidates_practical_range" CHECK ("batch_candidates"."practical_marks" IS NULL OR "batch_candidates"."practical_marks" BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE "batch_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"course_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"submitted_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"candidate_count" integer NOT NULL,
	"eligible_count" integer NOT NULL,
	CONSTRAINT "batch_revisions_batch_revision_unique" UNIQUE("batch_id","revision"),
	CONSTRAINT "batch_revisions_counts" CHECK ("batch_revisions"."candidate_count" > 0 AND "batch_revisions"."eligible_count" BETWEEN 0 AND "batch_revisions"."candidate_count")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"centre_id" uuid NOT NULL,
	"district_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"stage" "batch_stage" DEFAULT 'DRAFT' NOT NULL,
	"current_revision" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"stage_due_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batches_draft_has_no_revision" CHECK (("batches"."stage" = 'DRAFT') = ("batches"."current_revision" = 0)),
	CONSTRAINT "batches_version_nonnegative" CHECK ("batches"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "course_rules" (
	"course_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"author_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "course_rules_course_id_version_pk" PRIMARY KEY("course_id","version"),
	CONSTRAINT "course_rules_version_positive" CHECK ("course_rules"."version" > 0),
	CONSTRAINT "course_rules_reason_present" CHECK (length(trim("course_rules"."reason")) > 0)
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"stage" "review_stage" NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_role" "user_role" NOT NULL,
	"decision" "decision_kind" NOT NULL,
	"reason" text,
	"rule_version" integer NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decisions_revision_actor_unique" UNIQUE("revision_id","actor_id"),
	CONSTRAINT "decisions_reason_required" CHECK ("decisions"."decision" = 'APPROVE' OR ("decisions"."reason" IS NOT NULL AND length(trim("decisions"."reason")) > 0))
);
--> statement-breakpoint
CREATE TABLE "eligibility_overrides" (
	"revision_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eligibility_overrides_revision_id_candidate_id_pk" PRIMARY KEY("revision_id","candidate_id"),
	CONSTRAINT "eligibility_overrides_reason_present" CHECK (length(trim("eligibility_overrides"."reason")) > 0)
);
--> statement-breakpoint
CREATE TABLE "revision_candidates" (
	"revision_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"attendance_pct" double precision NOT NULL,
	"theory_marks" double precision NOT NULL,
	"practical_marks" double precision,
	"rule_version" integer NOT NULL,
	"eligible" boolean NOT NULL,
	"reasons" jsonb NOT NULL,
	CONSTRAINT "revision_candidates_revision_id_candidate_id_pk" PRIMARY KEY("revision_id","candidate_id"),
	CONSTRAINT "revision_candidates_attendance_range" CHECK ("revision_candidates"."attendance_pct" BETWEEN 0 AND 100),
	CONSTRAINT "revision_candidates_theory_range" CHECK ("revision_candidates"."theory_marks" BETWEEN 0 AND 100),
	CONSTRAINT "revision_candidates_practical_range" CHECK ("revision_candidates"."practical_marks" IS NULL OR "revision_candidates"."practical_marks" BETWEEN 0 AND 100),
	CONSTRAINT "revision_candidates_reasons_iff_ineligible" CHECK ("revision_candidates"."eligible" = (jsonb_array_length("revision_candidates"."reasons") = 0))
);
--> statement-breakpoint
ALTER TABLE "courses" ADD COLUMN "quality_threshold" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "batch_candidates" ADD CONSTRAINT "batch_candidates_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batch_revisions" ADD CONSTRAINT "batch_revisions_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batch_revisions" ADD CONSTRAINT "batch_revisions_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batch_revisions" ADD CONSTRAINT "batch_revisions_rule_fk" FOREIGN KEY ("course_id","rule_version") REFERENCES "public"."course_rules"("course_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_district_id_districts_id_fk" FOREIGN KEY ("district_id") REFERENCES "public"."districts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "course_rules" ADD CONSTRAINT "course_rules_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "course_rules" ADD CONSTRAINT "course_rules_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_revision_id_batch_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."batch_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eligibility_overrides" ADD CONSTRAINT "eligibility_overrides_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eligibility_overrides" ADD CONSTRAINT "eligibility_overrides_candidate_fk" FOREIGN KEY ("revision_id","candidate_id") REFERENCES "public"."revision_candidates"("revision_id","candidate_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "revision_candidates" ADD CONSTRAINT "revision_candidates_revision_id_batch_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."batch_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_quality_threshold_positive" CHECK ("courses"."quality_threshold" > 0);