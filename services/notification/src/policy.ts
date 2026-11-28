import type { Channel } from "./db/schema.js";

const MIN = 60_000;

export interface ChannelPolicy {
  maxAttempts: number;
  /** Delay before attempt n+1 after attempt n fails (length = maxAttempts - 1). */
  retryDelaysMs: readonly number[];
  /** Give up on the channel when no receipt arrives this long after acceptance. */
  receiptTimeoutMs: number;
}
export type DeliveryPolicy = Record<Channel, ChannelPolicy>;

/** A-13: WhatsApp 3 tries over ~10 min (or 15 min without receipt), then SMS 5 tries over ~1 h. */
export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = {
  WHATSAPP: { maxAttempts: 3, retryDelaysMs: [2 * MIN, 8 * MIN], receiptTimeoutMs: 15 * MIN },
  SMS: { maxAttempts: 5, retryDelaysMs: [2 * MIN, 8 * MIN, 20 * MIN, 30 * MIN], receiptTimeoutMs: 60 * MIN },
};

export interface WebhookPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  /** A-17: retry window from creation, then dead-letter. */
  windowMs: number;
}

export const DEFAULT_WEBHOOK_POLICY: WebhookPolicy = {
  baseDelayMs: 30_000,
  maxDelayMs: 60 * MIN,
  windowMs: 72 * 60 * MIN,
};

export interface WorkerPolicy {
  /** README 8.2: any 2xx within 10 s counts. Also the provider call timeout. */
  httpTimeoutMs: number;
  /** A claimed row whose lease expires is reclaimed (worker crashed mid-call). */
  leaseMs: number;
  batchSize: number;
}

export const DEFAULT_WORKER_POLICY: WorkerPolicy = { httpTimeoutMs: 10_000, leaseMs: 30_000, batchSize: 20 };
