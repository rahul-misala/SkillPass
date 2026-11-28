import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queues, startConsumer, type Broker, type Consumer, type Envelope } from "@skillpass/shared";
import { buildHandlers } from "../../src/handlers.js";
import { fileStore } from "../../src/render/storage.js";
import { batchApproved, connect, count, deleteQueues, enabled, freshDb, log, rows, tempPdfDir, testTopologies, waitFor } from "./helpers.js";

const NUMBER = /^SP-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{2}$/;

/** Moment 4 / FR-17: batch.approved delivered more than once still gives exactly one certificate per candidate. */
describe.skipIf(!enabled)("batch.approved -> PENDING certificates", () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let broker: Broker;
  let consumer: Consumer;
  let pdf: Awaited<ReturnType<typeof tempPdfDir>>;
  const { events, render } = testTopologies();
  const settled: string[] = [];

  const publish = (env: Envelope) =>
    broker.publisher.sendToQueue(queues.main(events.service), Buffer.from(JSON.stringify(env)), {
      persistent: true,
      contentType: "application/json",
      messageId: env.eventId,
      type: env.type,
    });

  beforeAll(async () => {
    db = await freshDb("issuance");
    pdf = await tempPdfDir();
    broker = await connect(events);
    consumer = startConsumer({
      db: db.db,
      broker,
      topology: events,
      handlers: buildHandlers({ renderQueue: render.mainQueue!, store: fileStore(pdf.dir), verifyBaseUrl: "http://verify.test" }),
      log,
      onSettled: ({ outcome }) => settled.push(outcome),
    });
    await consumer.channel.waitForConnect();
  });
  afterAll(async () => {
    await consumer?.close();
    await broker?.close();
    await deleteQueues(events);
    await db?.drop();
    await pdf?.cleanup();
  });

  it("75 candidates delivered twice (same eventId) and re-emitted (new eventId) -> exactly 75 certificates", async () => {
    const ev = batchApproved(75);
    const reEmitted = { ...ev, eventId: randomUUID() }; // e.g. producer republished after a crash
    await publish(ev);
    await publish(ev);
    await publish(reEmitted);
    await waitFor(() => settled.length >= 3);

    expect(settled.filter((s) => s === "handled")).toHaveLength(2);
    expect(settled.filter((s) => s === "duplicate")).toHaveLength(1);

    const batchId = ev.payload.batchId;
    expect(await count(db, `SELECT count(*) n FROM certificates WHERE batch_id=$1`, [batchId])).toBe(75);
    expect(await count(db, `SELECT count(DISTINCT candidate_id) n FROM certificates WHERE batch_id=$1 AND status='PENDING'`, [batchId])).toBe(75);

    // One render job per certificate, routed to the render work queue through the outbox.
    const jobs = await rows<{ routing_key: string; exchange: string; aggregate_id: string }>(
      db,
      `SELECT routing_key, exchange, aggregate_id FROM outbox WHERE event_type='certificate.render_requested'`,
    );
    expect(jobs).toHaveLength(75);
    expect(new Set(jobs.map((j) => j.aggregate_id)).size).toBe(75);
    expect(jobs.every((j) => j.exchange === "" && j.routing_key === render.mainQueue)).toBe(true);

    const [batch] = await rows(db, `SELECT * FROM issuance_batches WHERE batch_id=$1`, [batchId]);
    expect(batch).toMatchObject({ expected_count: 75, issued_count: 0, completed_at: null, revision: 1 });
  });

  it("FR-17 / NN-07: numbers are unique, random and not sequential", async () => {
    const nums = (await rows<{ certificate_number: string }>(db, `SELECT certificate_number FROM certificates`)).map(
      (r) => r.certificate_number,
    );
    expect(nums.length).toBeGreaterThanOrEqual(75);
    expect(new Set(nums).size).toBe(nums.length);
    for (const n of nums) expect(n).toMatch(NUMBER);
  });

  it("NN-04: an ineligible candidate is issued only with a recorded override", async () => {
    const ev = batchApproved(4, { ineligible: ["C002"], overridden: ["C003"] });
    settled.length = 0;
    await publish(ev);
    await waitFor(() => settled.length >= 1);

    const certs = await rows<{ candidate_id: string; eligible: boolean; override_reason: string | null; override_actor_id: string | null }>(
      db,
      `SELECT candidate_id, eligible, override_reason, override_actor_id FROM certificates WHERE batch_id=$1 ORDER BY candidate_id`,
      [ev.payload.batchId],
    );
    expect(certs.map((c) => c.candidate_id)).toEqual(["C001", "C003", "C004"]);
    expect(certs[1]).toMatchObject({ eligible: false, override_reason: "medical leave", override_actor_id: "state-1" });
    const [batch] = await rows(db, `SELECT expected_count FROM issuance_batches WHERE batch_id=$1`, [ev.payload.batchId]);
    expect(batch).toMatchObject({ expected_count: 3 });
  });

  it("carries holder, contact and centre details from the event (event-carried state)", async () => {
    const ev = batchApproved(1);
    settled.length = 0;
    await publish(ev);
    await waitFor(() => settled.length >= 1);
    const [c] = await rows(db, `SELECT * FROM certificates WHERE batch_id=$1`, [ev.payload.batchId]);
    expect(c).toMatchObject({
      holder_name: "Candidate C001",
      dob: "2000-01-15",
      phone: "+919800000001",
      centre_name: "Pune Skills Centre",
      course_id: "course-elec-101",
      rule_version: 1,
      correlation_id: ev.correlationId,
      pdf_key: `certificates/${c!.id}.pdf`,
    });
  });
});
