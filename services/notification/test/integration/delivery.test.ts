import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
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
import { buildApp } from "../../src/app.js";
import { createDeliveryWorker, httpProviderClient, type DeliveryWorker } from "../../src/delivery/worker.js";
import { buildHandlers } from "../../src/handlers.js";
import { DEFAULT_DELIVERY_POLICY } from "../../src/policy.js";
import { connect, deleteQueues, enabled, freshDb, log, rows, testTopology, waitFor } from "./helpers.js";

const TOKEN = "provider-token-0123456789";
const MIN = 60_000;

const listen = async (app: Parameters<typeof request>[0] & { listen: (p: number) => Server }) => {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

function issued(certificateId = randomUUID()) {
  return makeEnvelope({
    type: "certificate.issued",
    aggregateType: "certificate",
    aggregateId: certificateId,
    aggregateVersion: 1,
    correlationId: randomUUID(),
    payload: {
      certificateId,
      number: `SP-${certificateId.slice(0, 8).toUpperCase()}`,
      candidateId: "cand-1",
      courseId: "course-1",
      batchId: "batch-1",
      holderName: "Asha Devi",
      centreName: "Centre A",
      issuedAt: new Date().toISOString(),
      status: "VALID",
      pdfKey: "pdf/x.pdf",
      contact: { phone: "+919800000001" },
    },
  });
}

/** Moment 4 / A-12 / A-13, end to end through the inbox consumer and the mock providers. */
describe.skipIf(!enabled)("certificate.issued -> WhatsApp/SMS delivery", () => {
  let db: DbHandle;
  let topology: TopologyOptions;
  let broker: Broker;
  let consumer: Consumer;
  let worker: DeliveryWorker;
  let mocks: Awaited<ReturnType<typeof listen>>;
  let notif: Awaited<ReturnType<typeof listen>>;
  let now = new Date("2026-11-28T10:00:00Z");
  const clock = () => now;
  let settled = 0;

  beforeAll(async () => {
    db = await freshDb("delivery");
    mocks = await listen(buildMocks({ log, providerToken: TOKEN, partnerSecret: "whsec_unused_0123456789" }));
    worker = createDeliveryWorker({
      db: db.db,
      log,
      clock,
      policy: DEFAULT_DELIVERY_POLICY,
      provider: httpProviderClient({
        urls: { WHATSAPP: `${mocks.url}/whatsapp`, SMS: `${mocks.url}/sms` },
        callbackUrl: "set-below",
        timeoutMs: 2_000,
      }),
    });
    notif = await listen(
      buildApp({ log, checks: {}, receipts: { token: TOKEN, apply: (r) => worker.applyReceipt(r) } }),
    );
    worker.setCallbackUrl(`${notif.url}/providers/receipts`);
    topology = testTopology();
    broker = await connect(topology);
    consumer = startConsumer({
      db: db.db,
      broker,
      topology,
      consumerName: "notification",
      handlers: buildHandlers({ clock, policy: DEFAULT_DELIVERY_POLICY, verifyBaseUrl: "http://verify.test" }),
      log,
      onSettled: () => void settled++,
    });
    await consumer.channel.waitForConnect();
  });

  afterAll(async () => {
    await consumer?.close();
    await broker?.close();
    if (topology) await deleteQueues(topology);
    mocks?.server.closeAllConnections();
    mocks?.server.close();
    notif?.server.close();
    await db?.close();
  });

  beforeEach(async () => {
    await request(mocks.url).post("/admin/reset");
  });

  const publish = (env: ReturnType<typeof issued>) =>
    broker.publisher.sendToQueue(queues.main(topology.service), Buffer.from(JSON.stringify(env)), {
      persistent: true,
      messageId: env.eventId,
    });

  /** Advance the fake clock in steps, running the worker at each one. */
  async function drive(totalMs: number, stepMs = MIN) {
    for (let t = 0; t <= totalMs; t += stepMs) {
      await worker.tick();
      now = new Date(now.getTime() + stepMs);
    }
  }

  const providerMessages = async () => (await request(mocks.url).get("/admin/messages")).body;
  const events = (certificateId: string) =>
    rows<{ event_type: string; envelope: { payload: Record<string, unknown> } }>(
      db,
      `SELECT event_type, envelope FROM outbox WHERE envelope->'payload'->>'certificateId' = $1 ORDER BY seq`,
      [certificateId],
    );

  it("WhatsApp always fails -> 3 WhatsApp attempts, then exactly one SMS", async () => {
    await request(mocks.url).put("/admin/faults/whatsapp").send({ failureRate: 1 });
    const env = issued();
    const cert = env.payload.certificateId;
    const before = settled;
    await publish(env);
    await waitFor(() => settled > before);

    await drive(12 * MIN); // WhatsApp: t0, +2m, +10m -> exhausted -> SMS queued and sent
    await waitFor(async () => (await events(cert)).some((e) => e.event_type === "notification.delivered"));
    await drive(3 * 60 * MIN, 5 * MIN); // long tail: nothing else may be sent

    const msgs = await providerMessages();
    expect(msgs.sms.filter((m: { text: string }) => m.text.includes(env.payload.number))).toHaveLength(1);
    expect(msgs.whatsapp).toHaveLength(0);

    const attempts = await rows<{ channel: string; outcome: string }>(
      db,
      `SELECT d.channel, a.outcome FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
       WHERE d.certificate_id = $1 ORDER BY a.id`,
      [cert],
    );
    expect(attempts).toEqual([
      { channel: "WHATSAPP", outcome: "FAILED" },
      { channel: "WHATSAPP", outcome: "FAILED" },
      { channel: "WHATSAPP", outcome: "FAILED" },
      { channel: "SMS", outcome: "ACCEPTED" },
    ]);

    const ev = await events(cert);
    expect(ev.map((e) => e.event_type)).toEqual(["notification.channel_failed", "notification.delivered"]);
    expect(ev[0]!.envelope.payload).toMatchObject({ channel: "WHATSAPP", attempts: 3 });
    expect(ev[1]!.envelope.payload).toMatchObject({ channel: "SMS", attempts: 1 });

    const ds = await rows(db, `SELECT channel, status FROM deliveries WHERE certificate_id = $1 ORDER BY channel`, [cert]);
    expect(ds).toEqual([
      { channel: "SMS", status: "DELIVERED" },
      { channel: "WHATSAPP", status: "FAILED" },
    ]);
  });

  it("duplicate event (same eventId, and a new eventId for the same certificate) -> one message", async () => {
    const env = issued();
    const cert = env.payload.certificateId;
    const sameCertNewEvent = { ...env, eventId: randomUUID() };
    const before = settled;
    await publish(env);
    await publish(env);
    await publish(sameCertNewEvent);
    await waitFor(() => settled >= before + 3);

    await drive(5 * MIN);
    await waitFor(async () => (await events(cert)).some((e) => e.event_type === "notification.delivered"));
    await drive(60 * MIN, 5 * MIN);

    const msgs = await providerMessages();
    expect(msgs.whatsapp).toHaveLength(1);
    expect(msgs.sms).toHaveLength(0);
    expect(await rows(db, `SELECT channel FROM deliveries WHERE certificate_id = $1`, [cert])).toEqual([
      { channel: "WHATSAPP" },
    ]);
    const inboxed = await rows(db, `SELECT event_id FROM inbox WHERE event_id = ANY($1::uuid[])`, [
      [env.eventId, sameCertNewEvent.eventId],
    ]);
    expect(inboxed).toHaveLength(2); // second copy of env was a duplicate; the new eventId hit the unique key
    expect((await events(cert)).map((e) => e.event_type)).toEqual(["notification.delivered"]);
  });

  describe("A-12 late WhatsApp receipt after the SMS fallback", () => {
    async function whatsappAcceptedButNoReceipt() {
      await request(mocks.url).put("/admin/faults/whatsapp").send({ lateReceiptMs: 3_600_000 });
      const env = issued();
      const before = settled;
      await publish(env);
      await waitFor(() => settled > before);
      await drive(16 * MIN); // accepted at t0, no receipt by +15m -> channel_failed -> SMS
      return env;
    }

    it("SMS already accepted -> both deliveries stand, both recorded, receipt marked late", async () => {
      const env = await whatsappAcceptedButNoReceipt();
      const cert = env.payload.certificateId;
      await waitFor(async () => (await events(cert)).some((e) => e.event_type === "notification.delivered"));
      await request(mocks.url).post("/admin/receipts/flush"); // the late WhatsApp receipt
      await waitFor(async () => (await events(cert)).filter((e) => e.event_type === "notification.delivered").length === 2);

      const ev = await events(cert);
      expect(ev.map((e) => [e.event_type, e.envelope.payload.channel])).toEqual([
        ["notification.channel_failed", "WHATSAPP"],
        ["notification.delivered", "SMS"],
        ["notification.delivered", "WHATSAPP"],
      ]);
      expect(await rows(db, `SELECT channel, status FROM deliveries WHERE certificate_id = $1 ORDER BY channel`, [cert])).toEqual([
        { channel: "SMS", status: "DELIVERED" },
        { channel: "WHATSAPP", status: "DELIVERED" },
      ]);
      const late = await rows(db, `SELECT r.channel, r.late FROM receipts r JOIN deliveries d ON d.id = r.delivery_id WHERE d.certificate_id = $1 ORDER BY r.channel`, [cert]);
      expect(late).toEqual([
        { channel: "SMS", late: false },
        { channel: "WHATSAPP", late: true },
      ]);
      const msgs = await providerMessages();
      expect(msgs.whatsapp).toHaveLength(1);
      expect(msgs.sms).toHaveLength(1);
    });

    it("SMS not accepted yet -> SMS cancelled, never sent", async () => {
      await request(mocks.url).put("/admin/faults/sms").send({ offline: true });
      const env = await whatsappAcceptedButNoReceipt();
      const cert = env.payload.certificateId;
      await request(mocks.url).post("/admin/receipts/flush");
      await waitFor(async () => (await events(cert)).some((e) => e.event_type === "notification.delivered"));
      await request(mocks.url).put("/admin/faults/sms").send({});
      await drive(2 * 60 * MIN, 5 * MIN);

      expect(await rows(db, `SELECT channel, status FROM deliveries WHERE certificate_id = $1 ORDER BY channel`, [cert])).toEqual([
        { channel: "SMS", status: "CANCELLED" },
        { channel: "WHATSAPP", status: "DELIVERED" },
      ]);
      expect((await providerMessages()).sms).toHaveLength(0);
      expect((await events(cert)).map((e) => e.event_type)).toEqual(["notification.channel_failed", "notification.delivered"]);
    });
  });

  it("provider timeout: retry with the same idempotency key is not a second message", async () => {
    await request(mocks.url).put("/admin/faults/whatsapp").send({ timeout: true, lateReceiptMs: 3_600_000 });
    const env = issued();
    const cert = env.payload.certificateId;
    const before = settled;
    await publish(env);
    await waitFor(() => settled > before);

    await worker.tick(); // times out after 2s; the provider did accept it
    await request(mocks.url).put("/admin/faults/whatsapp").send({ lateReceiptMs: 3_600_000 });
    await drive(3 * MIN);
    await request(mocks.url).post("/admin/receipts/flush");
    await waitFor(async () => (await events(cert)).some((e) => e.event_type === "notification.delivered"));

    expect((await providerMessages()).whatsapp).toHaveLength(1);
    const attempts = await rows<{ outcome: string }>(
      db,
      `SELECT a.outcome FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id WHERE d.certificate_id = $1 ORDER BY a.id`,
      [cert],
    );
    expect(attempts.map((a) => a.outcome)).toEqual(["TIMEOUT", "ACCEPTED"]);
  });
});
