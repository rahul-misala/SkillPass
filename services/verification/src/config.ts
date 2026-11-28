import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  REDIS_URL: z.string().startsWith("redis"),
  DEMO_PARTNER_API_KEY: z.string().min(24),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
