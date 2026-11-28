import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  DEMO_PARTNER_WEBHOOK_SECRET: z.string().min(16),
  DEMO_PARTNER_WEBHOOK_URL: z.url(),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
