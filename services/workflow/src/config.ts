import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  DEMO_USER_PASSWORD: z.string().min(8),
  // A-20: short-lived staff tokens.
  JWT_TTL: z.string().regex(/^\d+[smh]$/).default("15m"),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
