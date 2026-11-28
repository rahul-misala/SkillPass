import amqp, { type AmqpConnectionManager, type ChannelWrapper } from "amqp-connection-manager";
import type { ConfirmChannel } from "amqplib";
import type { Logger } from "pino";
import { declareTopology, type TopologyOptions } from "./topology.js";

export interface Broker {
  connection: AmqpConnectionManager;
  /** Confirm channel used for publishing (relay, retry republish). */
  publisher: ChannelWrapper;
  isConnected(): boolean;
  close(): Promise<void>;
}

export function connectBroker(url: string, topology: TopologyOptions, log: Logger): Broker {
  const connection = amqp.connect([url], { heartbeatIntervalInSeconds: 15, reconnectTimeInSeconds: 2 });
  connection.on("connect", () => log.info("amqp connected"));
  connection.on("disconnect", ({ err }) => log.warn({ err: err?.message }, "amqp disconnected"));

  const publisher = connection.createChannel({
    json: false,
    confirm: true,
    setup: (ch: ConfirmChannel) => declareTopology(ch, topology),
  });

  return {
    connection,
    publisher,
    isConnected: () => connection.isConnected(),
    async close() {
      await publisher.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
}
