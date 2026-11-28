export const EVENTS_EXCHANGE = "skillpass.events";

export const RETRY_TIERS = [
  { name: "5s", ttlMs: 5_000 },
  { name: "30s", ttlMs: 30_000 },
  { name: "5m", ttlMs: 300_000 },
] as const;

export const queues = {
  main: (svc: string) => `${svc}.events`,
  retry: (svc: string, tier: string) => `${svc}.retry.${tier}`,
  parking: (svc: string) => `${svc}.parking`,
};

/** Internal work queues (README 3.4), fed by the owning service's outbox. */
export const WORK_QUEUES = {
  certificate: ["certificate.render"],
  notification: ["notification.send.whatsapp", "notification.send.sms", "notification.webhook"],
} as const;

export const ATTEMPT_HEADER = "x-attempt";
export const PARKED_REASON_HEADER = "x-parked-reason";
