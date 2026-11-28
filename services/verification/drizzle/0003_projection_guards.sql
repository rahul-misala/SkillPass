-- NN-05 in the database: the projection only moves forward, and a cancelled or replaced
-- certificate can never be shown as VALID again, whatever the application does.
-- DELETE/TRUNCATE stay allowed: the projection is derived data and moment 11 rebuilds it.
CREATE OR REPLACE FUNCTION certificate_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.certificate_id <> OLD.certificate_id OR NEW.number <> OLD.number THEN
    RAISE EXCEPTION 'certificate_status identity is immutable';
  END IF;
  IF NEW.last_aggregate_version <= OLD.last_aggregate_version THEN
    RAISE EXCEPTION 'certificate_status: aggregate version must increase (% -> %)',
      OLD.last_aggregate_version, NEW.last_aggregate_version;
  END IF;
  IF OLD.status IN ('CANCELLED', 'REPLACED') AND NEW.status = 'VALID' THEN
    RAISE EXCEPTION 'certificate_status: % certificate cannot become VALID', OLD.status;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER certificate_status_guard BEFORE UPDATE ON "certificate_status" FOR EACH ROW EXECUTE FUNCTION certificate_status_guard();
