import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  REDIS_URL: z.string().startsWith("redis"),
  DEMO_PARTNER_API_KEY: z.string().min(24),
  /** Rebuild only (admin operation). Never called on a request path (NN-10). */
  CERTIFICATE_FEED_URL: z.url().default("http://certificate:4002"),
  PUBLIC_IP_PER_MIN: z.coerce.number().int().positive().default(120),
  /** Separate pool for partner bulk traffic (moment 10). */
  PARTNER_DB_POOL: z.coerce.number().int().positive().default(10),
  /** Express "trust proxy" value; unset means X-Forwarded-For is ignored. */
  TRUST_PROXY: z.string().optional(),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
