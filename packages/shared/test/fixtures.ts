import type { EventType } from "../src/index.js";

const now = "2026-11-28T10:00:00.000Z";
const actor = { id: "u-state", role: "STATE_OFFICE" as const };
const decision = { officerId: "u-1", stage: "DISTRICT", decision: "APPROVE", decidedAt: now };
const cert = {
  certificateId: "cert-1",
  number: "SP-2026-000001",
  candidateId: "cand-1",
  courseId: "course-1",
  batchId: "batch-1",
  holderName: "Asha Patil",
  centreName: "Pune Skills Centre",
  issuedAt: now,
  status: "VALID",
  pdfKey: "pdf/cert-1.pdf",
  contact: { phone: "+919800000001" },
};

/** One valid payload per built-scope event. */
export const samplePayloads: Partial<Record<EventType, unknown>> = {
  "rule.version_published": { courseId: "c1", version: 2, definition: { passMark: 60 }, reason: "raised", actor },
  "batch.submitted": {
    batchId: "b1", revision: 1, centreId: "c1", districtId: "d1", courseId: "co1",
    ruleVersion: 1, candidateCount: 10, eligibleCount: 8,
  },
  "batch.stage_changed": { batchId: "b1", revision: 1, fromStage: "DISTRICT", toStage: "QUALITY", decisions: [decision] },
  "batch.returned": { batchId: "b1", revision: 1, stage: "QUALITY", reason: "fix row 3", actor },
  "batch.rejected": { batchId: "b1", revision: 1, stage: "STATE", reason: "fraud", actors: [actor] },
  "batch.approved": {
    batchId: "b1", revision: 1, courseId: "co1", ruleVersion: 1, centreId: "c1",
    candidates: [{ candidateId: "cand-1", name: "Asha", dob: "2001-04-05", phone: "+919800000001", result: { score: 72 } }],
    approvalChain: [decision],
  },
  "task.assigned": { taskId: "t1", batchId: "b1", stage: "DISTRICT", assigneeId: "u1", dueAt: now },
  "task.reassigned": { taskId: "t1", fromId: "u1", toId: "u2", cause: "SLA" },
  "task.escalated": { taskId: "t1", batchId: "b1", escalatedTo: "u-state", overdueBy: 3600 },
  "delegation.started": { delegationId: "dl1", fromOfficerId: "u1", toOfficerId: "u2", validFrom: now, validTo: now },
  "delegation.ended": { delegationId: "dl1", fromOfficerId: "u1", toOfficerId: "u2", validFrom: now, validTo: now },
  "correction.requested": { correctionId: "cr1", certificateId: "cert-1", fieldsChanged: { name: "Asha P." } },
  "correction.approved": { correctionId: "cr1", certificateId: "cert-1", newDetails: { name: "Asha P." }, actor, reason: "typo" },
  "correction.rejected": { correctionId: "cr1", certificateId: "cert-1", reason: "no proof", actor },
  "certificate.issued": cert,
  "certificate.revoked": { ...cert, status: "CANCELLED", reason: "fake", actor, revokedAt: now },
  "certificate.replaced": { ...cert, status: "REPLACED", replacedByNumber: "SP-2026-000002" },
  "certificate.issuance_failed": { certificateId: "cert-1", batchId: "b1", candidateId: "cand-1", error: "render", attempts: 3 },
  "certificate.render_requested": { certificateId: "cert-1" },
  "batch.issuance_completed": { batchId: "b1", revision: 1, issuedCount: 8 },
  "partner.webhook.requested": {
    partnerId: "p1", certificateNumber: "SP-2026-000001", newStatus: "CANCELLED",
    sourceEventId: "00000000-0000-4000-8000-000000000001",
  },
  "notification.delivered": { certificateId: "cert-1", channel: "WHATSAPP", providerMessageId: "wa-1", deliveredAt: now, attempts: 1 },
  "notification.channel_failed": { certificateId: "cert-1", channel: "WHATSAPP", lastError: "timeout", attempts: 3 },
  "notification.failed": { certificateId: "cert-1", attempts: [{ channel: "SMS", error: "down", at: now }] },
  "webhook.delivered": { partnerId: "p1", webhookId: "w1", attempts: 2 },
  "webhook.dead_lettered": { partnerId: "p1", webhookId: "w1", lastError: "503" },
};
