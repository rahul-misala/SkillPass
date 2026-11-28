import type { Logger } from "pino";
import { DEMO_PARTNER_ID, type Db } from "@skillpass/shared";
import type { Env } from "./config.js";
import { partnerEndpoints } from "./db/schema.js";

/** Idempotent demo webhook endpoint pointing at the partner mock. */
export async function seed(db: Db, env: Env, log: Logger): Promise<void> {
  await db
    .insert(partnerEndpoints)
    .values({
      partnerId: DEMO_PARTNER_ID,
      url: env.DEMO_PARTNER_WEBHOOK_URL,
      signingSecret: env.DEMO_PARTNER_WEBHOOK_SECRET,
    })
    .onConflictDoNothing();
  log.info("notification demo data seeded");
}
