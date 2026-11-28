import type { HandlerMap } from "@skillpass/shared";
import { onBatchApproved, type IssuanceDeps } from "./issuance/approved.js";
import { onCorrectionApproved } from "./lifecycle/correction.js";
import type { RenderDeps } from "./render/worker.js";

export type HandlerDeps = IssuanceDeps & RenderDeps;

/** Handlers for certificate's domain-events queue (`certificate.events`). */
export function buildHandlers(deps: HandlerDeps): HandlerMap {
  return {
    "batch.approved": onBatchApproved(deps),
    "correction.approved": onCorrectionApproved(deps),
  };
}
