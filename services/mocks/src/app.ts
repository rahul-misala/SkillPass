import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import type { Logger } from "pino";
import { correlationMiddleware, createApp, errorHandler, healthRouter, validate } from "@skillpass/shared";
import { z } from "zod";

/** Fault-injection config per provider (README 3.2). In memory by design. */
export const FaultSchema = z.object({
  offline: z.boolean().default(false),
  failureRate: z.number().min(0).max(1).default(0),
  latencyMs: z.number().int().min(0).max(60_000).default(0),
  /** Accept (and cache) the request, then hang past any sane client timeout. */
  timeout: z.boolean().default(false),
  /** Hold the delivery receipt this long. Flush early with POST /admin/receipts/flush. */
  lateReceiptMs: z.number().int().min(0).max(3_600_000).default(0),
});
export type Fault = z.infer<typeof FaultSchema>;
export const Providers = ["whatsapp", "sms", "partner"] as const;
type Provider = (typeof Providers)[number];
type Channel = "whatsapp" | "sms";
const ProviderParam = z.object({ provider: z.enum(Providers) });
const ChannelParam = z.object({ channel: z.enum(["whatsapp", "sms"]) });

const SendSchema = z.object({
  to: z.string().min(5).max(20),
  text: z.string().min(1).max(4096),
  callbackUrl: z.url(),
});
const KeyHeader = z.string().min(1).max(200);

const HANG_MS = 30_000;

export interface MockDeps {
  log: Logger;
  /** Sent as x-provider-token on receipt callbacks. */
  providerToken: string;
  /** Partner portal's webhook signing secret. */
  partnerSecret: string;
  random?: () => number;
  fetch?: typeof fetch;
}

interface SentMessage {
  messageId: string;
  idempotencyKey: string;
  to: string;
  text: string;
  acceptedAt: string;
}

interface HeldReceipt {
  callbackUrl: string;
  /** idempotencyKey is echoed as the client reference, like real providers do. */
  body: { channel: "WHATSAPP" | "SMS"; messageId: string; idempotencyKey: string; status: "DELIVERED"; deliveredAt?: string };
  timer: NodeJS.Timeout;
}

