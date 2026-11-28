import { loadConfig, ServiceEnvSchema } from "@skillpass/shared";
import { z } from "zod";

export const EnvSchema = ServiceEnvSchema.extend({
  DEMO_USER_PASSWORD: z.string().min(8),
});
export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (): Env => loadConfig(EnvSchema);
