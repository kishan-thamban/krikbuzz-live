import type { NextFunction, Request, Response } from "express";
import type { Redis } from "ioredis";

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
  const result = (await redis.eval(
    ATOMIC_INCR_WITH_TTL_LUA,
    1,
    key,
    String(windowSeconds),
  )) as [number | string, number | string];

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
  const raw = await redis.get(key);
  const count = raw === null ? 0 : Number(raw);
  if (count < limit) {
    return { allowed: true, count, retryAfterSeconds: 0 };
  }
  const ttl = Math.max(1, await redis.ttl(key));
  return { allowed: false, count, retryAfterSeconds: ttl };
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

    const result = await consumeRateLimit(
      options.redis,
      key,
      options.limit,
      options.windowSeconds,
    );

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
