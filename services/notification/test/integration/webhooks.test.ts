import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  makeEnvelope,
  queues,
  startConsumer,
  type Broker,
  type Consumer,
  type DbHandle,
  type TopologyOptions,
} from "@skillpass/shared";
import { buildApp as buildMocks } from "../../../mocks/src/app.js";
import { buildHandlers } from "../../src/handlers.js";
import { DEFAULT_DELIVERY_POLICY, DEFAULT_WEBHOOK_POLICY } from "../../src/policy.js";
import { createWebhookWorker, webhookHandlers, type WebhookWorker } from "../../src/webhooks/worker.js";
import { connect, deleteQueues, enabled, freshDb, log, rows, testTopology, waitFor } from "./helpers.js";

const SECRET = "whsec_partner_test_0123456789";
const MIN = 60_000;

function requested(partnerId: string) {
  return makeEnvelope({
    type: "partner.webhook.requested",
    aggregateType: "partner_webhook",
    aggregateId: partnerId,
    aggregateVersion: 1,
    correlationId: randomUUID(),
    payload: {
      partnerId,
      certificateNumber: `SP-${randomUUID().slice(0, 8).toUpperCase()}`,
      newStatus: "CANCELLED" as const,
      sourceEventId: randomUUID(),
    },
  });
}

