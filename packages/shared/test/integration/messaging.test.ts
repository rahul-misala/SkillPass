import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  createOutboxRelay,
  enqueue,
  queues,
  startConsumer,
  type Broker,
  type Consumer,
  type DbHandle,
  type EventHandler,
  type SettleOutcome,
  type TopologyOptions,
} from "../../src/index.js";
import {
  connect,
  count,
  deleteQueues,
  enabled,
  freshDb,
  log,
  sampleEvent,
  testTopology,
  waitFor,
} from "./helpers.js";

describe.skipIf(!enabled)("outbox relay + inbox consumer (README 3.3)", () => {
  let db: DbHandle & { url: string };
  let topology: TopologyOptions;
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    db = await freshDb();
  });
  afterAll(async () => {
    await db.close();
  });
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
    await deleteQueues(topology);
  });

  async function broker(): Promise<Broker> {
    const b = await connect(topology);
    cleanup.push(() => b.close());
    return b;
  }

  const recordEffect: EventHandler = async (tx, event) => {
    await tx.execute(sql`INSERT INTO test_effects (event_id) VALUES (${event.eventId})`);
  };

  it("(a) duplicate delivery: handler side effect is applied once", async () => {
    topology = testTopology();
    const b = await broker();
    const outcomes: SettleOutcome[] = [];
    const consumer = startConsumer({
      db: db.db,
      broker: b,
      topology,
      log,
      handlers: { "certificate.issued": recordEffect },
      onSettled: ({ outcome }) => outcomes.push(outcome),
    });
    cleanup.push(() => consumer.close());
    await consumer.channel.waitForConnect();

    const event = sampleEvent();
    const body = Buffer.from(JSON.stringify(event));
    await b.publisher.sendToQueue(queues.main(topology.service), body, { messageId: event.eventId });
    await b.publisher.sendToQueue(queues.main(topology.service), body, { messageId: event.eventId });

    await waitFor(() => outcomes.length === 2);
    expect(outcomes.sort()).toEqual(["duplicate", "handled"]);
    expect(await count(db, `SELECT count(*) n FROM test_effects WHERE event_id = '${event.eventId}'`)).toBe(1);
    expect(await count(db, `SELECT count(*) n FROM inbox WHERE event_id = '${event.eventId}'`)).toBe(1);
  });

  it("(b) two relays never double-claim; rows are kept, not deleted", async () => {
    topology = testTopology();
    const b1 = await broker();
    const b2 = await broker();
    const listener = await broker();
    const mainQueue = queues.main(topology.service);

    const N = 300;
    await db.db.transaction(async (tx) => {
      for (let i = 0; i < N; i++) await enqueue(tx, sampleEvent(), { exchange: "", routingKey: mainQueue });
    });

    const received: string[] = [];
    await listener.publisher.addSetup((ch: import("amqplib").ConfirmChannel) =>
      ch.consume(mainQueue, (m) => {
        if (m) {
          received.push(m.properties.messageId as string);
          ch.ack(m);
        }
      }),
    );

    // Separate pools = two independent relay processes.
    const db2 = createDb(db.url);
    cleanup.push(() => db2.close());
    const r1 = createOutboxRelay({ db: db.db, broker: b1, log, batchSize: 10 });
    const r2 = createOutboxRelay({ db: db2.db, broker: b2, log, batchSize: 10 });
    const drain = async (r: typeof r1) => {
      let total = 0;
      for (let n = await r.runOnce(); n > 0; n = await r.runOnce()) total += n;
      return total;
    };
    const [c1, c2] = await Promise.all([drain(r1), drain(r2)]);
    log.info({ c1, c2 }, "relay split");

    expect(c1 + c2).toBe(N);
    await waitFor(() => received.length >= N);
    await new Promise((r) => setTimeout(r, 300)); // any double publish would arrive here
    expect(received).toHaveLength(N);
    expect(new Set(received).size).toBe(N);
    expect(await count(db, `SELECT count(*) n FROM outbox WHERE published_at IS NULL`)).toBe(0);
    expect(await count(db, `SELECT count(*) n FROM outbox`)).toBe(N);
    await expect(db.pool.query(`DELETE FROM outbox`)).rejects.toThrow(/append-only/);
  });

  it("(c) crash before commit: nothing applied, message redelivered and handled once", async () => {
    topology = testTopology();
    const crashing = await broker();
    let consumerA: Consumer | undefined;
    let crashed = false;

    // Consumer A dies mid-transaction: the side effect is written, then the
    // process "crashes" (connection gone, no commit, no ack).
    consumerA = startConsumer({
      db: db.db,
      broker: crashing,
      topology,
      log,
      handlers: {
        "certificate.issued": async (tx, event, ctx) => {
          await recordEffect(tx, event, ctx);
          await consumerA!.close();
          await crashing.close();
          crashed = true;
          throw new Error("simulated crash before commit");
        },
      },
    });
    await consumerA.channel.waitForConnect();

    const publisher = await broker();
    const event = sampleEvent();
    await publisher.publisher.sendToQueue(queues.main(topology.service), Buffer.from(JSON.stringify(event)), {
      messageId: event.eventId,
    });
    await waitFor(() => crashed);
    expect(await count(db, `SELECT count(*) n FROM test_effects WHERE event_id = '${event.eventId}'`)).toBe(0);
    expect(await count(db, `SELECT count(*) n FROM inbox WHERE event_id = '${event.eventId}'`)).toBe(0);

    // A replacement instance picks the unacked message up.
    const settled: Array<{ outcome: SettleOutcome; redelivered: boolean }> = [];
    const b = await broker();
    const consumerB = startConsumer({
      db: db.db,
      broker: b,
      topology,
      log,
      handlers: { "certificate.issued": recordEffect },
      onSettled: (s) => settled.push(s),
    });
    cleanup.push(() => consumerB.close());

    await waitFor(() => settled.length === 1);
    expect(settled[0]).toEqual({ eventId: event.eventId, outcome: "handled", redelivered: true });
    expect(await count(db, `SELECT count(*) n FROM test_effects WHERE event_id = '${event.eventId}'`)).toBe(1);
    expect(await count(db, `SELECT count(*) n FROM inbox WHERE event_id = '${event.eventId}'`)).toBe(1);
  });
});
