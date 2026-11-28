import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DomainEvent } from "@skillpass/shared";
import { buildHandlers } from "../../src/handlers.js";
import { ctx, enabled, freshDb, issued, newCert, replaced, revoked, rows, type TestDb } from "./helpers.js";

type CertEvent = DomainEvent<"certificate.issued" | "certificate.revoked" | "certificate.replaced">;

describe.skipIf(!enabled)("projection from certificate.* (NN-05, out-of-order)", () => {
  let db: TestDb;
  const handlers = buildHandlers({});
  const apply = (e: CertEvent) =>
    db.db.transaction((tx) => (handlers[e.type] as (tx: unknown, e: CertEvent, c: typeof ctx) => Promise<void>)(tx, e, ctx));
  const statusOf = async (number: string) =>
    (await rows<{ status: string; v: number; replaced_by: string | null; holder_name: string }>(
      db,
      `SELECT status, last_aggregate_version v, replaced_by_number replaced_by, holder_name FROM certificate_status WHERE number = $1`,
      [number],
    ))[0];

  beforeAll(async () => {
    db = await freshDb("projection");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("issued -> VALID with the event's full state", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    expect(await statusOf(c.number)).toEqual({ status: "VALID", v: 1, replaced_by: null, holder_name: "Asha Patil" });
  });

  it("NN-05: revoked stays CANCELLED when an older issued event is redelivered", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await apply(revoked(c, 2));
    await apply(issued(c, 1)); // new eventId, so the inbox would not catch it
    expect(await statusOf(c.number)).toMatchObject({ status: "CANCELLED", v: 2 });
  });

  it("NN-05: replaced keeps REPLACED + link when an older issued event arrives after it", async () => {
    const c = newCert();
    await apply(replaced(c, "SP-NEW0-0000-01", 3));
    await apply(issued(c, 1));
    expect(await statusOf(c.number)).toMatchObject({ status: "REPLACED", v: 3, replaced_by: "SP-NEW0-0000-01" });
  });

  it("out of order: v3 then v2 leaves v3; the same version twice is a no-op", async () => {
    const c = newCert();
    await apply(revoked(c, 3));
    await apply(issued(c, 2));
    await apply(revoked(c, 3));
    expect(await statusOf(c.number)).toMatchObject({ status: "CANCELLED", v: 3 });
  });

  it("a higher version carries new full state (corrected holder name on a later event)", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await apply(issued({ ...c, holderName: "Asha R. Patil" }, 2));
    expect(await statusOf(c.number)).toMatchObject({ status: "VALID", v: 2, holder_name: "Asha R. Patil" });
  });

  describe("database guards (README 1.3: constraints first)", () => {
    it("a cancelled row can never be set back to VALID, even with a higher version", async () => {
      const c = newCert();
      await apply(issued(c, 1));
      await apply(revoked(c, 2));
      await expect(
        rows(db, `UPDATE certificate_status SET status='VALID', last_aggregate_version=9 WHERE number=$1`, [c.number]),
      ).rejects.toThrow(/cannot become VALID/);
    });

    it("the version can never go down or stay the same on update", async () => {
      const c = newCert();
      await apply(issued(c, 5));
      await expect(
        rows(db, `UPDATE certificate_status SET holder_name='x', last_aggregate_version=5 WHERE number=$1`, [c.number]),
      ).rejects.toThrow(/version must increase/);
    });

    it("REPLACED requires replaced_by_number, and only REPLACED may have one", async () => {
      const c = newCert();
      await apply(issued(c, 1));
      await expect(
        rows(db, `UPDATE certificate_status SET status='REPLACED', last_aggregate_version=2 WHERE number=$1`, [c.number]),
      ).rejects.toThrow(/certificate_status_replaced_by/);
      await expect(
        rows(db, `UPDATE certificate_status SET replaced_by_number='SP-X', last_aggregate_version=2 WHERE number=$1`, [c.number]),
      ).rejects.toThrow(/certificate_status_replaced_by/);
    });
  });
});
