import type { HandlerMap } from "@skillpass/shared";
import { onBatchApproved, type IssuanceDeps } from "./issuance/approved.js";

export type HandlerDeps = IssuanceDeps;

/** Handlers for certificate's domain-events queue (`certificate.events`). */
export function buildHandlers(deps: HandlerDeps): HandlerMap {
  return {
    "batch.approved": onBatchApproved(deps),
  };
}
