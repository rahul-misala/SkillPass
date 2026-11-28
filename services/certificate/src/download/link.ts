import { createHmac, timingSafeEqual } from "node:crypto";

/** A-09: candidate links are valid for 30 days and scoped to one certificate. */
export const LINK_TTL_MS = 30 * 24 * 3600 * 1000;

const mac = (secret: string, certificateId: string, exp: number) =>
  createHmac("sha256", secret).update(`download.v1.${certificateId}.${exp}`).digest();

/** HMAC-SHA256 over (certificateId, exp). `exp` is unix seconds. */
export function signDownloadLink(secret: string, certificateId: string, expiresAt: Date): { exp: number; sig: string } {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  return { exp, sig: mac(secret, certificateId, exp).toString("base64url") };
}

export function downloadUrl(baseUrl: string, secret: string, certificateId: string, expiresAt: Date): string {
  const { exp, sig } = signDownloadLink(secret, certificateId, expiresAt);
  return `${baseUrl.replace(/\/+$/, "")}/certificates/${certificateId}/download?exp=${exp}&sig=${sig}`;
}

/** Constant-time check; expiry is checked against the server clock, never trusted from the client. */
export function verifyDownloadLink(secret: string, certificateId: string, exp: number, sig: string, now = new Date()): boolean {
  if (exp * 1000 <= now.getTime()) return false;
  const given = Buffer.from(sig, "base64url");
  const expected = mac(secret, certificateId, exp);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
