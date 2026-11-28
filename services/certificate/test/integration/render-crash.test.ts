import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  makeEnvelope,
  parseEvent,
  RETRY_TIERS,
  startConsumer,
  type Broker,
  type Consumer,
  type DomainEvent,
  type HandlerContext,
} from "@skillpass/shared";
import { onBatchApproved } from "../../src/issuance/approved.js";
import { buildRenderHandlers, type Renderer } from "../../src/render/worker.js";
import { fileStore } from "../../src/render/storage.js";
import { sweepStalePending } from "../../src/render/sweeper.js";
import { batchApproved, connect, count, deleteQueues, enabled, freshDb, log, rows, tempPdfDir, testTopologies, waitFor } from "./helpers.js";

const VERIFY = "http://verify.test";

/** Moment 5: the PDF worker dies halfway; every certificate is still issued exactly once. */
describe.skipIf(!enabled)("render worker crash and redelivery", () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let broker: Broker;
  let pdf: Awaited<ReturnType<typeof tempPdfDir>>;
  const { render } = testTopologies();
  const renderQueue = render.mainQueue!;
  const consumers: Consumer[] = [];
  const settled = new Map<string, string>();
  const ctx = (attempt = 0): HandlerContext => ({ attempt, redelivered: false, log });

  /** Stand-in for the outbox relay, limited to render jobs so no domain event leaves the test. */
  async function pumpRenderJobs(): Promise<number> {
    const jobs = await rows<{ seq: string; event_id: string; envelope: unknown }>(
      db,
      `SELECT seq, event_id, envelope FROM outbox WHERE event_type='certificate.render_requested' AND published_at IS NULL ORDER BY seq`,
    );
    for (const j of jobs) {
      await broker.publisher.sendToQueue(renderQueue, Buffer.from(JSON.stringify(j.envelope)), {
        persistent: true,
        contentType: "application/json",
        messageId: j.event_id,
      });
      await rows(db, `UPDATE outbox SET published_at=now() WHERE seq=$1`, [j.seq]);
    }
    return jobs.length;
  }

  function startRender(renderer?: Renderer) {
    const c = startConsumer({
      db: db.db,
      broker,
      topology: render,
      handlers: buildRenderHandlers({ store: fileStore(pdf.dir), verifyBaseUrl: VERIFY, ...(renderer ? { renderer } : {}) }),
      log,
      prefetch: 5,
      onSettled: ({ eventId, outcome }) => settled.set(eventId ?? "", outcome),
    });
    consumers.push(c);
    return c;
  }

  /** Each batch gets its own course so candidate IDs never clash under NN-02 across tests. */
  async function approve(n: number) {
    const ev = batchApproved(n, { courseId: `course-${randomUUID().slice(0, 8)}` });
    await db.db.transaction((tx) =>
      onBatchApproved({ renderQueue })(tx, ev as DomainEvent<"batch.approved">, ctx()),
    );
    return ev.payload.batchId;
  }

  beforeAll(async () => {
    db = await freshDb("render");
    pdf = await tempPdfDir();
    broker = await connect(render);
  });
  afterAll(async () => {
    for (const c of consumers) await c.close();
    await broker?.close();
    await deleteQueues(render);
    await db?.drop();
    await pdf?.cleanup();
  });

  it("crash after 30 of 75, then redelivery -> 75 VALID, no gaps, no duplicates, completion once", async () => {
    const batchId = await approve(75);
    const numbersBefore = await rows<{ id: string; certificate_number: string; pdf_key: string }>(
      db,
      `SELECT id, certificate_number, pdf_key FROM certificates WHERE batch_id=$1 ORDER BY id`,
      [batchId],
    );

    // Worker 1 renders 30 PDFs, then every further render hangs until the "process" dies.
    const { renderCertificatePdf } = await import("../../src/render/pdf.js");
    let calls = 0;
    const hung: Array<(e: Error) => void> = [];
    const crashing: Renderer = (cert, issuedAt, url) => {
      calls += 1;
      if (calls <= 30) return renderCertificatePdf(cert, issuedAt, url);
      return new Promise((_, reject) => hung.push(reject));
    };
    const worker1 = startRender(crashing);
    await worker1.channel.waitForConnect();
    expect(await pumpRenderJobs()).toBe(75);

    await waitFor(async () => (await count(db, `SELECT count(*) n FROM certificates WHERE batch_id=$1 AND status='VALID'`, [batchId])) === 30 && hung.length > 0);
    // Crash: channel goes away (unacked jobs return to the queue), in-flight transactions die.
    await worker1.close();
    for (const reject of hung) reject(new Error("process killed"));

    expect(await count(db, `SELECT count(*) n FROM certificates WHERE batch_id=$1 AND status='VALID'`, [batchId])).toBe(30);
    expect(await count(db, `SELECT count(*) n FROM outbox WHERE event_type='batch.issuance_completed'`)).toBe(0);

    // A PDF half-written by the dead worker for a still-PENDING certificate: the deterministic key is overwritten safely.
    const [stillPending] = await rows<{ pdf_key: string }>(
      db,
      `SELECT pdf_key FROM certificates WHERE batch_id=$1 AND status='PENDING' LIMIT 1`,
      [batchId],
    );
    const partialPath = join(pdf.dir, stillPending!.pdf_key);
    await mkdir(dirname(partialPath), { recursive: true });
    await writeFile(partialPath, "garbage from a dead worker");

    // Worker 2 picks up the redelivered jobs.
    startRender();
    await waitFor(async () => (await count(db, `SELECT count(*) n FROM certificates WHERE batch_id=$1 AND status='VALID'`, [batchId])) === 75);
    await waitFor(async () => (await count(db, `SELECT count(*) n FROM outbox WHERE event_type='batch.issuance_completed'`)) === 1);

    const after = await rows<{ id: string; certificate_number: string; status: string; aggregate_version: number }>(
      db,
      `SELECT id, certificate_number, status, aggregate_version FROM certificates WHERE batch_id=$1 ORDER BY id`,
      [batchId],
    );
    expect(after).toHaveLength(75);
    expect(after.map((c) => c.certificate_number)).toEqual(numbersBefore.map((c) => c.certificate_number)); // numbers fixed at PENDING
    expect(after.every((c) => c.status === "VALID" && c.aggregate_version === 1)).toBe(true);

    const issued = await rows<{ aggregate_id: string; aggregate_version: number; envelope: unknown }>(
      db,
      `SELECT aggregate_id, aggregate_version, envelope FROM outbox WHERE event_type='certificate.issued'`,
    );
    expect(issued).toHaveLength(75);
    expect(new Set(issued.map((e) => e.aggregate_id)).size).toBe(75);
    const sample = parseEvent(issued[0]!.envelope) as DomainEvent<"certificate.issued">;
    expect(sample.payload).toMatchObject({ status: "VALID", centreName: "Pune Skills Centre", contact: { phone: expect.any(String) } });
    expect(sample.aggregateVersion).toBe(1);

    const [done] = await rows<{ envelope: { payload: unknown } }>(db, `SELECT envelope FROM outbox WHERE event_type='batch.issuance_completed'`);
    expect(done!.envelope.payload).toEqual({ batchId, revision: 1, issuedCount: 75 });
    expect(await rows(db, `SELECT issued_count, completed_at IS NOT NULL AS done FROM issuance_batches WHERE batch_id=$1`, [batchId])).toEqual([
      { issued_count: 75, done: true },
    ]);
    expect(await count(db, `SELECT count(*) n FROM certificate_audit WHERE action='ISSUED'`)).toBe(75);

    for (const c of numbersBefore) {
      const bytes = await readFile(join(pdf.dir, c.pdf_key));
      expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("fresh render jobs for already-VALID certificates (sweeper/replay) change nothing", async () => {
    // Same certificates, new eventIds: the inbox cannot dedupe these, only the PENDING guard can.
    const certs = await rows<{ id: string; correlation_id: string }>(db, `SELECT id, correlation_id FROM certificates WHERE status='VALID'`);
    expect(certs).toHaveLength(75);
    const ids: string[] = [];
    for (const c of certs) {
      const job = makeEnvelope({
        type: "certificate.render_requested",
        aggregateType: "certificate",
        aggregateId: c.id,
        aggregateVersion: 0,
        correlationId: c.correlation_id,
        payload: { certificateId: c.id },
      });
      ids.push(job.eventId);
      await broker.publisher.sendToQueue(renderQueue, Buffer.from(JSON.stringify(job)), { persistent: true, messageId: job.eventId });
    }
    await waitFor(() => ids.every((id) => settled.has(id)));
    expect(ids.map((id) => settled.get(id))).toEqual(ids.map(() => "handled"));
    expect(await count(db, `SELECT count(*) n FROM outbox WHERE event_type='certificate.issued'`)).toBe(75);
    expect(await count(db, `SELECT count(*) n FROM outbox WHERE event_type='batch.issuance_completed'`)).toBe(1);
    expect(await count(db, `SELECT count(*) n FROM certificates WHERE aggregate_version <> 1 AND status='VALID'`)).toBe(0);
  });

  it("sweeper re-queues PENDING certificates whose render job was lost", async () => {
    const batchId = await approve(3);
    // The original jobs are "lost": marked published but never sent.
    await rows(db, `UPDATE outbox SET published_at=now() WHERE event_type='certificate.render_requested' AND published_at IS NULL`);
    expect(await sweepStalePending(db.db, { renderQueue }, { olderThanMs: 60_000 })).toBe(0); // not stale yet
    expect(await sweepStalePending(db.db, { renderQueue }, { olderThanMs: 0 })).toBe(3);
    expect(await pumpRenderJobs()).toBe(3);
    await waitFor(async () => (await count(db, `SELECT count(*) n FROM certificates WHERE batch_id=$1 AND status='VALID'`, [batchId])) === 3);
    await waitFor(async () => (await count(db, `SELECT count(*) n FROM outbox WHERE event_type='batch.issuance_completed' AND aggregate_id=$1`, [batchId])) === 1);
  });

  it("last attempt fails -> stays PENDING, certificate.issuance_failed + audit; earlier attempts rethrow", async () => {
    const batchId = await approve(1);
    const [c] = await rows<{ id: string }>(db, `SELECT id FROM certificates WHERE batch_id=$1`, [batchId]);
    const failing = buildRenderHandlers({
      store: fileStore(pdf.dir),
      verifyBaseUrl: VERIFY,
      renderer: async () => {
        throw new Error("font missing");
      },
    })["certificate.render_requested"]!;
    const job = { ...batchApproved(1), type: "certificate.render_requested", payload: { certificateId: c!.id } } as unknown as DomainEvent<"certificate.render_requested">;

    await expect(db.db.transaction((tx) => failing(tx, job, ctx(0)))).rejects.toThrow(/font missing/);
    await db.db.transaction((tx) => failing(tx, job, ctx(RETRY_TIERS.length)));

    const [row] = await rows(db, `SELECT status, render_attempts, last_error FROM certificates WHERE id=$1`, [c!.id]);
    expect(row).toMatchObject({ status: "PENDING", render_attempts: 1, last_error: "font missing" });
    const [failed] = await rows<{ envelope: { payload: unknown } }>(
      db,
      `SELECT envelope FROM outbox WHERE event_type='certificate.issuance_failed' AND aggregate_id=$1`,
      [c!.id],
    );
    expect(failed!.envelope.payload).toEqual({ certificateId: c!.id, batchId, candidateId: "C001", error: "font missing", attempts: 1 });
    expect(await count(db, `SELECT count(*) n FROM certificate_audit WHERE certificate_id=$1 AND action='ISSUANCE_FAILED'`, [c!.id])).toBe(1);
  });

  it("NN-02 at promotion (candidate already VALID for the course) fails at once instead of retrying", async () => {
    const courseId = `course-${randomUUID().slice(0, 8)}`;
    const first = batchApproved(1, { courseId });
    const second = batchApproved(1, { courseId }); // same candidate C001 and course, another batch
    for (const ev of [first, second]) {
      await db.db.transaction((tx) => onBatchApproved({ renderQueue })(tx, ev as DomainEvent<"batch.approved">, ctx()));
    }
    const handler = buildRenderHandlers({ store: fileStore(pdf.dir), verifyBaseUrl: VERIFY })["certificate.render_requested"]!;
    const idOf = async (b: string) => (await rows<{ id: string }>(db, `SELECT id FROM certificates WHERE batch_id=$1`, [b]))[0]!.id;
    const job = (id: string) =>
      ({ ...first, type: "certificate.render_requested", payload: { certificateId: id } }) as unknown as DomainEvent<"certificate.render_requested">;
    const a = await idOf(first.payload.batchId);
    const b = await idOf(second.payload.batchId);
    await db.db.transaction((tx) => handler(tx, job(a), ctx(0)));
    await db.db.transaction((tx) => handler(tx, job(b), ctx(0))); // first attempt, yet no rethrow: retrying cannot help

    expect(await rows(db, `SELECT status FROM certificates WHERE id=$1`, [a])).toEqual([{ status: "VALID" }]);
    expect(await rows(db, `SELECT status FROM certificates WHERE id=$1`, [b])).toEqual([{ status: "PENDING" }]);
    expect(await count(db, `SELECT count(*) n FROM outbox WHERE event_type='certificate.issuance_failed' AND aggregate_id=$1`, [b])).toBe(1);
  });
});
