import { timingSafeEqual } from "node:crypto";
import { Router, type Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, validate, type HealthCheck } from "@skillpass/shared";
import { z } from "zod";
import type { Receipt, ReceiptResult } from "./delivery/worker.js";

export interface AppDeps {
  log: Logger;
  checks: Record<string, HealthCheck>;
  receipts?: { token: string; apply: (r: Receipt) => Promise<ReceiptResult> };
}

const ReceiptSchema = z.object({
  channel: z.enum(["WHATSAPP", "SMS"]),
  messageId: z.string().min(1).max(200),
  idempotencyKey: z.string().min(1).max(200),
  status: z.literal("DELIVERED"),
  deliveredAt: z.iso.datetime().optional(),
});

function sameToken(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Provider -> us delivery receipts. Authenticated by the provider callback token, not a JWT. */
function receiptsRouter(token: string, apply: (r: Receipt) => Promise<ReceiptResult>): Router {
  const r = Router();
  r.post(
    "/providers/receipts",
    (req, res, next) => {
      if (!sameToken(req.header("x-provider-token"), token)) {
        res.status(401).type("application/problem+json").json({ status: 401, title: "invalid provider token" });
        return;
      }
      next();
    },
    validate("body", ReceiptSchema),
    async (req, res, next) => {
      try {
        const { channel, messageId, idempotencyKey, status } = req.body as z.infer<typeof ReceiptSchema>;
        const result = await apply({ channel, messageId, idempotencyKey, status });
        res.status(200).json({ result });
      } catch (err) {
        next(err);
      }
    },
  );
  return r;
}

export function buildApp({ log, checks, receipts }: AppDeps): Express {
  const app = createApp(log);
  app.use(healthRouter("notification", checks));
  if (receipts) app.use(receiptsRouter(receipts.token, receipts.apply));
  app.use(errorHandler(log));
  return app;
}
