import type { Channel } from "amqplib";
import { EVENTS_EXCHANGE, queues, RETRY_TIERS } from "../events/queues.js";

export interface TopologyOptions {
  /** Consumer service name, e.g. "certificate". Queue prefix. */
  service: string;
  /** Routing keys bound to `<service>.events`. */
  bindings: readonly string[];
  /** Extra durable work queues owned by this service. */
  workQueues?: readonly string[];
  /**
   * Queue to consume instead of `<service>.events`, e.g. a work queue such as
   * `certificate.render`. Retry tiers dead-letter back to it.
   */
  mainQueue?: string;
}

export const mainQueueOf = (opts: TopologyOptions): string => opts.mainQueue ?? queues.main(opts.service);

const quorum = { "x-queue-type": "quorum" } as const;

/**
 * README 3.3 topology: one topic exchange, one quorum queue per consumer,
 * TTL retry tiers that dead-letter back to the main queue, and a parking queue.
 * Idempotent; safe to run on every (re)connect.
 */
export async function declareTopology(ch: Channel, opts: TopologyOptions): Promise<void> {
  const main = mainQueueOf(opts);
  await ch.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
  await ch.assertQueue(main, { durable: true, arguments: { ...quorum } });
  for (const key of opts.bindings) await ch.bindQueue(main, EVENTS_EXCHANGE, key);

  for (const tier of RETRY_TIERS) {
    await ch.assertQueue(queues.retry(opts.service, tier.name), {
      durable: true,
      arguments: {
        ...quorum,
        "x-message-ttl": tier.ttlMs,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": main,
      },
    });
  }
  await ch.assertQueue(queues.parking(opts.service), { durable: true, arguments: { ...quorum } });

  for (const q of opts.workQueues ?? []) {
    await ch.assertQueue(q, { durable: true, arguments: { ...quorum } });
  }
}
