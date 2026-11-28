import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enabled, q, setup, type TestEnv } from "./support/harness.js";

// NN-08 / FR-02: history tables reject UPDATE, DELETE and TRUNCATE at the database.
describe.skipIf(!enabled)("append-only history (NN-08)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await setup();
  });
  afterAll(() => env?.close());

  it("course_rules rows cannot be updated or deleted", async () => {
    await expect(q(env, `UPDATE course_rules SET reason = 'edited'`)).rejects.toThrow(/append-only/);
    await expect(q(env, `DELETE FROM course_rules`)).rejects.toThrow(/append-only/);
    await expect(q(env, `TRUNCATE course_rules CASCADE`)).rejects.toThrow(/append-only/);
  });

  it("every history table carries the update/delete and truncate triggers", async () => {
    const rows = await q<{ table: string; n: string }>(
      env,
      `SELECT c.relname AS table, count(*) AS n
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgfoid = 'append_only_forbid'::regproc
        GROUP BY c.relname`,
    );
    const got = Object.fromEntries(rows.map((r) => [r.table, Number(r.n)]));
    for (const table of ["course_rules", "batch_revisions", "revision_candidates", "decisions", "eligibility_overrides"]) {
      expect(got[table], table).toBe(2);
    }
  });
});
