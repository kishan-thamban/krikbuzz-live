import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Redis } from "ioredis";

const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

/**
 * Distributed Redis lease lock preventing duplicate simulator instances from
 * generating deliveries for the same match concurrently.
 */
export class RedisLeaderLock {
  public readonly ownerId: string;
  private readonly key: string;
  private readonly ttlMs: number;
  private readonly redis: Redis;

  constructor(options: {
    redis: Redis;
    key: string;
    ttlMs: number;
    ownerId?: string;
  }) {
    this.redis = options.redis;
    this.key = options.key;
    this.ttlMs = options.ttlMs;
    this.ownerId = options.ownerId ?? `${hostname()}-${process.pid}-${randomUUID()}`;
  }

  async tryAcquire(): Promise<boolean> {
    const result = await this.redis.set(
      this.key,
      this.ownerId,
      "PX",
      this.ttlMs,
      "NX",
    );
    return result === "OK";
  }

  async renew(): Promise<boolean> {
    const result = await this.redis.eval(
      RENEW_LOCK_LUA,
      1,
      this.key,
      this.ownerId,
      String(this.ttlMs),
    );
    return Number(result) === 1;
  }

  async release(): Promise<boolean> {
    const result = await this.redis.eval(
      RELEASE_LOCK_LUA,
      1,
      this.key,
      this.ownerId,
    );
    return Number(result) === 1;
  }
}
