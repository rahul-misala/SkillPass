import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  PDF_DIR: z.string().default("/data/pdf"),
  /** Public verification page base; the QR code points at `<base>/verify/<number>`. */
  VERIFY_BASE_URL: z.url().default("http://localhost:4004"),
  /** This service's public base URL, used in signed download links. */
  PUBLIC_BASE_URL: z.url().default("http://localhost:4002"),
  DOWNLOAD_LINK_SECRET: z.string().min(32),
  RENDER_PREFETCH: z.coerce.number().int().positive().default(4),
  SWEEP_EVERY_MS: z.coerce.number().int().positive().default(60_000),
  /** PENDING rows untouched this long get a fresh render job (moment 5). */
  SWEEP_STALE_MS: z.coerce.number().int().positive().default(300_000),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
