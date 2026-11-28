import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, validate, type Db } from "@skillpass/shared";
import { certificates } from "../db/schema.js";
import { HttpError, notFound } from "../http/errors.js";
import type { PdfStore } from "../render/storage.js";
import { downloadUrl, LINK_TTL_MS, verifyDownloadLink } from "./link.js";

const Params = z.object({ certificateId: z.uuid() });
const Query = z.object({
  exp: z.coerce.number().int().positive(),
  sig: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
});

export interface DownloadDeps {
  db: Db;
  jwtSecret: string;
  linkSecret: string;
  store: PdfStore;
  /** Public base URL of this service, used to build links. */
  publicBaseUrl: string;
}

/**
 * FR-21 / NN-07: PDFs only through signed, expiring links. A bad, expired or foreign link gets the
 * same 403 so the response says nothing about which part was wrong. NN-05: only a VALID
 * certificate's PDF is served; a cancelled or replaced one is 410.
 */
export function downloadRouter({ db, jwtSecret, linkSecret, store, publicBaseUrl }: DownloadDeps): Router {
  const r = Router();

  r.get("/certificates/:certificateId/download", validate("params", Params), validate("query", Query), async (req, res) => {
    const { certificateId } = req.params as z.infer<typeof Params>;
    const { exp, sig } = req.query as unknown as z.infer<typeof Query>;
    if (!verifyDownloadLink(linkSecret, certificateId, exp, sig)) throw new HttpError(403, "invalid or expired link");

    const [c] = await db
      .select({ status: certificates.status, number: certificates.certificateNumber, pdfKey: certificates.pdfKey })
      .from(certificates)
      .where(eq(certificates.id, certificateId));
    if (!c) throw notFound("certificate not found");
    if (c.status === "PENDING") throw notFound("certificate not issued yet");
    if (c.status !== "VALID") throw new HttpError(410, `certificate is ${c.status}`);

    const stream = await store.open(c.pdfKey);
    if (!stream) throw notFound("certificate file not found");
    res.setHeader("content-type", "application/pdf");
    res.setHeader("content-disposition", `attachment; filename="${c.number}.pdf"`);
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("x-content-type-options", "nosniff");
    stream.on("error", (err) => res.destroy(err));
    stream.pipe(res);
  });

  r.post(
    "/certificates/:certificateId/download-link",
    requireAuth(jwtSecret),
    requireRole("STATE_OFFICE"),
    validate("params", Params),
    async (req, res) => {
      const { certificateId } = req.params as z.infer<typeof Params>;
      const [c] = await db.select({ id: certificates.id }).from(certificates).where(eq(certificates.id, certificateId));
      if (!c) throw notFound("certificate not found");
      const expiresAt = new Date(Date.now() + LINK_TTL_MS);
      res.status(201).json({ url: downloadUrl(publicBaseUrl, linkSecret, certificateId, expiresAt), expiresAt: expiresAt.toISOString() });
    },
  );
  return r;
}
