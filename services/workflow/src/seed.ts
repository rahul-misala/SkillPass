import bcrypt from "bcryptjs";
import type { Logger } from "pino";
import type { Db, Role } from "@skillpass/shared";
import type { Env } from "./config.js";
import { centres, courses, districts, users } from "./db/schema.js";

const D1 = "00000000-0000-4000-8000-00000000d001";
const D2 = "00000000-0000-4000-8000-00000000d002";
const C1 = "00000000-0000-4000-8000-00000000c001";
const C2 = "00000000-0000-4000-8000-00000000c002";

/** Idempotent demo identity data. Re-running never duplicates or overwrites. */
export async function seed(db: Db, env: Env, log: Logger): Promise<void> {
  const hash = await bcrypt.hash(env.DEMO_USER_PASSWORD, 10);
  const u = (email: string, name: string, role: Role, scope: { districtId?: string; centreId?: string } = {}) => ({
    email,
    name,
    role,
    passwordHash: hash,
    districtId: scope.districtId ?? null,
    centreId: scope.centreId ?? null,
  });

  await db.transaction(async (tx) => {
    await tx
      .insert(districts)
      .values([
        { id: D1, code: "PUNE", name: "Pune" },
        { id: D2, code: "NASHIK", name: "Nashik" },
      ])
      .onConflictDoNothing();
    await tx
      .insert(centres)
      .values([
        { id: C1, code: "TC-PUNE-01", name: "Pune Skills Centre", districtId: D1 },
        { id: C2, code: "TC-NASHIK-01", name: "Nashik Training Institute", districtId: D2 },
      ])
      .onConflictDoNothing();
    await tx
      .insert(courses)
      .values([{ code: "ELEC-101", name: "Electrician (Level 3)" }])
      .onConflictDoNothing();
    const inserted = await tx
      .insert(users)
      .values([
        u("centre.pune@skillpass.demo", "Pune Centre Staff", "CENTRE", { centreId: C1 }),
        u("centre.nashik@skillpass.demo", "Nashik Centre Staff", "CENTRE", { centreId: C2 }),
        u("officer1.pune@skillpass.demo", "Pune Officer One", "DISTRICT_OFFICER", { districtId: D1 }),
        u("officer2.pune@skillpass.demo", "Pune Officer Two", "DISTRICT_OFFICER", { districtId: D1 }),
        u("officer1.nashik@skillpass.demo", "Nashik Officer One", "DISTRICT_OFFICER", { districtId: D2 }),
        u("quality@skillpass.demo", "Quality Reviewer", "QUALITY"),
        u("state@skillpass.demo", "State Office Admin", "STATE_OFFICE"),
      ])
      .onConflictDoNothing()
      .returning({ email: users.email });
    log.info({ newUsers: inserted.length }, "workflow demo data seeded");
  });
}
