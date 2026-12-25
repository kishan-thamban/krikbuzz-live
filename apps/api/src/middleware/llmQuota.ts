import type { Redis } from "ioredis";
import { RateLimitUnavailableError } from "./rateLimit.js";

export const DEFAULT_LLM_RPM_LIMIT = 12;
export const DEFAULT_LLM_RPM_WINDOW_SECONDS = 60;
export const DEFAULT_LLM_DAILY_LIMIT = 450;
export const DEFAULT_LLM_DAILY_WINDOW_SECONDS = 86_400;

export type LlmQuotaScope = "ok" | "rpm" | "daily" | "ask_daily";

export interface LlmQuotaResult {
  allowed: boolean;
  scope: LlmQuotaScope;
  retryAfterSeconds: number;
  rpmCount: number;
  dailyCount: number;
  askDailyCount?: number;
}

export interface ConsumeSharedLlmQuotaOptions {
  rpmLimit: number;
  dailyLimit: number;
  /** Optional feature-specific Ask Match daily limit checked atomically alongside shared budgets. */
  askDailyLimit?: number;
  rpmWindowSeconds?: number;
  dailyWindowSeconds?: number;
  now?: Date;
}

/**
 * Atomic single-roundtrip Redis Lua guard enforcing:
 *   KEYS[1]: shared RPM key (`rl:llm:rpm`)
 *   KEYS[2]: shared UTC-day RPD key (`rl:llm:daily:<YYYY-MM-DD>`)
 *   KEYS[3]: optional Ask Match UTC-day key (`rl:ask:daily:<YYYY-MM-DD>`)
 *
 * Crucially, NO counter is incremented if ANY configured limit is already full,
 * preventing rejected requests from wasting quota in other buckets and preventing
 * concurrent requests across multiple API instances from exceeding provider quotas.
 */
const ATOMIC_LLM_QUOTA_LUA = `
local rpmLimit = tonumber(ARGV[1])
local rpmWindow = tonumber(ARGV[2])
local dailyLimit = tonumber(ARGV[3])
local dailyWindow = tonumber(ARGV[4])
local hasAskLimit = tonumber(ARGV[5])
local askDailyLimit = tonumber(ARGV[6])

local rpm = tonumber(redis.call("GET", KEYS[1]) or "0")
if rpm >= rpmLimit then
  local ttl = redis.call("TTL", KEYS[1])
  if ttl < 0 then
    redis.call("EXPIRE", KEYS[1], rpmWindow)
    ttl = rpmWindow
  end
  return { 0, "rpm", ttl, rpm, tonumber(redis.call("GET", KEYS[2]) or "0"), 0 }
end

local daily = tonumber(redis.call("GET", KEYS[2]) or "0")
if daily >= dailyLimit then
  local ttl = redis.call("TTL", KEYS[2])
  if ttl < 0 then
    redis.call("EXPIRE", KEYS[2], dailyWindow)
    ttl = dailyWindow
  end
  return { 0, "daily", ttl, rpm, daily, 0 }
end

if hasAskLimit == 1 then
  local askDaily = tonumber(redis.call("GET", KEYS[3]) or "0")
  if askDaily >= askDailyLimit then
    local ttl = redis.call("TTL", KEYS[3])
    if ttl < 0 then
      redis.call("EXPIRE", KEYS[3], dailyWindow)
      ttl = dailyWindow
    end
    return { 0, "ask_daily", ttl, rpm, daily, askDaily }
  end
end

local nextRpm = redis.call("INCR", KEYS[1])
if nextRpm == 1 or redis.call("TTL", KEYS[1]) < 0 then
  redis.call("EXPIRE", KEYS[1], rpmWindow)
end

local nextDaily = redis.call("INCR", KEYS[2])
if nextDaily == 1 or redis.call("TTL", KEYS[2]) < 0 then
  redis.call("EXPIRE", KEYS[2], dailyWindow)
end

local nextAsk = 0
if hasAskLimit == 1 then
  nextAsk = redis.call("INCR", KEYS[3])
  if nextAsk == 1 or redis.call("TTL", KEYS[3]) < 0 then
    redis.call("EXPIRE", KEYS[3], dailyWindow)
  end
end

return { 1, "ok", 0, nextRpm, nextDaily, nextAsk }
`;

export function getSharedLlmQuotaKeys(now: Date = new Date()): {
  rpmKey: string;
  dailyKey: string;
  askDailyKey: string;
} {
  const utcDay = now.toISOString().slice(0, 10);
  return {
    rpmKey: "rl:llm:rpm",
    dailyKey: `rl:llm:daily:${utcDay}`,
    askDailyKey: `rl:ask:daily:${utcDay}`,
  };
}

/**
 * Atomically checks and consumes shared API-side LLM RPM + daily quota (and
 * optional Ask Match daily cap). Fails closed with `RateLimitUnavailableError`
 * (HTTP 503 + Retry-After: 10) if Redis is closed or rejects the command.
 */
export async function consumeSharedLlmQuota(
  redis: Redis,
  options: ConsumeSharedLlmQuotaOptions,
): Promise<LlmQuotaResult> {
  const status = (redis as { status?: unknown }).status;
  if (status === "end" || status === "close") {
    throw new RateLimitUnavailableError();
  }

  const rpmWindow = options.rpmWindowSeconds ?? DEFAULT_LLM_RPM_WINDOW_SECONDS;
  const dailyWindow = options.dailyWindowSeconds ?? DEFAULT_LLM_DAILY_WINDOW_SECONDS;
  const hasAskLimit = options.askDailyLimit !== undefined;
  const { rpmKey, dailyKey, askDailyKey } = getSharedLlmQuotaKeys(options.now);

  let raw: [number | string, string, number | string, number | string, number | string, number | string];
  try {
    raw = (hasAskLimit
      ? await redis.eval(
          ATOMIC_LLM_QUOTA_LUA,
          3,
          rpmKey,
          dailyKey,
          askDailyKey,
          String(options.rpmLimit),
          String(rpmWindow),
          String(options.dailyLimit),
          String(dailyWindow),
          "1",
          String(options.askDailyLimit),
        )
      : await redis.eval(
          ATOMIC_LLM_QUOTA_LUA,
          2,
          rpmKey,
          dailyKey,
          String(options.rpmLimit),
          String(rpmWindow),
          String(options.dailyLimit),
          String(dailyWindow),
          "0",
          "0",
        )) as typeof raw;
  } catch (err) {
    if (err instanceof RateLimitUnavailableError) throw err;
    throw new RateLimitUnavailableError();
  }

  const allowed = Number(raw[0]) === 1;
  const scope = (raw[1] === "rpm" || raw[1] === "daily" || raw[1] === "ask_daily"
    ? raw[1]
    : "ok") as LlmQuotaScope;
  const retryAfterSeconds = allowed ? 0 : Math.max(1, Number(raw[2]));

  return {
    allowed,
    scope,
    retryAfterSeconds,
    rpmCount: Number(raw[3]),
    dailyCount: Number(raw[4]),
    ...(hasAskLimit ? { askDailyCount: Number(raw[5]) } : {}),
  };
}
