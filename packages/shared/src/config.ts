import { z } from "zod";

export const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive(),
  LOG_LEVEL: z.string().default("info"),
});

export const ServiceEnvSchema = BaseEnvSchema.extend({
  DATABASE_URL: z.string().startsWith("postgres"),
  RABBITMQ_URL: z.string().startsWith("amqp"),
  JWT_SECRET: z.string().min(32),
});

/** Parse env with a Zod schema; exits with readable errors on failure. */
export function loadConfig<S extends z.ZodType>(schema: S, env: NodeJS.ProcessEnv = process.env): z.infer<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    console.error("invalid configuration:\n" + z.prettifyError(parsed.error));
    process.exit(1);
  }
  return parsed.data;
}
