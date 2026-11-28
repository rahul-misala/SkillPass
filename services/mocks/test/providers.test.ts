import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@skillpass/shared";
import { buildApp } from "../src/app.js";

const log = createLogger("mocks-test", "silent");
const TOKEN = "provider-token-0123456789";
const SECRET = "whsec_test_0123456789abcdef";

/** Receives provider delivery receipts so tests can see them. */
async function receiptSink() {
  const got: unknown[] = [];
  const app = express().use(express.json());
  app.post("/receipts", (req, res) => {
    got.push({ token: req.header("x-provider-token"), body: req.body });
    res.sendStatus(204);
  });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/receipts`;
  return { got, url, close: () => new Promise((r) => server.close(r)) };
}

const wait = (pred: () => boolean, ms = 2_000) =>
  new Promise<void>((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      if (pred()) return clearInterval(t), resolve();
      if (Date.now() - start > ms) return clearInterval(t), reject(new Error("timed out"));
    }, 10);
  });

function sign(ts: string, body: string) {
  return "v1=" + createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
}

describe("mocks: WhatsApp / SMS providers", () => {
  let sink: Awaited<ReturnType<typeof receiptSink>>;
  let app: ReturnType<typeof buildApp>;
  beforeEach(async () => {
    sink = await receiptSink();
    app = buildApp({ log, providerToken: TOKEN, partnerSecret: SECRET, random: () => 0.5 });
  });
  afterEach(() => sink.close());

  const send = (provider: "whatsapp" | "sms", key: string | undefined) => {
    const r = request(app).post(`/${provider}/messages`);
    if (key) r.set("Idempotency-Key", key);
    return r.send({ to: "+919800000001", text: "hello", callbackUrl: sink.url });
  };

  it("accepts a message and posts a delivery receipt to callbackUrl", async () => {
    const res = await send("whatsapp", "k-1");
    expect(res.status).toBe(202);
    expect(res.body.messageId).toBeTruthy();
    await wait(() => sink.got.length === 1);
    expect(sink.got[0]).toMatchObject({
      token: TOKEN,
      body: { channel: "WHATSAPP", messageId: res.body.messageId, idempotencyKey: "k-1", status: "DELIVERED" },
    });
  });

  it("requires an Idempotency-Key and validates the body", async () => {
    expect((await send("sms", undefined)).status).toBe(400);
    const bad = await request(app).post("/sms/messages").set("Idempotency-Key", "k").send({ to: "" });
    expect(bad.status).toBe(400);
  });

  it("same idempotency key -> same result, sent once", async () => {
    const a = await send("sms", "k-same");
    const b = await send("sms", "k-same");
    expect(b.status).toBe(202);
    expect(b.body.messageId).toBe(a.body.messageId);
    const msgs = await request(app).get("/admin/messages");
    expect(msgs.body.sms).toHaveLength(1);
    await wait(() => sink.got.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(sink.got).toHaveLength(1);
  });

  it("offline -> 503; failureRate -> 500; neither is cached, so a retry can succeed", async () => {
    await request(app).put("/admin/faults/whatsapp").send({ offline: true });
    expect((await send("whatsapp", "k-2")).status).toBe(503);
    await request(app).put("/admin/faults/whatsapp").send({ failureRate: 1 });
    expect((await send("whatsapp", "k-2")).status).toBe(500);
    await request(app).put("/admin/faults/whatsapp").send({});
    expect((await send("whatsapp", "k-2")).status).toBe(202);
    expect((await request(app).get("/admin/messages")).body.whatsapp).toHaveLength(1);
  });

  it("timeout: the message IS accepted but the response hangs; a retry returns the same id", async () => {
    await request(app).put("/admin/faults/sms").send({ timeout: true });
    await expect(send("sms", "k-t").timeout(150)).rejects.toThrow(/timeout/i);
    await request(app).put("/admin/faults/sms").send({});
    const retry = await send("sms", "k-t");
    expect(retry.status).toBe(202);
    const msgs = (await request(app).get("/admin/messages")).body.sms;
    expect(msgs).toHaveLength(1);
    expect(retry.body.messageId).toBe(msgs[0].messageId);
  });

  it("lateReceiptMs holds the receipt until it elapses or /admin/receipts/flush", async () => {
    await request(app).put("/admin/faults/whatsapp").send({ lateReceiptMs: 3_600_000 });
    await send("whatsapp", "k-late");
    await new Promise((r) => setTimeout(r, 50));
    expect(sink.got).toHaveLength(0);
    const flushed = await request(app).post("/admin/receipts/flush");
    expect(flushed.body.flushed).toBe(1);
    await wait(() => sink.got.length === 1);
  });

  it("latencyMs delays the response", async () => {
    await request(app).put("/admin/faults/sms").send({ latencyMs: 120 });
    const start = Date.now();
    await send("sms", "k-lat");
    expect(Date.now() - start).toBeGreaterThanOrEqual(110);
  });

  it("POST /admin/reset clears messages and faults", async () => {
    await request(app).put("/admin/faults/sms").send({ offline: true });
    await request(app).post("/admin/reset");
    expect((await send("sms", "k-r")).status).toBe(202);
    await request(app).post("/admin/reset");
    expect((await request(app).get("/admin/messages")).body.sms).toHaveLength(0);
  });
});

describe("mocks: partner webhook receiver", () => {
  const app = buildApp({ log, providerToken: TOKEN, partnerSecret: SECRET, random: () => 0.5 });
  beforeEach(async () => {
    await request(app).post("/admin/reset");
  });

  const post = (eventId: string, body: string, sig?: string, ts = "1700000000") =>
    request(app)
      .post("/partner/webhook")
      .set("Content-Type", "application/json")
      .set("X-SkillPass-Timestamp", ts)
      .set("X-SkillPass-Event-Id", eventId)
      .set("X-SkillPass-Signature", sig ?? sign(ts, body))
      .send(body);

  it("verifies HMAC over raw timestamp.body and records the delivery once per event id", async () => {
    const body = JSON.stringify({ certificateNumber: "SP-1", newStatus: "CANCELLED" });
    expect((await post("e-1", body)).status).toBe(200);
    const dup = await post("e-1", body);
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
    const msgs = (await request(app).get("/admin/messages")).body.partner;
    expect(msgs.accepted).toHaveLength(1);
    expect(msgs.accepted[0]).toMatchObject({ eventId: "e-1", signatureValid: true, body });
  });

  it("accepts a rotation header with several v1 values if any matches", async () => {
    const body = "{}";
    const res = await post("e-rot", body, `v1=${"0".repeat(64)},${sign("1700000000", body)}`);
    expect(res.status).toBe(200);
  });

  it("rejects a bad signature with 401 and does not accept it", async () => {
    const res = await post("e-2", "{}", "v1=" + "0".repeat(64));
    expect(res.status).toBe(401);
    expect((await request(app).get("/admin/messages")).body.partner.accepted).toHaveLength(0);
  });

  it("offline -> 503, nothing accepted", async () => {
    await request(app).put("/admin/faults/partner").send({ offline: true });
    expect((await post("e-3", "{}")).status).toBe(503);
    expect((await request(app).get("/admin/messages")).body.partner.accepted).toHaveLength(0);
  });
});
