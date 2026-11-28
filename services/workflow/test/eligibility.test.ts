import { describe, expect, it } from "vitest";
import { evaluate, RuleDefinitionSchema } from "../src/rules/definition.js";

const rule = { minAttendancePct: 75, minTheoryMarks: 40, practical: { minMarks: 50 } };

describe("eligibility (FR-06)", () => {
  it("passes when every criterion is met, boundaries inclusive", () => {
    expect(evaluate(rule, { attendancePct: 75, theoryMarks: 40, practicalMarks: 50 })).toEqual({
      eligible: true,
      reasons: [],
    });
  });

  it("lists a reason for every failed criterion", () => {
    expect(evaluate(rule, { attendancePct: 68, theoryMarks: 35, practicalMarks: 49 }).reasons).toEqual([
      "attendance 68% < 75%",
      "theory marks 35 < 40",
      "practical marks 49 < 50",
    ]);
  });

  it("missing practical fails only when the rule has one", () => {
    expect(evaluate(rule, { attendancePct: 90, theoryMarks: 90, practicalMarks: null }).reasons).toEqual([
      "practical result missing",
    ]);
    expect(evaluate({ minAttendancePct: 75, minTheoryMarks: 40 }, { attendancePct: 90, theoryMarks: 90, practicalMarks: null }).eligible).toBe(true);
  });

  it("rejects malformed definitions", () => {
    expect(RuleDefinitionSchema.safeParse({ minAttendancePct: 120, minTheoryMarks: 40 }).success).toBe(false);
    expect(RuleDefinitionSchema.safeParse({ minAttendancePct: 75, minTheoryMarks: 40, extra: 1 }).success).toBe(false);
  });
});