/** Moment 7 / NN-11 / A-17. */
describe.skipIf(!enabled)("partner.webhook.requested -> signed webhook", () => {
  let db: DbHandle;
  let topology: TopologyOptions;
  let broker: Broker;
  let consumer: Consumer;
  let worker: WebhookWorker;
  let mocksUrl: string;
  let closeMocks: () => void;
  let now = new Date("2026-11-28T10:00:00Z");
  const clock = () => now;
  let settled = 0;

  beforeAll(async () => {
    db = await freshDb("webhooks");
    const server = buildMocks({ log, providerToken: "unused-token-0123456789", partnerSecret: SECRET }).listen(0);
    await new Promise((r) => server.once("listening", r));
    mocksUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeMocks = () => {
      server.closeAllConnections();
      server.close();
    };
    worker = createWebhookWorker({ db: db.db, log, clock, policy: DEFAULT_WEBHOOK_POLICY, worker: { httpTimeoutMs: 2_000 } });
    topology = testTopology();
    broker = await connect(topology);
    consumer = startConsumer({
      db: db.db,
      broker,
      topology,
      consumerName: "notification",
      handlers: buildHandlers(
        { clock, policy: DEFAULT_DELIVERY_POLICY, verifyBaseUrl: "http://verify.test" },
        webhookHandlers({ clock, policy: DEFAULT_WEBHOOK_POLICY }),
      ),
      log,
      onSettled: () => void settled++,
    });
    await consumer.channel.waitForConnect();
  });

  afterAll(async () => {
    await consumer?.close();
    await broker?.close();
    if (topology) await deleteQueues(topology);
    closeMocks?.();
    await db?.close();
  });

  beforeEach(async () => {
    await request(mocksUrl).post("/admin/reset");
  });

  async function addPartner() {
    const partnerId = randomUUID();
    await db.pool.query(`INSERT INTO partner_endpoints (partner_id, url, signing_secret) VALUES ($1, $2, $3)`, [
      partnerId,
      `${mocksUrl}/partner/webhook`,
      SECRET,
    ]);
    return partnerId;
  }

  async function publish(env: ReturnType<typeof requested>) {
    const before = settled;
    await broker.publisher.sendToQueue(queues.main(topology.service), Buffer.from(JSON.stringify(env)), {
      persistent: true,
      messageId: env.eventId,
    });
    await waitFor(() => settled > before);
  }

  async function drive(totalMs: number, stepMs = MIN) {
    for (let t = 0; t <= totalMs; t += stepMs) {
      await worker.tick();
      now = new Date(now.getTime() + stepMs);
    }
  }

  const partnerView = async () => (await request(mocksUrl).get("/admin/messages")).body.partner;
  const webhookEvents = (partnerId: string) =>
    rows<{ event_type: string }>(
      db,
      `SELECT event_type FROM outbox WHERE envelope->'payload'->>'partnerId' = $1 ORDER BY seq`,
      [partnerId],
    );

  it("partner offline for 1h (simulated), then online -> delivered once with a valid signature", async () => {
    const partnerId = await addPartner();
    await request(mocksUrl).put("/admin/faults/partner").send({ offline: true });
    const env = requested(partnerId);
    await publish(env);
    await publish(env); // duplicate event: still one webhook

    await drive(60 * MIN);
    const offline = await partnerView();
    expect(offline.accepted).toHaveLength(0);
    expect(offline.received).toBeGreaterThan(3); // it really did retry with backoff while offline

    await request(mocksUrl).put("/admin/faults/partner").send({});
    await drive(3 * 60 * MIN);
    const online = await partnerView();
    expect(online.accepted).toHaveLength(1);
    await drive(6 * 60 * MIN, 10 * MIN);
    expect((await partnerView()).received).toBe(online.received); // nothing sent after delivery

    const [hook] = await rows<{ id: string; status: string; body: string }>(
      db,
      `SELECT id, status, body FROM webhooks WHERE partner_id = $1`,
      [partnerId],
    );
    expect(hook!.status).toBe("DELIVERED");
    const got = online.accepted[0];
    expect(got.eventId).toBe(hook!.id);
    expect(got.body).toBe(hook!.body);
    expect(JSON.parse(got.body)).toMatchObject({
      eventId: hook!.id,
      type: "certificate.revoked",
      data: { certificateNumber: env.payload.certificateNumber, status: "CANCELLED" },
    });
    // Verify independently, exactly as README 8.2 tells partners to.
    const expected = createHmac("sha256", SECRET).update(`${got.timestamp}.${got.body}`).digest();
    const sig = Buffer.from(String(got.signature).replace(/^v1=/, ""), "hex");
    expect(sig.length === expected.length && timingSafeEqual(sig, expected)).toBe(true);
    expect(Number(got.timestamp)).toBeGreaterThanOrEqual(Math.floor(new Date("2026-11-28T11:00:00Z").getTime() / 1000));

    expect((await webhookEvents(partnerId)).map((e) => e.event_type)).toEqual(["webhook.delivered"]);
    const attempts = await rows<{ outcome: string }>(db, `SELECT outcome FROM webhook_attempts WHERE webhook_id = $1 ORDER BY id`, [hook!.id]);
    expect(attempts.at(-1)!.outcome).toBe("DELIVERED");
    expect(attempts.filter((a) => a.outcome === "DELIVERED")).toHaveLength(1);
  });

  it("dead-letters after the 72h window", async () => {
    const partnerId = await addPartner();
    await request(mocksUrl).put("/admin/faults/partner").send({ offline: true });
    await publish(requested(partnerId));
    await drive(73 * 60 * MIN, 30 * MIN);
    const [hook] = await rows<{ status: string }>(db, `SELECT status FROM webhooks WHERE partner_id = $1`, [partnerId]);
    expect(hook!.status).toBe("DEAD_LETTERED");
    expect((await webhookEvents(partnerId)).map((e) => e.event_type)).toEqual(["webhook.dead_lettered"]);
  });

  it("no active endpoint -> dead-lettered, not retried forever", async () => {
    const partnerId = randomUUID();
    await publish(requested(partnerId));
    await drive(2 * MIN);
    const [hook] = await rows<{ status: string; last_error: string }>(
      db,
      `SELECT status, last_error FROM webhooks WHERE partner_id = $1`,
      [partnerId],
    );
    expect(hook).toMatchObject({ status: "DEAD_LETTERED", last_error: "no active partner endpoint" });
  });
});
