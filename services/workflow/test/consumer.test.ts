import { randomUUID } from "node:crypto";
import amqplib from "amqplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectBroker,
  CONSUMERS,
  makeEnvelope,
  queues,
  RETRY_TIERS,
  startConsumer,
  type Broker,
  type Consumer,
  type Envelope,
  type SettleOutcome,
  type TopologyOptions,
} from "@skillpass/shared";
import { buildHandlers } from "../src/handlers.js";
import { enabled as dbEnabled, log, q, setup, type TestEnv } from "./support/harness.js";

const AMQP_URL = process.env.TEST_AMQP_URL;

describe("workflow consumer handlers", () => {
  it("has a handler for every event type workflow's queue is bound to", () => {
    const handlers = buildHandlers();
    for (const type of CONSUMERS.workflow) expect(handlers[type], type).toBeTypeOf("function");
  });
});

/** Bound-but-unused events are acked, so workflow.parking only holds real failures. */
describe.skipIf(!dbEnabled || !AMQP_URL)("workflow consumer: unused events are acked, not parked", () => {
  let env: TestEnv;
  let broker: Broker;
  let consumer: Consumer;
  const topology: TopologyOptions = { service: `itest_wf_${randomUUID().slice(0, 8)}`, bindings: [] };
  const settled = new Map<string, SettleOutcome>();

  const publish = (e: Envelope) =>
    broker.publisher.sendToQueue(queues.main(topology.service), Buffer.from(JSON.stringify(e)), {
      persistent: true,
      contentType: "application/json",
      messageId: e.eventId,
    });
  const waitSettled = async (id: string) => {
    for (let i = 0; i < 400 && !settled.has(id); i++) await new Promise((r) => setTimeout(r, 25));
    return settled.get(id);
  };
  const parked = async () => {
    const conn = await amqplib.connect(AMQP_URL!);
    const ch = await conn.createChannel();
    const { messageCount } = await ch.checkQueue(queues.parking(topology.service));
    await conn.close();
    return messageCount;
  };

  beforeAll(async () => {
    env = await setup();
    broker = connectBroker(AMQP_URL!, topology, log);
    await broker.publisher.waitForConnect();
    consumer = startConsumer({
      db: env.dbh.db,
      broker,
      topology,
      handlers: buildHandlers(),
      log,
      onSettled: ({ eventId, outcome }) => settled.set(eventId ?? "", outcome),
    });
    await consumer.channel.waitForConnect();
  });
  afterAll(async () => {
    await consumer?.close();
    await broker?.close();
    const conn = await amqplib.connect(AMQP_URL!);
    const ch = await conn.createChannel();
    for (const name of [queues.main(topology.service), queues.parking(topology.service), ...RETRY_TIERS.map((t) => queues.retry(topology.service, t.name))]) {
      await ch.deleteQueue(name).catch(() => undefined);
    }
    await conn.close();
    await env?.close();
  });

  it("certificate.issued is acked through the inbox and not parked", async () => {
    const certificateId = randomUUID();
    const ev = makeEnvelope({
      type: "certificate.issued",
      aggregateType: "certificate",
      aggregateId: certificateId,
      aggregateVersion: 1,
      correlationId: randomUUID(),
      payload: {
        certificateId,
        number: "SP-ABCD-EFGH-JK",
        candidateId: "C001",
        courseId: "course-1",
        batchId: randomUUID(),
        holderName: "Asha Devi",
        centreName: "Pune Skills Centre",
        issuedAt: new Date().toISOString(),
        status: "VALID",
        pdfKey: `certificates/${certificateId}.pdf`,
        contact: { phone: "+919800000001" },
      },
    });
    await publish(ev);
    expect(await waitSettled(ev.eventId)).toBe("handled");
    expect(await q(env, `SELECT event_type FROM inbox WHERE event_id = $1`, [ev.eventId])).toEqual([{ event_type: "certificate.issued" }]);
    expect(await parked()).toBe(0);
  });

  it("an event with no handler still parks (parking keeps catching real problems)", async () => {
    const ev = makeEnvelope({
      type: "certificate.render_requested",
      aggregateType: "certificate",
      aggregateId: randomUUID(),
      aggregateVersion: 0,
      correlationId: randomUUID(),
      payload: { certificateId: randomUUID() },
    });
    await publish(ev);
    expect(await waitSettled(ev.eventId)).toBe("parked");
    expect(await parked()).toBe(1);
  });
});
