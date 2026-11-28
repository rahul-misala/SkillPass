import type { NextFunction, Request, RequestHandler, Response } from "express";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { RoleSchema, type Role } from "./roles.js";

const ALG = "HS256";
const ISSUER = "skillpass";

export const ClaimsSchema = z.object({
  sub: z.string().min(1),
  role: RoleSchema,
  centreId: z.string().optional(),
  districtId: z.string().optional(),
});
export type Claims = z.infer<typeof ClaimsSchema>;

/** The authenticated actor. Handlers read identity from here, never from the body. */
export interface AuthedRequest extends Request {
  auth: Claims;
}

function key(secret: string): Uint8Array {
  if (secret.length < 32) throw new Error("JWT secret must be at least 32 characters");
  return new TextEncoder().encode(secret);
}

export async function signToken(claims: Claims, secret: string, expiresIn = "8h"): Promise<string> {
  const { sub, ...rest } = ClaimsSchema.parse(claims);
  return new SignJWT(rest)
    .setProtectedHeader({ alg: ALG, typ: "JWT" })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key(secret));
}

export async function verifyToken(token: string, secret: string): Promise<Claims> {
  // algorithms pinned: rejects "none" and any non-HS256 header.
  const { payload } = await jwtVerify(token, key(secret), { algorithms: [ALG], issuer: ISSUER });
  return ClaimsSchema.parse(payload);
}

function problem(res: Response, status: number, title: string) {
  res.status(status).type("application/problem+json").json({ status, title });
}

export function requireAuth(secret: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return problem(res, 401, "missing bearer token");
    verifyToken(header.slice(7), secret)
      .then((claims) => {
        (req as AuthedRequest).auth = claims;
        next();
      })
      .catch(() => problem(res, 401, "invalid token"));
  };
}

/** Use after requireAuth. 403 unless the token's role is one of `roles`. */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const auth = (req as Partial<AuthedRequest>).auth;
    if (!auth) return problem(res, 401, "unauthenticated");
    if (!roles.includes(auth.role)) return problem(res, 403, "forbidden for role");
    next();
  };
}
