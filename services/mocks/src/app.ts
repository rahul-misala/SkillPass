import type { Express } from "express";
import type { Logger } from "pino";
import { createApp, errorHandler, healthRouter, validate } from "@skillpass/shared";
import { z } from "zod";

/** Fault-injection config per provider (README 3.2). In memory by design. */
export const FaultSchema = z.object({
  offline: z.boolean().default(false),
  failureRate: z.number().min(0).max(1).default(0),
  latencyMs: z.number().int().min(0).max(60_000).default(0),
  timeout: z.boolean().default(false),
  lateReceiptMs: z.number().int().min(0).max(3_600_000).default(0),
});
export type Fault = z.infer<typeof FaultSchema>;
export const Providers = ["whatsapp", "sms", "partner"] as const;
const ProviderParam = z.object({ provider: z.enum(Providers) });

export function buildApp({ log }: { log: Logger }): Express {
  const faults: Record<(typeof Providers)[number], Fault> = {
    whatsapp: FaultSchema.parse({}),
    sms: FaultSchema.parse({}),
    partner: FaultSchema.parse({}),
  };
  const app = createApp(log);
  app.use(healthRouter("mocks", {}));
  app.get("/admin/faults", (_req, res) => {
    res.json(faults);
  });
  app.put("/admin/faults/:provider", validate("params", ProviderParam), validate("body", FaultSchema), (req, res) => {
    const { provider } = req.params as z.infer<typeof ProviderParam>;
    faults[provider] = req.body as Fault;
    res.json(faults[provider]);
  });
  // Provider stand-ins (WhatsApp, SMS, partner webhook receiver) mount here.
  app.use(errorHandler(log));
  return app;
}
