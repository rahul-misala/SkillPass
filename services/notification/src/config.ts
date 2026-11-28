import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  DEMO_PARTNER_WEBHOOK_SECRET: z.string().min(16),
  DEMO_PARTNER_WEBHOOK_URL: z.url(),
  WHATSAPP_URL: z.url(),
  SMS_URL: z.url(),
  /** Shared with the providers; required on receipt callbacks. */
  PROVIDER_CALLBACK_TOKEN: z.string().min(16),
  /** Where providers post delivery receipts (this service, as the providers see it). */
  RECEIPT_CALLBACK_URL: z.url(),
  /** Public verification base URL put in candidate messages. */
  VERIFY_BASE_URL: z.url(),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(1_000),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
