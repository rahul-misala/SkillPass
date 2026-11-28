import { randomInt } from "node:crypto";

/** Crockford base32: no I, L, O, U, so numbers read aloud or typed from paper are unambiguous. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * FR-17 / NN-07: `SP-XXXX-XXXX-XX`, 10 characters from a CSPRNG (50 bits).
 * Not derived from any sequence, batch or candidate, so numbers cannot be guessed or enumerated.
 * Uniqueness is the database's job (NN-03); a collision aborts the transaction and the message is retried.
 */
export function newCertificateNumber(): string {
  let s = "";
  for (let i = 0; i < 10; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `SP-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

export const pdfKeyFor = (certificateId: string) => `certificates/${certificateId}.pdf`;
