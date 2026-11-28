import type { Redis } from "ioredis";
import type { Logger } from "pino";

/** A token bucket of `capacity` tokens that refills fully every `windowMs`. */
export interface Bucket {
  key: string;
  capacity: number;
  windowMs: number;
  cost: number;
}

export type TakeResult = { ok: true } | { ok: false; retryAfterS: number };

export interface Limiter {
  /** Takes `cost` from every bucket atomically, or from none. */
  take(buckets: Bucket[]): Promise<TakeResult>;
  /** Concurrency slot (A-15: at most N in flight per key). */
  acquire(key: string, max: number): Promise<boolean>;
  release(key: string): Promise<void>;
}

/**
 * All buckets are checked before any is charged, so a refused request costs nothing.
 * Time comes from Redis (TIME), so every instance shares one clock.
 * Returns {1, 0} on success or {0, waitMs}.
 */
const TAKE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local n = #KEYS
local tokens = {}
local wait = 0
for i = 1, n do
  local cap = tonumber(ARGV[(i - 1) * 3 + 1])
  local win = tonumber(ARGV[(i - 1) * 3 + 2])
  local cost = tonumber(ARGV[(i - 1) * 3 + 3])
  local rate = cap / win
  local s = redis.call('HMGET', KEYS[i], 't', 'ts')
  local tok = tonumber(s[1]) or cap
  local ts = tonumber(s[2]) or now
  tok = math.min(cap, tok + (now - ts) * rate)
  tokens[i] = tok
  if tok < cost then
    local w = math.ceil((math.min(cost, cap) - tok) / rate)
    if cost > cap then w = win end
    if w > wait then wait = w end
  end
end
if wait > 0 then return {0, wait} end
for i = 1, n do
  local cap = tonumber(ARGV[(i - 1) * 3 + 1])
  local win = tonumber(ARGV[(i - 1) * 3 + 2])
  local cost = tonumber(ARGV[(i - 1) * 3 + 3])
  redis.call('HSET', KEYS[i], 't', tostring(tokens[i] - cost), 'ts', tostring(now))
  redis.call('PEXPIRE', KEYS[i], win * 2)
end
return {1, 0}
`;

const ACQUIRE = `
local c = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
if c > tonumber(ARGV[1]) then redis.call('DECR', KEYS[1]) return 0 end
return 1
`;

const toResult = (waitMs: number): TakeResult =>
  waitMs > 0 ? { ok: false, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)) } : { ok: true };

/** Per-process buckets: used only while Redis is unreachable, so limits never switch off. */
export function memoryLimiter(clock: () => number = Date.now): Limiter {
  const buckets = new Map<string, { tok: number; ts: number }>();
  const slots = new Map<string, number>();
  return {
    async take(bs) {
      const now = clock();
      let wait = 0;
      const next = bs.map((b) => {
        const rate = b.capacity / b.windowMs;
        const s = buckets.get(b.key) ?? { tok: b.capacity, ts: now };
        const tok = Math.min(b.capacity, s.tok + (now - s.ts) * rate);
        if (tok < b.cost) wait = Math.max(wait, b.cost > b.capacity ? b.windowMs : Math.ceil((b.cost - tok) / rate));
        return { b, tok };
      });
      if (wait > 0) return toResult(wait);
      for (const { b, tok } of next) buckets.set(b.key, { tok: tok - b.cost, ts: now });
      return { ok: true };
    },
    async acquire(key, max) {
      const c = slots.get(key) ?? 0;
      if (c >= max) return false;
      slots.set(key, c + 1);
      return true;
    },
    async release(key) {
      slots.set(key, Math.max(0, (slots.get(key) ?? 1) - 1));
    },
  };
}

/** Redis-backed limiter shared by all instances; falls back to a per-process limiter on error. */
export function redisLimiter(redis: Redis, opts: { prefix?: string; log: Logger; timeoutMs?: number }): Limiter {
  const prefix = opts.prefix ?? "verification:";
  const fallback = memoryLimiter();
  // A slow Redis is treated like a down one: past this, the per-process fallback decides.
  const timeout = opts.timeoutMs ?? 500;
  const slotTtlMs = 60_000; // a crashed request frees its slot after this
  const run = <T>(p: Promise<T>) =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("redis timeout")), timeout).unref())]);
  // Remember which slots were taken in memory so release goes to the same place.
  const memorySlots = new Map<string, number>();
  const warn = (err: unknown) =>
    opts.log.warn({ err: err instanceof Error ? err.message : String(err) }, "rate limiter falling back to memory");

  return {
    async take(bs) {
      try {
        const r = (await run(
          redis.eval(TAKE, bs.length, ...bs.map((b) => `${prefix}rl:${b.key}`), ...bs.flatMap((b) => [b.capacity, b.windowMs, b.cost])),
        )) as [number, number];
        return toResult(r[0] === 1 ? 0 : r[1]);
      } catch (err) {
        warn(err);
        return fallback.take(bs);
      }
    },
    async acquire(key, max) {
      try {
        return (await run(redis.eval(ACQUIRE, 1, `${prefix}conc:${key}`, max, slotTtlMs))) === 1;
      } catch (err) {
        warn(err);
        const ok = await fallback.acquire(key, max);
        if (ok) memorySlots.set(key, (memorySlots.get(key) ?? 0) + 1);
        return ok;
      }
    },
    async release(key) {
      const m = memorySlots.get(key) ?? 0;
      if (m > 0) {
        memorySlots.set(key, m - 1);
        return fallback.release(key);
      }
      await run(redis.decr(`${prefix}conc:${key}`)).catch(warn);
    },
  };
}
