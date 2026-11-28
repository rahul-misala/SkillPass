import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { VerifyResult } from "./verify/result.js";

/** `v` is the projection's aggregateVersion; NOT_FOUND is -1. */
export interface CachedEntry {
  v: number;
  result: VerifyResult;
}

export interface StatusCache {
  get(number: string): Promise<CachedEntry | null>;
  /** Writes unless the cache already holds a higher version. Returns false when refused. */
  put(number: string, entry: CachedEntry): Promise<boolean>;
  /** Drops every cached status (after a rebuild). */
  clear(): Promise<number>;
}

export interface CacheOptions {
  prefix?: string;
  ttlMs?: number;
  notFoundTtlMs?: number;
  /** Redis must never slow the read path down: give up and use Postgres. */
  timeoutMs?: number;
  log: Logger;
}

/**
 * Version compare-and-set, so a reader that loaded an old row before a revoke can never write
 * VALID back over CANCELLED (NN-05). Status events write through instead of deleting, which
 * closes the delete-then-refill race that a plain eviction leaves open.
 */
const PUT_IF_NOT_OLDER = `
local cur = redis.call('GET', KEYS[1])
if cur then
  local ok, c = pcall(cjson.decode, cur)
  if ok and tonumber(c.v) > tonumber(ARGV[2]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
return 1
`;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`redis timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function redisCache(redis: Redis, opts: CacheOptions): StatusCache {
  const prefix = opts.prefix ?? "verification:";
  const ttl = opts.ttlMs ?? 30_000;
  const nfTtl = opts.notFoundTtlMs ?? 5_000;
  const timeout = opts.timeoutMs ?? 150;
  const key = (n: string) => `${prefix}cert:${n}`;

  return {
    async get(number) {
      const raw = await withTimeout(redis.get(key(number)), timeout);
      return raw ? (JSON.parse(raw) as CachedEntry) : null;
    },
    async put(number, entry) {
      const ms = entry.result.status === "NOT_FOUND" ? nfTtl : ttl;
      const r = await withTimeout(
        redis.eval(PUT_IF_NOT_OLDER, 1, key(number), JSON.stringify(entry), String(entry.v), String(ms)),
        timeout,
      );
      return r === 1;
    },
    async clear() {
      let cursor = "0";
      let removed = 0;
      do {
        const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}cert:*`, "COUNT", 1000);
        cursor = next;
        if (keys.length) removed += await redis.del(...keys);
      } while (cursor !== "0");
      return removed;
    },
  };
}

/** For handlers and readers: a cache failure is logged, never fatal (TTL is the backstop). */
export async function safely<T>(log: Logger, what: string, f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, `cache ${what} failed`);
    return undefined;
  }
}
