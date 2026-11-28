import { and, eq } from "drizzle-orm";
import type { Tx } from "@skillpass/shared";
import { batches } from "../db/schema.js";
import { conflict } from "../http/errors.js";
import type { Batch } from "./access.js";

type Changes = Partial<Pick<Batch, "stage" | "currentRevision" | "stageDueAt">>;

/**
 * NN-09 conditional transition: applies only if the batch is still in the stage
 * and version we read. Callers hold the row lock, so a miss means a bug or a
 * concurrent writer outside the lock; either way nothing is written.
 */
export async function transition(tx: Tx, b: Batch, set: Changes): Promise<Batch> {
  const [row] = await tx
    .update(batches)
    .set({ ...set, version: b.version + 1 })
    .where(and(eq(batches.id, b.id), eq(batches.stage, b.stage), eq(batches.version, b.version)))
    .returning();
  if (!row) throw conflict("batch changed concurrently; retry");
  return row;
}
