import type { ChannelWrapper } from "amqp-connection-manager";
import type { Channel, ConsumeMessage } from "amqplib";
import type { Logger } from "pino";
import { inbox } from "../db/outbox-schema.js";
import type { Db, Tx } from "../db/types.js";
import { EventSchemaError, parseEvent, type DomainEvent, type EventType } from "../events/catalogue.js";
import { ATTEMPT_HEADER, PARKED_REASON_HEADER, queues, RETRY_TIERS } from "../events/queues.js";
import { withCorrelation } from "../logger.js";
import type { Broker } from "./connection.js";
import { declareTopology, mainQueueOf, type TopologyOptions } from "./topology.js";

export interface HandlerContext {
  attempt: number;
  redelivered: boolean;
  log: Logger;
}

/**
 * Runs inside the inbox transaction. Write state changes and any resulting
 * outbox rows (via `enqueue(tx, ...)`) using `tx` only. Must be idempotent.
 */
export type EventHandler<K extends EventType = EventType> = (
  tx: Tx,
  event: DomainEvent<K>,
  ctx: HandlerContext,
) => Promise<void>;

export type HandlerMap = { [K in EventType]?: EventHandler<K> };

export type SettleOutcome = "handled" | "duplicate" | "retried" | "parked";

export interface ConsumerOptions {
  db: Db;
  broker: Pick<Broker, "connection" | "publisher">;
  topology: TopologyOptions;
  handlers: HandlerMap;
  log: Logger;
  prefetch?: number;
  /** Inbox consumer name. Defaults to topology.service. */
  consumerName?: string;
  /** Observability/test hook, called after the message is acked. */
  onSettled?: (info: { eventId: string | undefined; outcome: SettleOutcome; redelivered: boolean }) => void;
}

export interface Consumer {
  channel: ChannelWrapper;
  close(): Promise<void>;
}

/**
 * README 3.3 inbox consumer:
 *   BEGIN; INSERT inbox (dedupe) ; handler ; outbox rows ; COMMIT; then ACK.
 * Failures republish to `<svc>.retry.{5s,30s,5m}` with x-attempt, then ack the
 * original. After the last tier, or on a schema failure, the message is parked.
 */
export function startConsumer(opts: ConsumerOptions): Consumer {
  const { db, broker, topology, handlers, log } = opts;
  const svc = topology.service;
  const consumerName = opts.consumerName ?? svc;
  const mainQueue = mainQueueOf(topology);
  let closing = false;

  // A dead channel throws on ack/nack; the broker then redelivers, which is the safe outcome.
  const ack = (ch: Channel, msg: ConsumeMessage) => {
    try {
      ch.ack(msg);
    } catch (err) {
      log.warn({ err }, "ack failed; message will be redelivered");
    }
  };
  const requeue = (ch: Channel, msg: ConsumeMessage) => {
    if (closing) return;
    try {
      ch.nack(msg, false, true);
    } catch (err) {
      log.warn({ err }, "nack failed; message will be redelivered");
    }
  };

  async function forward(queue: string, msg: ConsumeMessage, headers: Record<string, unknown>) {
    await broker.publisher.sendToQueue(queue, msg.content, {
      persistent: true,
      contentType: msg.properties.contentType ?? "application/json",
      messageId: msg.properties.messageId,
      type: msg.properties.type,
      headers: { ...(msg.properties.headers ?? {}), ...headers },
    });
  }

  async function park(ch: Channel, msg: ConsumeMessage, reason: string, eventId?: string) {
    await forward(queues.parking(svc), msg, { [PARKED_REASON_HEADER]: reason });
    ack(ch, msg);
    log.error({ eventId, reason }, "message parked");
    opts.onSettled?.({ eventId, outcome: "parked", redelivered: msg.fields.redelivered });
  }

  async function onMessage(ch: Channel, msg: ConsumeMessage | null) {
    if (!msg) return; // consumer cancelled by broker
    const attempt = Number(msg.properties.headers?.[ATTEMPT_HEADER] ?? 0);
    const redelivered = msg.fields.redelivered;

    let event: DomainEvent;
    try {
      event = parseEvent(JSON.parse(msg.content.toString("utf8")));
    } catch (err) {
      const reason = err instanceof EventSchemaError ? err.message : `unparseable: ${String(err)}`;
      await park(ch, msg, reason, msg.properties.messageId).catch((e) => {
        log.error({ err: e }, "park failed; requeueing");
        requeue(ch, msg);
      });
      return;
    }

    const handler = handlers[event.type] as EventHandler | undefined;
    if (!handler) {
      await park(ch, msg, `no handler for ${event.type}`, event.eventId).catch(() => requeue(ch, msg));
      return;
    }

    await withCorrelation(
      { correlationId: event.correlationId, eventId: event.eventId, causationId: event.causationId },
      async () => {
        try {
          const outcome = await db.transaction(async (tx) => {
            const inserted = await tx
              .insert(inbox)
              .values({ consumer: consumerName, eventId: event.eventId, eventType: event.type })
              .onConflictDoNothing()
              .returning({ eventId: inbox.eventId });
            if (inserted.length === 0) return "duplicate" as const;
            await handler(tx, event, { attempt, redelivered, log });
            return "handled" as const;
          });
          // Ack only after commit.
          ack(ch, msg);
          if (outcome === "duplicate") log.info({ type: event.type }, "duplicate event skipped");
          opts.onSettled?.({ eventId: event.eventId, outcome, redelivered });
        } catch (err) {
          if (closing) return; // crashed/stopping: unacked => broker redelivers
          log.warn({ err, type: event.type, attempt }, "handler failed");
          const tier = RETRY_TIERS[attempt];
          try {
            if (tier) {
              await forward(queues.retry(svc, tier.name), msg, { [ATTEMPT_HEADER]: attempt + 1 });
              ack(ch, msg);
              opts.onSettled?.({ eventId: event.eventId, outcome: "retried", redelivered });
            } else {
              await park(ch, msg, `retries exhausted: ${err instanceof Error ? err.message : String(err)}`, event.eventId);
            }
          } catch (fwdErr) {
            log.error({ err: fwdErr }, "retry republish failed; requeueing");
            requeue(ch, msg);
          }
        }
      },
    );
  }

  const channel = broker.connection.createChannel({
    json: false,
    setup: async (ch: Channel) => {
      await declareTopology(ch, topology);
      await ch.prefetch(opts.prefetch ?? 10);
      await ch.consume(mainQueue, (m) => void onMessage(ch, m), { noAck: false });
    },
  });

  return {
    channel,
    async close() {
      closing = true;
      await channel.close().catch(() => undefined);
    },
  };
}
