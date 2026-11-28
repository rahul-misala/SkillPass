-- Attempt history is evidence (A-12 "accepted and recorded"): never edited or deleted.
CREATE OR REPLACE FUNCTION attempts_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER delivery_attempts_append_only BEFORE UPDATE OR DELETE ON "delivery_attempts" FOR EACH ROW EXECUTE FUNCTION attempts_append_only();--> statement-breakpoint
CREATE TRIGGER webhook_attempts_append_only BEFORE UPDATE OR DELETE ON "webhook_attempts" FOR EACH ROW EXECUTE FUNCTION attempts_append_only();
