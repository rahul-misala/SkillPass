import type { Logger } from "pino";
import type { EventHandler, HandlerMap } from "@skillpass/shared";
import { safely, type StatusCache } from "./cache.js";
import { applyCertificateEvent, type CertificateEvent } from "./projection/apply.js";
import { toResult } from "./verify/result.js";

export interface HandlerDeps {
  cache?: StatusCache;
  log?: Logger;
}

/** Inbox handlers for verification's queue (certificate.#). Idempotent: version-gated upserts. */
export function buildHandlers(deps: HandlerDeps): HandlerMap {
  const onCertificate: EventHandler = async (tx, event, ctx) => {
    const row = await applyCertificateEvent(tx, event as CertificateEvent);
    if (!row) {
      ctx.log.info({ type: event.type, version: event.aggregateVersion }, "stale certificate event ignored");
      return;
    }
    // Write-through, not DEL: versioned CAS keeps a slow reader from restoring VALID (NN-05).
    // Written before commit: if the commit fails, the event is redelivered and re-applied.
    const { cache } = deps;
    if (cache) {
      await safely(deps.log ?? ctx.log, "write-through", () =>
        cache.put(row.number, { v: row.lastAggregateVersion, result: toResult(row.number, row) }),
      );
    }
  };
  return {
    "certificate.issued": onCertificate,
    "certificate.revoked": onCertificate,
    "certificate.replaced": onCertificate,
  };
}
