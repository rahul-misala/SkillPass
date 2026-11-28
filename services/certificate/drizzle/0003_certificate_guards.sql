-- Lifecycle PENDING -> VALID -> CANCELLED | REPLACED (README 3.2). A-18: cancellation is final.
-- Identity columns never change once written; certificates are never deleted (the audit points at them).
CREATE OR REPLACE FUNCTION certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'certificates cannot be deleted';
  END IF;
  IF NEW.id <> OLD.id OR NEW.certificate_number <> OLD.certificate_number OR NEW.candidate_id <> OLD.candidate_id
     OR NEW.course_id <> OLD.course_id OR NEW.batch_id <> OLD.batch_id OR NEW.pdf_key <> OLD.pdf_key THEN
    RAISE EXCEPTION 'certificate identity columns are immutable';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING' AND NEW.status = 'VALID')
    OR (OLD.status = 'VALID' AND NEW.status IN ('CANCELLED', 'REPLACED'))
  ) THEN
    RAISE EXCEPTION 'illegal certificate transition % -> %', OLD.status, NEW.status;
  END IF;
  IF OLD.status IN ('CANCELLED', 'REPLACED') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'certificate % is final', OLD.status;
  END IF;
  IF NEW.status <> OLD.status AND NEW.aggregate_version <= OLD.aggregate_version THEN
    RAISE EXCEPTION 'aggregate_version must increase on a status change';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER certificates_guard BEFORE UPDATE OR DELETE ON "certificates" FOR EACH ROW EXECUTE FUNCTION certificates_guard();--> statement-breakpoint
CREATE TRIGGER certificates_no_truncate BEFORE TRUNCATE ON "certificates" FOR EACH STATEMENT EXECUTE FUNCTION outbox_forbid_delete();--> statement-breakpoint
-- NN-08 / FR-28: the audit trail is append-only.
CREATE OR REPLACE FUNCTION append_only_forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER certificate_audit_append_only BEFORE UPDATE OR DELETE ON "certificate_audit" FOR EACH ROW EXECUTE FUNCTION append_only_forbid();--> statement-breakpoint
CREATE TRIGGER certificate_audit_no_truncate BEFORE TRUNCATE ON "certificate_audit" FOR EACH STATEMENT EXECUTE FUNCTION append_only_forbid();
