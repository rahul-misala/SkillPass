CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"certificate_id" text NOT NULL,
	"certificate_number" text NOT NULL,
	"channel" text NOT NULL,
	"phone" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"receipt_deadline_at" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"provider_message_id" text,
	"last_error" text,
	"correlation_id" text NOT NULL,
	"causation_id" text,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "deliveries_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "deliveries_certificate_channel_unique" UNIQUE("certificate_id","channel"),
	CONSTRAINT "deliveries_provider_message_unique" UNIQUE("channel","provider_message_id"),
	CONSTRAINT "deliveries_channel_check" CHECK ("deliveries"."channel" IN ('WHATSAPP', 'SMS')),
	CONSTRAINT "deliveries_status_check" CHECK ("deliveries"."status" IN ('PENDING', 'SENDING', 'AWAITING_RECEIPT', 'DELIVERED', 'FAILED', 'CANCELLED')),
	CONSTRAINT "deliveries_attempts_check" CHECK ("deliveries"."max_attempts" > 0 AND "deliveries"."attempts" BETWEEN 0 AND "deliveries"."max_attempts"),
	CONSTRAINT "deliveries_pending_has_next" CHECK ("deliveries"."status" <> 'PENDING' OR "deliveries"."next_attempt_at" IS NOT NULL),
	CONSTRAINT "deliveries_sending_has_lease" CHECK ("deliveries"."status" <> 'SENDING' OR "deliveries"."lease_until" IS NOT NULL),
	CONSTRAINT "deliveries_awaiting_has_message" CHECK ("deliveries"."status" <> 'AWAITING_RECEIPT' OR ("deliveries"."provider_message_id" IS NOT NULL AND "deliveries"."receipt_deadline_at" IS NOT NULL)),
	CONSTRAINT "deliveries_delivered_has_ts" CHECK ("deliveries"."status" <> 'DELIVERED' OR "deliveries"."delivered_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "delivery_attempts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"delivery_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"error" text,
	"provider_message_id" text,
	CONSTRAINT "delivery_attempts_no_unique" UNIQUE("delivery_id","attempt_no"),
	CONSTRAINT "delivery_attempts_outcome_check" CHECK ("delivery_attempts"."outcome" IN ('ACCEPTED', 'FAILED', 'TIMEOUT'))
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"channel" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"delivery_id" uuid,
	"status" text NOT NULL,
	"late" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipts_channel_provider_message_id_pk" PRIMARY KEY("channel","provider_message_id"),
	CONSTRAINT "receipts_channel_check" CHECK ("receipts"."channel" IN ('WHATSAPP', 'SMS'))
);
--> statement-breakpoint
CREATE TABLE "webhook_attempts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"webhook_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"error" text,
	CONSTRAINT "webhook_attempts_no_unique" UNIQUE("webhook_id","attempt_no"),
	CONSTRAINT "webhook_attempts_outcome_check" CHECK ("webhook_attempts"."outcome" IN ('DELIVERED', 'FAILED', 'TIMEOUT'))
);
--> statement-breakpoint
CREATE TABLE "webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"partner_id" uuid NOT NULL,
	"source_event_id" uuid NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"correlation_id" text NOT NULL,
	"causation_id" text,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "webhooks_partner_source_unique" UNIQUE("partner_id","source_event_id"),
	CONSTRAINT "webhooks_status_check" CHECK ("webhooks"."status" IN ('PENDING', 'SENDING', 'DELIVERED', 'DEAD_LETTERED')),
	CONSTRAINT "webhooks_attempts_check" CHECK ("webhooks"."attempts" >= 0),
	CONSTRAINT "webhooks_pending_has_next" CHECK ("webhooks"."status" <> 'PENDING' OR "webhooks"."next_attempt_at" IS NOT NULL),
	CONSTRAINT "webhooks_sending_has_lease" CHECK ("webhooks"."status" <> 'SENDING' OR "webhooks"."lease_until" IS NOT NULL),
	CONSTRAINT "webhooks_delivered_has_ts" CHECK ("webhooks"."status" <> 'DELIVERED' OR "webhooks"."delivered_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliveries_due_idx" ON "deliveries" USING btree ("next_attempt_at") WHERE "deliveries"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "deliveries_lease_idx" ON "deliveries" USING btree ("lease_until") WHERE "deliveries"."status" = 'SENDING';--> statement-breakpoint
CREATE INDEX "deliveries_receipt_idx" ON "deliveries" USING btree ("receipt_deadline_at") WHERE "deliveries"."status" = 'AWAITING_RECEIPT';--> statement-breakpoint
CREATE INDEX "webhooks_due_idx" ON "webhooks" USING btree ("next_attempt_at") WHERE "webhooks"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "webhooks_lease_idx" ON "webhooks" USING btree ("lease_until") WHERE "webhooks"."status" = 'SENDING';