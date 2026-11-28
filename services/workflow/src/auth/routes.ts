import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { signToken, validate } from "@skillpass/shared";
import type { FeatureDeps } from "../app.js";
import { users } from "../db/schema.js";
import { HttpError } from "../http/errors.js";

const LoginSchema = z.object({
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(1).max(200),
});

// Compared against when the email is unknown, so both failures take the same time.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

export function ttlSeconds(ttl: string): number {
  const m = /^(\d+)([smh])$/.exec(ttl);
  if (!m) throw new Error(`unsupported JWT_TTL ${ttl}`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"];
}

export function authRouter({ db, jwtSecret, jwtTtl }: FeatureDeps): Router {
  const r = Router();
  const expiresIn = ttlSeconds(jwtTtl);

  r.post("/auth/login", validate("body", LoginSchema), async (req, res) => {
    const { email, password } = req.body as z.infer<typeof LoginSchema>;
    const [user] = await db.select().from(users).where(eq(users.email, email));
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, "invalid email or password");
    const token = await signToken(
      {
        sub: user.id,
        role: user.role,
        ...(user.centreId ? { centreId: user.centreId } : {}),
        ...(user.districtId ? { districtId: user.districtId } : {}),
      },
      jwtSecret,
      jwtTtl,
    );
    res.json({ token, expiresIn, role: user.role, name: user.name });
  });
  return r;
}
