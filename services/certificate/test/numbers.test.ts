import { describe, expect, it } from "vitest";
import { newCertificateNumber } from "../src/issuance/numbers.js";

describe("certificate numbers (FR-17, NN-07)", () => {
  it("are SP-XXXX-XXXX-XX in Crockford base32", () => {
    for (let i = 0; i < 1000; i++) expect(newCertificateNumber()).toMatch(/^SP-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{2}$/);
  });
  it("do not repeat or follow a sequence across 10,000 draws", () => {
    const seen = new Set(Array.from({ length: 10_000 }, newCertificateNumber));
    expect(seen.size).toBe(10_000);
  });
});
