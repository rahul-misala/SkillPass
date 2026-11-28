CREATE TABLE "certificate_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"certificate_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"on_behalf_of" text,
	"reason" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificate_audit_action_known" CHECK ("certificate_audit"."action" IN ('ISSUED','CANCELLED','REPLACED','ISSUANCE_FAILED'))
);
--> statement-breakpoint
CREATE TABLE "certificates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"certificate_number" text NOT NULL,
	"batch_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"course_id" text NOT NULL,
	"holder_name" text NOT NULL,
	"dob" text NOT NULL,
	"phone" text NOT NULL,
	"centre_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"rule_version" integer NOT NULL,
	"eligible" boolean NOT NULL,
	"override_actor_id" text,
	"override_reason" text,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"aggregate_version" integer DEFAULT 0 NOT NULL,
	"pdf_key" text NOT NULL,
	"issued_at" timestamp with time zone,
	"replaces_id" uuid,
	"replaced_by_id" uuid,
	"correction_id" text,
	"cancel_reason" text,
	"cancelled_by" text,
	"cancelled_at" timestamp with time zone,
	"render_attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"correlation_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificates_certificate_number_unique" UNIQUE("certificate_number"),
	CONSTRAINT "certificates_pdf_key_unique" UNIQUE("pdf_key"),
	CONSTRAINT "certificates_correction_id_unique" UNIQUE("correction_id"),
	CONSTRAINT "certificates_status_known" CHECK ("certificates"."status" IN ('PENDING','VALID','CANCELLED','REPLACED')),
	CONSTRAINT "certificates_number_format" CHECK ("certificates"."certificate_number" ~ '^SP-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{2}$'),
	CONSTRAINT "certificates_eligible_or_override" CHECK ("certificates"."eligible" OR ("certificates"."override_actor_id" IS NOT NULL AND coalesce(length("certificates"."override_reason"), 0) > 0)),
	CONSTRAINT "certificates_issued_at" CHECK (("certificates"."status" = 'PENDING') = ("certificates"."issued_at" IS NULL)),
	CONSTRAINT "certificates_replaced_has_pointer" CHECK (("certificates"."status" = 'REPLACED') = ("certificates"."replaced_by_id" IS NOT NULL)),
	CONSTRAINT "certificates_cancel_has_reason" CHECK (("certificates"."status" = 'CANCELLED') = (coalesce(length("certificates"."cancel_reason"), 0) > 0 AND "certificates"."cancelled_by" IS NOT NULL AND "certificates"."cancelled_at" IS NOT NULL)),
	CONSTRAINT "certificates_correction_pair" CHECK (("certificates"."replaces_id" IS NULL) = ("certificates"."correction_id" IS NULL)),
	CONSTRAINT "certificates_not_self_replaced" CHECK ("certificates"."replaced_by_id" IS DISTINCT FROM "certificates"."id")
);
--> statement-breakpoint
CREATE TABLE "issuance_batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"course_id" text NOT NULL,
	"expected_count" integer NOT NULL,
	"issued_count" integer DEFAULT 0 NOT NULL,
	"correlation_id" text NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issuance_batches_expected_positive" CHECK ("issuance_batches"."expected_count" > 0),
	CONSTRAINT "issuance_batches_issued_range" CHECK ("issuance_batches"."issued_count" BETWEEN 0 AND "issuance_batches"."expected_count"),
	CONSTRAINT "issuance_batches_completed_iff_full" CHECK (("issuance_batches"."completed_at" IS NOT NULL) = ("issuance_batches"."issued_count" = "issuance_batches"."expected_count"))
);
--> statement-breakpoint
ALTER TABLE "certificate_audit" ADD CONSTRAINT "certificate_audit_certificate_id_certificates_id_fk" FOREIGN KEY ("certificate_id") REFERENCES "public"."certificates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_replaces_id_certificates_id_fk" FOREIGN KEY ("replaces_id") REFERENCES "public"."certificates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_replaced_by_id_certificates_id_fk" FOREIGN KEY ("replaced_by_id") REFERENCES "public"."certificates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "certificate_audit_cert_idx" ON "certificate_audit" USING btree ("certificate_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_one_valid_per_candidate_course" ON "certificates" USING btree ("candidate_id","course_id") WHERE "certificates"."status" = 'VALID';--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_issuance_key" ON "certificates" USING btree ("batch_id","candidate_id") WHERE "certificates"."replaces_id" IS NULL;--> statement-breakpoint
CREATE INDEX "certificates_pending_idx" ON "certificates" USING btree ("created_at") WHERE "certificates"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "certificates_batch_idx" ON "certificates" USING btree ("batch_id");