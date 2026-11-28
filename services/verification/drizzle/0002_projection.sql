CREATE TYPE "public"."projected_status" AS ENUM('VALID', 'CANCELLED', 'REPLACED');--> statement-breakpoint
CREATE TYPE "public"."rebuild_state" AS ENUM('RUNNING', 'SUCCEEDED', 'FAILED');--> statement-breakpoint
CREATE TABLE "certificate_status" (
	"certificate_id" text PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"status" "projected_status" NOT NULL,
	"holder_name" text NOT NULL,
	"course_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"replaced_by_number" text,
	"last_aggregate_version" integer NOT NULL,
	"source_event_id" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificate_status_number_unique" UNIQUE("number"),
	CONSTRAINT "certificate_status_replaced_by" CHECK (("certificate_status"."status" = 'REPLACED') = ("certificate_status"."replaced_by_number" IS NOT NULL)),
	CONSTRAINT "certificate_status_version_nonneg" CHECK ("certificate_status"."last_aggregate_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "partner_lookups" (
	"partner_id" uuid NOT NULL,
	"certificate_number" text NOT NULL,
	"first_checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "partner_lookups_partner_id_certificate_number_pk" PRIMARY KEY("partner_id","certificate_number")
);
--> statement-breakpoint
CREATE TABLE "rebuild_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_by" text NOT NULL,
	"state" "rebuild_state" DEFAULT 'RUNNING' NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"applied" integer DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "requests_per_min" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "lookups_per_min" integer DEFAULT 20000 NOT NULL;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "max_concurrent" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "partner_lookups" ADD CONSTRAINT "partner_lookups_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "partner_lookups_number_idx" ON "partner_lookups" USING btree ("certificate_number");--> statement-breakpoint
CREATE UNIQUE INDEX "rebuild_runs_one_running" ON "rebuild_runs" USING btree ("state") WHERE "rebuild_runs"."state" = 'RUNNING';--> statement-breakpoint
ALTER TABLE "partners" ADD CONSTRAINT "partners_limits_positive" CHECK ("partners"."requests_per_min" > 0 AND "partners"."lookups_per_min" > 0 AND "partners"."max_concurrent" > 0);