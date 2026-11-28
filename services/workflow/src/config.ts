import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  DEMO_USER_PASSWORD: z.string().min(8),
  // A-20: short-lived staff tokens.
  JWT_TTL: z.string().regex(/^\d+[smh]$/).default("15m"),
  // A-05 SLAs in seconds (48h / 48h / 24h) and how often the SLA scheduler polls.
  SLA_DISTRICT_SECONDS: z.coerce.number().int().positive().default(48 * 3600),
  SLA_QUALITY_SECONDS: z.coerce.number().int().positive().default(48 * 3600),
  SLA_STATE_SECONDS: z.coerce.number().int().positive().default(24 * 3600),
  SLA_POLL_MS: z.coerce.number().int().min(100).default(30_000),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
