import type { EventHandler, HandlerMap } from "@skillpass/shared";

/**
 * workflow's queue is bound to these events (README 3.4) so it can later show issuance and delivery
 * progress per batch. Until that is built they are acked explicitly, inside the inbox transaction,
 * so `workflow.parking` only holds real failures. An event type with no entry here still parks.
 */
const notUsedYet: EventHandler = async (_tx, event, ctx) => {
  ctx.log.info({ type: event.type, aggregateId: event.aggregateId }, "not used by workflow yet; acked");
};

export function buildHandlers(): HandlerMap {
  return {
    "certificate.issued": notUsedYet,
    "certificate.issuance_failed": notUsedYet,
    "batch.issuance_completed": notUsedYet,
    "notification.delivered": notUsedYet,
    "notification.failed": notUsedYet,
  };
}
