-- FR-13 / A-06: an officer has at most one live outgoing delegation at any moment.
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_no_overlap"
  EXCLUDE USING gist ("from_officer_id" WITH =, tstzrange("valid_from", "valid_to") WITH &&)
  WHERE ("revoked_at" IS NULL);--> statement-breakpoint
-- A-06: delegated work counts as the original officer's, so an officer and their
-- delegate can never be two votes on the same revision.
CREATE UNIQUE INDEX "decisions_revision_counted_officer_unique"
  ON "decisions" ("revision_id", (coalesce("on_behalf_of", "actor_id")));
