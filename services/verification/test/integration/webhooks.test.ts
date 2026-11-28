import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEvent, type DomainEvent } from "@skillpass/shared";
import { buildHandlers } from "../../src/handlers.js";
import { ctx, enabled, freshDb, issued, newCert, replaced, revoked, rows, type Cert, type TestDb } from "./helpers.js";

type CertEvent = DomainEvent<"certificate.issued" | "certificate.revoked" | "certificate.replaced">;
type OutRow = { event_type: string; envelope: DomainEvent<"partner.webhook.requested"> };

describe.skipIf(!enabled)("lookup log -> partner.webhook.requested on revoke/replace (FR-25, A-16, moment 7)", () => {
  let db: TestDb;
  const handlers = buildHandlers({});
  const apply = (e: CertEvent) =>
    db.db.transaction((tx) => (handlers[e.type] as (t: unknown, e: CertEvent, c: typeof ctx) => Promise<void>)(tx, e, ctx));
  const partnerA = randomUUID();
  const partnerB = randomUUID();
  const partnerC = randomUUID();

  const webhooksFor = async (number: string) =>
    rows<OutRow>(db, `SELECT event_type, envelope FROM outbox WHERE envelope->'payload'->>'certificateNumber' = $1 ORDER BY seq`, [number]);
  const checked = (partner: string, c: Cert) =>
    rows(db, `INSERT INTO partner_lookups (partner_id, certificate_number) VALUES ($1, $2)`, [partner, c.number]);

  beforeAll(async () => {
    db = await freshDb("webhooks");
    for (const [id, name] of [[partnerA, "A"], [partnerB, "B"], [partnerC, "C"]]) {
      await rows(db, `INSERT INTO partners (id, name) VALUES ($1, $2)`, [id, name]);
    }
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("revoked -> one webhook request per partner that checked it, none for the others", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await checked(partnerA, c);
    const ev = revoked(c, 2);
    await apply(ev);
    const out = await webhooksFor(c.number);
    expect(out).toHaveLength(1);
    expect(out[0]!.event_type).toBe("partner.webhook.requested");
    const env = parseEvent(out[0]!.envelope) as DomainEvent<"partner.webhook.requested">;
    expect(env.payload).toEqual({ partnerId: partnerA, certificateNumber: c.number, newStatus: "CANCELLED", sourceEventId: ev.eventId });
    expect(env.causationId).toBe(ev.eventId);
    expect(env.correlationId).toBe(ev.correlationId);
  });

  it("replaced -> webhook carries the replacement number", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await checked(partnerA, c);
    await checked(partnerB, c);
    await apply(replaced(c, "SP-NEW0-0000-09", 2));
    const out = await webhooksFor(c.number);
    expect(out.map((o) => o.envelope.payload.partnerId).sort()).toEqual([partnerA, partnerB].sort());
    for (const o of out) expect(o.envelope.payload).toMatchObject({ newStatus: "REPLACED", replacedByNumber: "SP-NEW0-0000-09" });
  });

  it("issued, stale and repeated events send nothing", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    await checked(partnerA, c);
    await apply(issued(c, 1));
    await apply(revoked(c, 3));
    await apply(revoked(c, 2)); // older than what we have
    await apply(revoked(c, 3)); // same version again
    expect(await webhooksFor(c.number)).toHaveLength(1);
  });

  it("race: a revoke during an open partner lookup waits for it and still notifies that partner", async () => {
    const c = newCert();
    await apply(issued(c, 1));
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    try {
      // exactly what POST /partner/v1/verify does inside its transaction
      await client.query("BEGIN");
      const seen = await client.query(`SELECT status FROM certificate_status WHERE number = ANY($1) FOR SHARE`, [[c.number]]);
      expect(seen.rows[0].status).toBe("VALID");
      await client.query(`INSERT INTO partner_lookups (partner_id, certificate_number) VALUES ($1, $2)`, [partnerC, c.number]);

      let done = false;
      const revoke = apply(revoked(c, 2)).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false); // blocked on the row lock
      await client.query("COMMIT");
      await revoke;
    } finally {
      await client.end();
    }
    const out = await webhooksFor(c.number);
    expect(out.map((o) => o.envelope.payload.partnerId)).toEqual([partnerC]);
  });
});
