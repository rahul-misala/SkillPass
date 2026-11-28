import { sql } from "drizzle-orm";
import { check, integer, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@skillpass/shared";

// Partner identity only (scaffold). Projection, lookup log etc. come with features.

export const partnerStatus = pgEnum("partner_status", ["ACTIVE", "SUSPENDED"]);

export const partners = pgTable(
  "partners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    status: partnerStatus("status").notNull().default("ACTIVE"),
    dailyQuota: integer("daily_quota").notNull().default(100_000),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("partners_quota_positive", sql`${t.dailyQuota} > 0`)],
);

/** API keys are stored only as SHA-256 hashes; the prefix identifies the key in logs. */
export const partnerApiKeys = pgTable(
  "partner_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partners.id),
    keyPrefix: text("key_prefix").notNull().unique(),
    keyHash: text("key_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [check("partner_api_keys_hash_len", sql`length(${t.keyHash}) = 64`)],
);
