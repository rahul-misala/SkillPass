-- README 3.3: the outbox is the permanent event log. Rows are never deleted.
CREATE OR REPLACE FUNCTION outbox_forbid_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'outbox is append-only: % is not allowed', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER outbox_no_delete BEFORE DELETE ON "outbox" FOR EACH ROW EXECUTE FUNCTION outbox_forbid_delete();--> statement-breakpoint
CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON "outbox" FOR EACH STATEMENT EXECUTE FUNCTION outbox_forbid_delete();
