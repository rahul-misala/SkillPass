import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DbHandle } from "@skillpass/shared";
import { enabled, freshDb } from "./helpers.js";

/** README 1.3: invariants are enforced by DB constraints first. */
describe.skipIf(!enabled)("notification schema constraints", () => {
  let db: DbHandle;
  beforeAll(async () => {
    db = await freshDb("schema");
  });
  afterAll(() => db.close());

  const insertDelivery = (certificateId: string, channel: string, extra: Record<string, unknown> = {}) => {
    const v = {
      certificate_id: certificateId,
      certificate_number: "SP-1",
      channel,
      phone: "+919800000001",
      body: "hi",
      status: "PENDING",
      max_attempts: 3,
      next_attempt_at: new Date(),
      idempotency_key: `notif:${certificateId}:${channel}`,
      correlation_id: "c",
      ...extra,
    };
    const cols = Object.keys(v);
    return db.pool.query(
      `INSERT INTO deliveries (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
      Object.values(v),
    );
  };

  it("one delivery row per (certificate_id, channel)", async () => {
    const cert = randomUUID();
    await insertDelivery(cert, "WHATSAPP");
    await insertDelivery(cert, "SMS");
    await expect(insertDelivery(cert, "WHATSAPP", { idempotency_key: "other" })).rejects.toThrow(
      /deliveries_certificate_channel_unique/,
    );
  });

  it("rejects unknown channels/statuses and attempts beyond max_attempts", async () => {
    await expect(insertDelivery(randomUUID(), "FAX")).rejects.toThrow(/deliveries_channel_check/);
    await expect(insertDelivery(randomUUID(), "SMS", { status: "LOST" })).rejects.toThrow(/deliveries_status_check/);
    await expect(insertDelivery(randomUUID(), "SMS", { attempts: 4 })).rejects.toThrow(/deliveries_attempts_check/);
  });

  it("status-dependent columns must be present", async () => {
    await expect(insertDelivery(randomUUID(), "SMS", { status: "DELIVERED" })).rejects.toThrow(
      /deliveries_delivered_has_ts/,
    );
    await expect(insertDelivery(randomUUID(), "SMS", { status: "AWAITING_RECEIPT" })).rejects.toThrow(
      /deliveries_awaiting_has_message/,
    );
  });

  it("delivery_attempts is append-only", async () => {
    const { rows } = await insertDelivery(randomUUID(), "SMS");
    const id = rows[0].id;
    await db.pool.query(
      `INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, outcome) VALUES ($1, 1, now(), 'FAILED')`,
      [id],
    );
    await expect(
      db.pool.query(`INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, outcome) VALUES ($1, 1, now(), 'FAILED')`, [id]),
    ).rejects.toThrow(/unique/);
    await expect(db.pool.query(`UPDATE delivery_attempts SET outcome = 'ACCEPTED'`)).rejects.toThrow(/append-only/);
    await expect(db.pool.query(`DELETE FROM delivery_attempts`)).rejects.toThrow(/append-only/);
  });

  it("one webhook per (partner_id, source_event_id)", async () => {
    const partner = randomUUID();
    const src = randomUUID();
    const ins = () =>
      db.pool.query(
        `INSERT INTO webhooks (partner_id, source_event_id, body, status, next_attempt_at, deadline_at, correlation_id)
         VALUES ($1, $2, '{}', 'PENDING', now(), now() + interval '72 hours', 'c')`,
        [partner, src],
      );
    await ins();
    await expect(ins()).rejects.toThrow(/webhooks_partner_source_unique/);
  });
});
