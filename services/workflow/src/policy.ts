/**
 * Approval policy (README A-03, A-05). Course rules are data (NN-12); these are
 * process settings, not eligibility rules.
 */
export const DISTRICT_VOTES_REQUIRED = 2; // A-03: approve and reject both need two distinct officers

export const SLA_HOURS = { DISTRICT: 48, QUALITY: 48, STATE: 24 } as const; // A-05

export const dueAt = (stage: keyof typeof SLA_HOURS, from = new Date()) =>
  new Date(from.getTime() + SLA_HOURS[stage] * 3_600_000);
