import { z } from "zod";

const score = z.number().min(0).max(100);

/** FR-01: a course's qualifying rule, held as data (NN-12). */
export const RuleDefinitionSchema = z
  .object({
    minAttendancePct: score,
    minTheoryMarks: score,
    practical: z.object({ minMarks: score }).strict().optional(),
  })
  .strict();
export type RuleDefinition = z.infer<typeof RuleDefinitionSchema>;

export interface CandidateScores {
  attendancePct: number;
  theoryMarks: number;
  practicalMarks: number | null;
}

export interface Eligibility {
  eligible: boolean;
  reasons: string[];
}

/** FR-06: eligibility with a human-readable reason for every failed criterion. */
export function evaluate(rule: RuleDefinition, c: CandidateScores): Eligibility {
  const reasons: string[] = [];
  if (c.attendancePct < rule.minAttendancePct) {
    reasons.push(`attendance ${c.attendancePct}% < ${rule.minAttendancePct}%`);
  }
  if (c.theoryMarks < rule.minTheoryMarks) {
    reasons.push(`theory marks ${c.theoryMarks} < ${rule.minTheoryMarks}`);
  }
  if (rule.practical) {
    if (c.practicalMarks === null) reasons.push("practical result missing");
    else if (c.practicalMarks < rule.practical.minMarks) {
      reasons.push(`practical marks ${c.practicalMarks} < ${rule.practical.minMarks}`);
    }
  }
  return { eligible: reasons.length === 0, reasons };
}
