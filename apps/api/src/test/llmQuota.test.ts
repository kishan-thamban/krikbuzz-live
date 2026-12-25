import { describe, expect, it, vi } from "vitest";
import type { Redis } from "ioredis";
import { consumeSharedLlmQuota, getSharedLlmQuotaKeys } from "../middleware/llmQuota.js";
import { RateLimitUnavailableError } from "../middleware/rateLimit.js";

describe("consumeSharedLlmQuota", () => {
  it("builds deterministic UTC-day keys and passes 2 keys for moderation / 3 keys for Ask", async () => {
    const fixed = new Date("2026-12-25T05:00:00.000Z");
    expect(getSharedLlmQuotaKeys(fixed)).toEqual({
      rpmKey: "rl:llm:rpm",
      dailyKey: "rl:llm:daily:2026-12-25",
      askDailyKey: "rl:ask:daily:2026-12-25",
    });

    const evalSpy = vi.fn().mockResolvedValue([1, "ok", 0, 1, 1, 0]);
    const redis = { status: "ready", eval: evalSpy } as unknown as Redis;

    const modResult = await consumeSharedLlmQuota(redis, {
      rpmLimit: 12,
      dailyLimit: 450,
      now: fixed,
    });
    expect(modResult).toEqual({
      allowed: true,
      scope: "ok",
      retryAfterSeconds: 0,
      rpmCount: 1,
      dailyCount: 1,
    });
    expect(evalSpy.mock.calls[0]?.[1]).toBe(2);
    expect(evalSpy.mock.calls[0]?.[2]).toBe("rl:llm:rpm");
    expect(evalSpy.mock.calls[0]?.[3]).toBe("rl:llm:daily:2026-12-25");

    evalSpy.mockResolvedValueOnce([0, "ask_daily", 3600, 3, 200, 200]);
    const askResult = await consumeSharedLlmQuota(redis, {
      rpmLimit: 12,
      dailyLimit: 450,
      askDailyLimit: 200,
      now: fixed,
    });
    expect(askResult).toEqual({
      allowed: false,
      scope: "ask_daily",
      retryAfterSeconds: 3600,
      rpmCount: 3,
      dailyCount: 200,
      askDailyCount: 200,
    });
    expect(evalSpy.mock.calls[1]?.[1]).toBe(3);
    expect(evalSpy.mock.calls[1]?.[4]).toBe("rl:ask:daily:2026-12-25");
  });

  it("fails closed with RateLimitUnavailableError when Redis is closed or rejects without leaking errors", async () => {
    const closedRedis = {
      status: "close",
      eval: vi.fn(),
    } as unknown as Redis;

    await expect(
      consumeSharedLlmQuota(closedRedis, { rpmLimit: 12, dailyLimit: 450 }),
    ).rejects.toBeInstanceOf(RateLimitUnavailableError);
    expect(closedRedis.eval).not.toHaveBeenCalled();

    const rejectingRedis = {
      status: "ready",
      eval: vi.fn().mockRejectedValue(new Error("redis://secret-token@internal:6379")),
    } as unknown as Redis;

    try {
      await consumeSharedLlmQuota(rejectingRedis, { rpmLimit: 12, dailyLimit: 450 });
      expect.unreachable("Should have thrown RateLimitUnavailableError");
    } catch (err) {
      expect(err).toBeInstanceOf(RateLimitUnavailableError);
      expect((err as RateLimitUnavailableError).statusCode).toBe(503);
      expect((err as RateLimitUnavailableError).retryAfterSeconds).toBe(10);
      expect((err as Error).message).not.toContain("secret-token");
    }
  });
});
