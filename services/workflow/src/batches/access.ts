import { eq } from "drizzle-orm";
import type { Claims, DbOrTx } from "@skillpass/shared";
import { batches } from "../db/schema.js";
import { forbidden, notFound } from "../http/errors.js";

export type Batch = typeof batches.$inferSelect;

/** Load a batch; with `lock`, hold its row (FOR UPDATE) for the rest of the transaction. */
export async function loadBatch(db: DbOrTx, id: string, lock = false): Promise<Batch> {
  const query = db.select().from(batches).where(eq(batches.id, id));
  const [batch] = lock ? await query.for("update") : await query;
  if (!batch) throw notFound("batch not found");
  return batch;
}

/** README 1.1 scoping: own centre, own district, or state-wide roles. */
export function canView(c: Claims, b: Batch): boolean {
  switch (c.role) {
    case "CENTRE":
      return c.centreId === b.centreId;
    case "DISTRICT_OFFICER":
      return c.districtId === b.districtId;
    case "QUALITY":
    case "STATE_OFFICE":
      return true;
    default:
      return false;
  }
}

export function assertView(c: Claims, b: Batch): void {
  if (!canView(c, b)) throw forbidden("not your batch");
}

/** Only staff of the batch's own centre may edit or submit it. */
export function assertOwnCentre(c: Claims, b: Batch): void {
  if (c.role !== "CENTRE" || c.centreId !== b.centreId) throw forbidden("only the batch's centre can do this");
}

export const EDITABLE: readonly Batch["stage"][] = ["DRAFT", "RETURNED"];
