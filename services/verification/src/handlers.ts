import type { EventHandler, HandlerMap } from "@skillpass/shared";
import { applyCertificateEvent, type CertificateEvent } from "./projection/apply.js";

export interface HandlerDeps {}

/** Inbox handlers for verification's queue (certificate.#). Idempotent: version-gated upserts. */
export function buildHandlers(_deps: HandlerDeps): HandlerMap {
  const onCertificate: EventHandler = async (tx, event) => {
    await applyCertificateEvent(tx, event as CertificateEvent);
  };
  return {
    "certificate.issued": onCertificate,
    "certificate.revoked": onCertificate,
    "certificate.replaced": onCertificate,
  };
}
