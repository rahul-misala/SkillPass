import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@skillpass/shared";

// Partner webhook endpoints only (scaffold). Delivery attempts etc. come with features.

/** partner_id is verification's partner id: same value, no cross-DB foreign key. */
export const partnerEndpoints = pgTable(
  "partner_endpoints",
  {
    partnerId: uuid("partner_id").primaryKey(),
    url: text("url").notNull(),
    signingSecret: text("signing_secret").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("partner_endpoints_url_http", sql`${t.url} ~ '^https?://'`),
    check("partner_endpoints_secret_len", sql`length(${t.signingSecret}) >= 16`),
  ],
);