interface PartnerDelivery {
  eventId: string;
  timestamp: string;
  signature: string;
  signatureValid: boolean;
  body: string;
  receivedAt: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** README 8.2: header may hold several comma-separated `v1=` values during secret rotation. */
function verifySignature(secret: string, ts: string, body: string, header: string): boolean {
  const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest();
  return header.split(",").some((part) => {
    const [scheme, hex] = part.trim().split("=");
    if (scheme !== "v1" || !hex) return false;
    const got = Buffer.from(hex, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export function buildApp(deps: MockDeps): Express {
  const { log } = deps;
  const random = deps.random ?? Math.random;
  const doFetch = deps.fetch ?? fetch;

  const defaults = (): Record<Provider, Fault> => ({
    whatsapp: FaultSchema.parse({}),
    sms: FaultSchema.parse({}),
    partner: FaultSchema.parse({}),
  });
  let faults = defaults();
  const sent: Record<Channel, Map<string, SentMessage>> = { whatsapp: new Map(), sms: new Map() };
  const held = new Set<HeldReceipt>();
  const partnerAccepted = new Map<string, PartnerDelivery>();
  let partnerReceived = 0;
  const hanging = new Set<NodeJS.Timeout>();

  /** Shared fault gate. Returns true if the request was answered with a fault. */
  async function injectFault(provider: Provider, res: Response): Promise<boolean> {
    const f = faults[provider];
    if (f.latencyMs) await sleep(f.latencyMs);
    if (f.offline) {
      res.status(503).json({ error: `${provider} offline` });
      return true;
    }
    if (f.failureRate > 0 && random() < f.failureRate) {
      res.status(500).json({ error: `${provider} injected failure` });
      return true;
    }
    return false;
  }

  /** Accepted, but the response never comes in time (the client sees a timeout). */
  function hang(res: Response, body: unknown) {
    const t = setTimeout(() => {
      hanging.delete(t);
      if (!res.headersSent) res.status(202).json(body);
    }, HANG_MS);
    hanging.add(t);
    res.on("close", () => {
      clearTimeout(t);
      hanging.delete(t);
    });
  }

  function postReceipt(r: Omit<HeldReceipt, "timer">) {
    const body = { ...r.body, deliveredAt: new Date().toISOString() };
    doFetch(r.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-provider-token": deps.providerToken },
      body: JSON.stringify(body),
    }).catch((err: unknown) => log.warn({ err, messageId: r.body.messageId }, "receipt callback failed"));
  }

  function scheduleReceipt(channel: Channel, messageId: string, idempotencyKey: string, callbackUrl: string) {
    const entry = {
      callbackUrl,
      body: { channel: channel === "whatsapp" ? "WHATSAPP" : "SMS", messageId, idempotencyKey, status: "DELIVERED" },
    } as Omit<HeldReceipt, "timer">;
    const delay = faults[channel].lateReceiptMs;
    const h: HeldReceipt = {
      ...entry,
      timer: setTimeout(() => {
        held.delete(h);
        postReceipt(entry);
      }, delay),
    };
    held.add(h);
  }

  const inner = createApp(log);
  inner.use(healthRouter("mocks", {}));

  // ---- admin ----
  inner.get("/admin/faults", (_req, res) => {
    res.json(faults);
  });
  inner.put("/admin/faults/:provider", validate("params", ProviderParam), validate("body", FaultSchema), (req, res) => {
    const { provider } = req.params as z.infer<typeof ProviderParam>;
    faults[provider] = req.body as Fault;
    res.json(faults[provider]);
  });
  inner.get("/admin/messages", (_req, res) => {
    res.json({
      whatsapp: [...sent.whatsapp.values()],
      sms: [...sent.sms.values()],
      partner: { accepted: [...partnerAccepted.values()], received: partnerReceived },
    });
  });
  inner.post("/admin/receipts/flush", (_req, res) => {
    const all = [...held];
    for (const h of all) {
      clearTimeout(h.timer);
      held.delete(h);
      postReceipt(h);
    }
    res.json({ flushed: all.length });
  });
  inner.post("/admin/reset", (_req, res) => {
    for (const h of held) clearTimeout(h.timer);
    held.clear();
    for (const t of hanging) clearTimeout(t);
    hanging.clear();
    faults = defaults();
    sent.whatsapp.clear();
    sent.sms.clear();
    partnerAccepted.clear();
    partnerReceived = 0;
    res.sendStatus(204);
  });

  // ---- WhatsApp / SMS ----
  inner.post("/:channel/messages", validate("params", ChannelParam), validate("body", SendSchema), async (req, res) => {
    const { channel } = req.params as z.infer<typeof ChannelParam>;
    const key = KeyHeader.safeParse(req.header("idempotency-key"));
    if (!key.success) {
      res.status(400).json({ error: "Idempotency-Key header required" });
      return;
    }
    if (await injectFault(channel, res)) return;

    // Same key -> same result; only accepted sends are cached, so failed tries can be retried.
    const existing = sent[channel].get(key.data);
    if (existing) {
      res.status(202).json({ messageId: existing.messageId, replayed: true });
      return;
    }
    const body = req.body as z.infer<typeof SendSchema>;
    const msg: SentMessage = {
      messageId: `${channel}-${randomUUID()}`,
      idempotencyKey: key.data,
      to: body.to,
      text: body.text,
      acceptedAt: new Date().toISOString(),
    };
    sent[channel].set(key.data, msg);
    scheduleReceipt(channel, msg.messageId, key.data, body.callbackUrl);
    if (faults[channel].timeout) return hang(res, { messageId: msg.messageId });
    res.status(202).json({ messageId: msg.messageId });
  });

  inner.use(errorHandler(log));

  // ---- partner portal webhook receiver ----
  // Mounted before the shared app: HMAC must be checked over the raw bytes, and
  // the shared app's express.json() would consume them.
  const app = express();
  app.disable("x-powered-by");
  app.post(
    "/partner/webhook",
    correlationMiddleware(),
    express.raw({ type: () => true, limit: "1mb" }),
    async (req: Request, res: Response) => {
      partnerReceived++;
      if (await injectFault("partner", res)) return;
      const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
      const ts = req.header("x-skillpass-timestamp") ?? "";
      const eventId = req.header("x-skillpass-event-id") ?? "";
      const signature = req.header("x-skillpass-signature") ?? "";
      if (!ts || !eventId || !verifySignature(deps.partnerSecret, ts, raw, signature)) {
        res.status(401).json({ error: "invalid signature" });
        return;
      }
      // The partner dedupes by event id, as the README tells partners to.
      if (partnerAccepted.has(eventId)) {
        res.status(200).json({ ok: true, duplicate: true });
        return;
      }
      partnerAccepted.set(eventId, {
        eventId,
        timestamp: ts,
        signature,
        signatureValid: true,
        body: raw,
        receivedAt: new Date().toISOString(),
      });
      if (faults.partner.timeout) return hang(res, { ok: true });
      res.status(200).json({ ok: true });
    },
  );
  app.use(inner);
  return app;
}
