import type { StatusRow } from "../db/schema.js";

/**
 * README 8.1 VerifyResult, A-14: status, number, holder name, course, centre, issue date.
 * Built from an allow-list: phone, dob, candidate and batch IDs are never in the projection's answer.
 */
export interface VerifyResult {
  number: string;
  status: "VALID" | "CANCELLED" | "REPLACED" | "NOT_FOUND";
  holderName?: string;
  /** Known limitation: events carry only courseId, so this is the course ID. */
  course?: string;
  centre?: string;
  issuedAt?: string;
  replacedBy?: string;
}

export const normaliseNumber = (n: string) => n.trim().toUpperCase();

export function toResult(number: string, row: StatusRow | undefined): VerifyResult {
  if (!row) return { number, status: "NOT_FOUND" };
  return {
    number: row.number,
    status: row.status,
    holderName: row.holderName,
    course: row.courseId,
    centre: row.centreName,
    issuedAt: row.issuedAt.toISOString().slice(0, 10),
    ...(row.replacedByNumber ? { replacedBy: row.replacedByNumber } : {}),
  };
}
