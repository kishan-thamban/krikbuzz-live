import type { NextFunction, Request, Response } from "express";
import type { Redis } from "ioredis";
import { AppError } from "../lib/errors.js";

export const RATE_LIMIT_RETRY_AFTER_SECONDS = 10;

/**
 * Raised strictly when a Redis-backed rate-limit operation cannot execute
 * (closed/ended client or Redis command rejection). Fails closed with HTTP 503.
 */
export class RateLimitUnavailableError extends AppError {
  public readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = RATE_LIMIT_RETRY_AFTER_SECONDS) {
    super(
      503,
      "Service temporarily unavailable. Please try again shortly.",
      "RATE_LIMIT_UNAVAILABLE",
    );
    this.name = "RateLimitUnavailableError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function assertRedisAvailableForRateLimit(redis: Redis): void {
  const status = (redis as { status?: unknown }).status;
  if (status === "end" || status === "close") {
    throw new RateLimitUnavailableError();
  }
}

/**
 * Atomic Redis Lua fixed-window increment + expire script.
 * Guarantees concurrent requests cannot bypass the limit and self-heals
 * any key missing a TTL so permanent lockouts are structurally impossible.
 */
const ATOMIC_INCR_WITH_TTL_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
}

export async function consumeRateLimit(
  redis: Redis,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  assertRedisAvailableForRateLimit(redis);
  let result: [number | string, number | string];
  try {
    result = (await redis.eval(
      ATOMIC_INCR_WITH_TTL_LUA,
      1,
      key,
      String(windowSeconds),
    )) as [number | string, number | string];
  } catch (err) {
    if (err instanceof RateLimitUnavailableError) throw err;
    throw new RateLimitUnavailableError();
  }

  const count = Number(result[0]);
  const ttl = Math.max(1, Number(result[1]));

  return {
    allowed: count <= limit,
    count,
    retryAfterSeconds: ttl,
  };
}

export async function checkRateLimitCount(
  redis: Redis,
  key: string,
  limit: number,
): Promise<RateLimitResult> {
  assertRedisAvailableForRateLimit(redis);
  try {
    const raw = await redis.get(key);
    const count = raw === null ? 0 : Number(raw);
    if (count < limit) {
      return { allowed: true, count, retryAfterSeconds: 0 };
    }
    const ttl = Math.max(1, await redis.ttl(key));
    return { allowed: false, count, retryAfterSeconds: ttl };
  } catch (err) {
    if (err instanceof RateLimitUnavailableError) throw err;
    throw new RateLimitUnavailableError();
  }
}

export async function clearRateLimitKey(
  redis: Redis,
  key: string,
): Promise<void> {
  assertRedisAvailableForRateLimit(redis);
  try {
    await redis.del(key);
  } catch (err) {
    if (err instanceof RateLimitUnavailableError) throw err;
    throw new RateLimitUnavailableError();
  }
}

export function createIpRateLimitMiddleware(options: {
  redis: Redis;
  prefix: string;
  limit: number;
  windowSeconds: number;
}) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${options.prefix}:${ip}`;

    let result: RateLimitResult;
    try {
      result = await consumeRateLimit(
        options.redis,
        key,
        options.limit,
        options.windowSeconds,
      );
    } catch (err) {
      next(err);
      return;
    }

    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
      res.status(429).json({
        error: "Too many requests. Please try again later.",
      });
      return;
    }

    next();
  };
}
