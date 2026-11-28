import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { Roles } from "@skillpass/shared";

export { inbox, outbox } from "@skillpass/shared";

// Identity tables only (scaffold). Rules, batches, approvals etc. come with features.

export const userRole = pgEnum("user_role", Roles);

export const districts = pgTable("districts", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
});

export const centres = pgTable("centres", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  districtId: uuid("district_id")
    .notNull()
    .references(() => districts.id),
});

export const courses = pgTable("courses", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull().unique(),
    name: text("name").notNull(),
    role: userRole("role").notNull(),
    passwordHash: text("password_hash").notNull(),
    districtId: uuid("district_id").references(() => districts.id),
    centreId: uuid("centre_id").references(() => centres.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("users_email_lowercase", sql`${t.email} = lower(${t.email})`),
    // README 1.1 scoping: centre staff -> one centre; district officer -> one district; others state-wide.
    check(
      "users_role_scope",
      sql`(${t.role} = 'CENTRE' AND ${t.centreId} IS NOT NULL AND ${t.districtId} IS NULL)
       OR (${t.role} = 'DISTRICT_OFFICER' AND ${t.districtId} IS NOT NULL AND ${t.centreId} IS NULL)
       OR (${t.role} IN ('QUALITY', 'STATE_OFFICE', 'SYSTEM') AND ${t.centreId} IS NULL AND ${t.districtId} IS NULL)`,
    ),
  ],
);
