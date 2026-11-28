import type { Role } from "@skillpass/shared";
import type { ReviewStage } from "./db/schema.js";

/**
 * Approval policy (README A-03, A-05). Course rules are data (NN-12); these are
 * process settings, not eligibility rules.
 */
export const DISTRICT_VOTES_REQUIRED = 2; // A-03: approve and reject both need two distinct officers

/** Votes (and so tasks) each review stage needs. */
export const VOTES_FOR_STAGE: Record<ReviewStage, number> = { DISTRICT: DISTRICT_VOTES_REQUIRED, QUALITY: 1, STATE: 1 };

/** Who works each review stage. */
export const ROLE_FOR_STAGE: Record<ReviewStage, Role> = { DISTRICT: "DISTRICT_OFFICER", QUALITY: "QUALITY", STATE: "STATE_OFFICE" };

/** A-05: SLA per review stage, in seconds. Loaded from config; tests pass short values. */
export type SlaConfig = Record<ReviewStage, number>;
export const DEFAULT_SLA: SlaConfig = { DISTRICT: 48 * 3600, QUALITY: 48 * 3600, STATE: 24 * 3600 };

/** A-05: reassign once this fraction of the SLA has passed; escalate at 1. */
export const REASSIGN_AT = 0.75;

export const dueAt = (sla: SlaConfig, stage: ReviewStage, from = new Date()) =>
  new Date(from.getTime() + sla[stage] * 1000);
