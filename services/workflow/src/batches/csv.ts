import { parse } from "csv-parse/sync";

export const MAX_ROWS = 500; // A-22
export const REQUIRED_COLUMNS = ["candidate_id", "name", "dob", "phone", "attendance_pct", "theory_marks"] as const;
export const OPTIONAL_COLUMNS = ["practical_marks"] as const;

export interface CandidateRow {
  candidateId: string;
  name: string;
  dob: string;
  phone: string;
  attendancePct: number;
  theoryMarks: number;
  practicalMarks: number | null;
}

export interface RowError {
  /** Spreadsheet row number: the header is row 1. */
  row: number;
  column: string;
  message: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_\-/]{0,63}$/;
const PHONE = /^\+?[0-9]{10,15}$/;
const NUMBER = /^\d+(\.\d+)?$/;

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s) && d.getTime() < Date.now();
}

type Field = keyof CandidateRow;
type Check = (raw: string) => { value: unknown } | { error: string };

const score = (required: boolean): Check => (raw) => {
  if (raw === "") return required ? { error: "required" } : { value: null };
  if (!NUMBER.test(raw)) return { error: `"${raw}" is not a number` };
  const n = Number(raw);
  return n <= 100 ? { value: n } : { error: `${n} is outside 0-100` };
};

const FIELDS: { column: string; field: Field; check: Check }[] = [
  { column: "candidate_id", field: "candidateId", check: (v) => (ID.test(v) ? { value: v } : { error: v ? "invalid candidate ID" : "required" }) },
  { column: "name", field: "name", check: (v) => (v.length >= 1 && v.length <= 200 ? { value: v } : { error: v ? "too long" : "required" }) },
  { column: "dob", field: "dob", check: (v) => (isRealDate(v) ? { value: v } : { error: v ? `"${v}" is not a past date (YYYY-MM-DD)` : "required" }) },
  { column: "phone", field: "phone", check: (v) => (PHONE.test(v) ? { value: v } : { error: v ? "must be 10-15 digits, optional +" : "required" }) },
  { column: "attendance_pct", field: "attendancePct", check: score(true) },
  { column: "theory_marks", field: "theoryMarks", check: score(true) },
  { column: "practical_marks", field: "practicalMarks", check: score(false) },
];

/** Moment 1: validate the whole file in memory and report every error, or return every row. */
export function parseCandidatesCsv(text: string): { rows: CandidateRow[] } | { errors: RowError[] } {
  let records: string[][];
  try {
    records = parse(text, { bom: true, trim: true, relax_column_count: true, skip_empty_lines: false });
  } catch (err) {
    const line = (err as { lines?: number }).lines ?? 1;
    return { errors: [{ row: line, column: "*", message: `unreadable CSV: ${(err as Error).message}` }] };
  }
  const header = (records[0] ?? []).map((h) => h.toLowerCase());
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) return { errors: missing.map((column) => ({ row: 1, column, message: "missing column" })) };

  const index = new Map(header.map((h, i) => [h, i]));
  const errors: RowError[] = [];
  const rows: CandidateRow[] = [];
  const seen = new Map<string, number>();
  let dataRows = 0;

  records.slice(1).forEach((rec, i) => {
    const rowNo = i + 2;
    if (rec.every((v) => v === "")) return; // blank line
    dataRows++;
    const out: Partial<Record<Field, unknown>> = {};
    let ok = true;
    for (const f of FIELDS) {
      const col = index.get(f.column);
      const result = f.check(col === undefined ? "" : (rec[col] ?? ""));
      if ("error" in result) {
        errors.push({ row: rowNo, column: f.column, message: result.error });
        ok = false;
      } else out[f.field] = result.value;
    }
    const id = out.candidateId as string | undefined;
    if (id !== undefined) {
      const first = seen.get(id);
      if (first !== undefined) {
        errors.push({ row: rowNo, column: "candidate_id", message: `duplicate of row ${first}` });
        ok = false;
      } else seen.set(id, rowNo);
    }
    if (ok) rows.push(out as CandidateRow);
  });

  if (dataRows === 0) errors.push({ row: 2, column: "*", message: "file has no candidate rows" });
  if (dataRows > MAX_ROWS) errors.push({ row: MAX_ROWS + 2, column: "*", message: `more than ${MAX_ROWS} rows` });
  return errors.length ? { errors } : { rows };
}
