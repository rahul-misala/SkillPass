import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { DEMO_PARTNER_ID, type Db } from "@skillpass/shared";
import type { Env } from "./config.js";
import { partnerApiKeys, partners } from "./db/schema.js";

export const hashApiKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** Idempotent demo partner + API key. */
export async function seed(db: Db, env: Env, log: Logger): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(partners)
      .values({ id: DEMO_PARTNER_ID, name: "Demo Job Portal" })
      .onConflictDoNothing();
    await tx
      .insert(partnerApiKeys)
      .values({
        partnerId: DEMO_PARTNER_ID,
        keyPrefix: env.DEMO_PARTNER_API_KEY.slice(0, 12),
        keyHash: hashApiKey(env.DEMO_PARTNER_API_KEY),
      })
      .onConflictDoNothing();
  });
  log.info("verification demo data seeded");
}
