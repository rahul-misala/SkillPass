CREATE TYPE "public"."task_status" AS ENUM('OPEN', 'DONE', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_officer_id" uuid NOT NULL,
	"to_officer_id" uuid NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"started_emitted" boolean DEFAULT false NOT NULL,
	"ended_emitted" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delegations_window" CHECK ("delegations"."valid_to" > "delegations"."valid_from"),
	CONSTRAINT "delegations_not_self" CHECK ("delegations"."from_officer_id" <> "delegations"."to_officer_id")
);
--> statement-breakpoint
CREATE TABLE "review_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"stage" "review_stage" NOT NULL,
	"assignee_id" uuid,
	"status" "task_status" DEFAULT 'OPEN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"sla_reassigned_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"decision_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "review_tasks_done_has_decision" CHECK (("review_tasks"."status" = 'DONE') = ("review_tasks"."decision_id" IS NOT NULL)),
	CONSTRAINT "review_tasks_due_after_created" CHECK ("review_tasks"."due_at" > "review_tasks"."created_at")
);
--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "on_behalf_of" uuid;--> statement-breakpoint
ALTER TABLE "districts" ADD COLUMN "senior_officer_id" uuid;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_from_officer_id_users_id_fk" FOREIGN KEY ("from_officer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_to_officer_id_users_id_fk" FOREIGN KEY ("to_officer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_revision_id_batch_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."batch_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_tasks" ADD CONSTRAINT "review_tasks_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delegations_to_idx" ON "delegations" USING btree ("to_officer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "review_tasks_one_open_per_assignee" ON "review_tasks" USING btree ("revision_id","stage","assignee_id") WHERE "review_tasks"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "review_tasks_open_due_idx" ON "review_tasks" USING btree ("due_at") WHERE "review_tasks"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "review_tasks_open_assignee_idx" ON "review_tasks" USING btree ("assignee_id") WHERE "review_tasks"."status" = 'OPEN';--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_on_behalf_of_users_id_fk" FOREIGN KEY ("on_behalf_of") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "districts" ADD CONSTRAINT "districts_senior_officer_id_users_id_fk" FOREIGN KEY ("senior_officer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;