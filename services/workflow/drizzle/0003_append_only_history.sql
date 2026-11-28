-- NN-08 / FR-02: decision history and rule versions are append-only.
-- The service role owns these tables, so revoking grants would not stop it; triggers stop everyone.
CREATE OR REPLACE FUNCTION append_only_forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER course_rules_append_only BEFORE UPDATE OR DELETE ON "course_rules" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER course_rules_no_truncate BEFORE TRUNCATE ON "course_rules" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER batch_revisions_append_only BEFORE UPDATE OR DELETE ON "batch_revisions" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER batch_revisions_no_truncate BEFORE TRUNCATE ON "batch_revisions" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER revision_candidates_append_only BEFORE UPDATE OR DELETE ON "revision_candidates" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER revision_candidates_no_truncate BEFORE TRUNCATE ON "revision_candidates" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER decisions_append_only BEFORE UPDATE OR DELETE ON "decisions" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER decisions_no_truncate BEFORE TRUNCATE ON "decisions" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER eligibility_overrides_append_only BEFORE UPDATE OR DELETE ON "eligibility_overrides" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER eligibility_overrides_no_truncate BEFORE TRUNCATE ON "eligibility_overrides" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();
