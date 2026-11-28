import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import type { Certificate } from "../db/schema.js";

export const verifyUrlFor = (base: string, number: string) =>
  `${base.replace(/\/+$/, "")}/verify/${encodeURIComponent(number)}`;

/**
 * FR-17: certificate PDF with a QR code linking to the public verification page.
 * NN-05: the PDF and QR carry no status; status is always read from verification.
 * CreationDate is pinned to issuedAt so re-rendering the same certificate is reproducible.
 */
export async function renderCertificatePdf(cert: Certificate, issuedAt: Date, verifyUrl: string): Promise<Buffer> {
  const qr = await QRCode.toBuffer(verifyUrl, { errorCorrectionLevel: "M", margin: 1, width: 220 });
  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 50,
    info: { Title: `SkillPass certificate ${cert.certificateNumber}`, Author: "SkillPass", CreationDate: issuedAt },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const w = doc.page.width;
  doc.rect(25, 25, w - 50, doc.page.height - 50).lineWidth(2).stroke("#1f3a5f");
  doc.fillColor("#1f3a5f").font("Helvetica-Bold").fontSize(30).text("Certificate of Skill", 50, 80, { align: "center" });
  doc.fillColor("#333333").font("Helvetica").fontSize(14).text("This certifies that", { align: "center" }).moveDown(0.6);
  doc.font("Helvetica-Bold").fontSize(26).fillColor("#000000").text(cert.holderName, { align: "center" }).moveDown(0.6);
  doc
    .font("Helvetica")
    .fontSize(14)
    .fillColor("#333333")
    .text(`has met the requirements of course ${cert.courseId}`, { align: "center" })
    .text(`at ${cert.centreName}`, { align: "center" });
  doc
    .fontSize(12)
    .text(`Certificate number: ${cert.certificateNumber}`, 60, 400)
    .text(`Issued: ${issuedAt.toISOString().slice(0, 10)}`)
    .text(`Candidate ID: ${cert.candidateId}`)
    .moveDown()
    .fillColor("#666666")
    .fontSize(10)
    .text("Scan the QR code or open the link to check this certificate is genuine and current.", { width: 420 })
    .text(verifyUrl, { width: 420, link: verifyUrl, underline: true });
  doc.image(qr, w - 60 - 160, 360, { width: 160 });
  doc.end();
  return done;
}
