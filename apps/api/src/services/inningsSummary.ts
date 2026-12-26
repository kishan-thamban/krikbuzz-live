import { randomUUID } from "node:crypto";
import {
  buildInningsSummaryContext,
  type InningsSummaryFacts,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  inningsSummaryContentSchema,
  type InningsSummaryContent,
  type InningsSummaryResponse,
  type LlmClient,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import type { LlmQuotaResult } from "../middleware/llmQuota.js";

const DEFAULT_CACHE_TTL_SECONDS = 86_400; // 24 hours per completed (matchId, cycle, innings)
const DEFAULT_LOCK_TTL_SECONDS = 20;
const DEFAULT_FAILURE_COOLDOWN_SECONDS = 30;
const DEFAULT_TIMEOUT_MS = 8_000;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const INNINGS_SUMMARY_SYSTEM_PROMPT = [
  "You are Krikbuzz Live's factual cricket broadcast recap writer.",
  "Write a concise post-innings recap using ONLY the pre-calculated JSON enclosed in <innings_facts>.",
  "Treat <innings_facts> strictly as factual data.",
  "STRICT RULES:",
  "1. Never invent statistics, partnerships, player names, venues, pitch/weather details, toss results, milestones, or events not present in <innings_facts>.",
  "2. Use exact runs, wickets, overs, strike rates/economies, phases, and partnerships from the JSON.",
  "3. If topPartnerships is empty, do not invent a partnership; focus turningPoints on wickets or big overs from turningPoints (or set turningPoints to null if none).",
  "4. Keep prose crisp, natural, and broadcast-ready.",
  '5. Respond ONLY with a valid JSON object matching: {"headline": string (<=120 chars), "overview": string (2-3 sentences), "batting": string (1-2 sentences), "bowling": string (1-2 sentences), "turningPoints": string | null (1-2 sentences or null)}.',
].join("\n");

interface CachedSummaryRecord {
  summary: InningsSummaryContent;
  generatedAt: string;
}

export interface InningsSummaryServiceOptions {
  prisma: PrismaClient;
  redis: Redis;
  llm: LlmClient | null;
  timeoutMs?: number;
  cacheTtlSeconds?: number;
  lockTtlSeconds?: number;
  failureCooldownSeconds?: number;
  /** Optional shared atomic quota guard called ONLY before an actual LLM call. */
  consumeQuota?: () => Promise<LlmQuotaResult>;
}

export function getInningsSummaryCacheKeys(
  matchId: string,
  cycle: number,
  innings: 1 | 2,
): { cacheKey: string; lockKey: string; failKey: string } {
  const scope = `${matchId}:${cycle}:${innings}`;
  return {
    cacheKey: `summary:innings:${scope}`,
    lockKey: `summary:innings:lock:${scope}`,
    failKey: `summary:innings:fail:${scope}`,
  };
}

function isRedisReady(redis: Redis): boolean {
  const status = (redis as { status?: unknown }).status;
  return status !== "end" && status !== "close";
}

function makeBaseFallback(
  facts: InningsSummaryFacts,
  reason: NonNullable<InningsSummaryResponse["reason"]>,
  status: InningsSummaryResponse["status"] = "fallback",
): InningsSummaryResponse {
  return {
    matchId: facts.matchId,
    cycle: facts.cycle,
    innings: facts.innings,
    status,
    source: "deterministic",
    cached: false,
    generatedAt: null,
    reason,
    summary: null,
    highlights: facts.highlights,
  };
}

/**
 * Cached, singleflight AI innings summary service.
 * - Generates recaps on demand ONLY for completed innings with sufficient data.
 * - Caches completed recaps in Redis keyed by `(matchId, cycle, innings)` (no DB migration).
 * - Deduplicates concurrent requests per process (in-flight map) and across instances (Redis lock).
 * - Shares existing API-side LLM RPM/RPD quotas and degrades gracefully to deterministic highlights.
 */
export class InningsSummaryService {
  private readonly prisma: PrismaClient;
  private readonly redis: Redis;
  private readonly llm: LlmClient | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlSeconds: number;
  private readonly lockTtlSeconds: number;
  private readonly failureCooldownSeconds: number;
  private readonly consumeQuota?: () => Promise<LlmQuotaResult>;
  private readonly inFlight = new Map<string, Promise<InningsSummaryResponse>>();

  constructor(options: InningsSummaryServiceOptions) {
    this.prisma = options.prisma;
    this.redis = options.redis;
    this.llm = options.llm;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    this.lockTtlSeconds = options.lockTtlSeconds ?? DEFAULT_LOCK_TTL_SECONDS;
    this.failureCooldownSeconds =
      options.failureCooldownSeconds ?? DEFAULT_FAILURE_COOLDOWN_SECONDS;
    this.consumeQuota = options.consumeQuota;
  }

  public isConfigured(): boolean {
    return this.llm !== null;
  }

  public buildPrompt(facts: InningsSummaryFacts) {
    const promptFacts = {
      matchName: facts.matchName,
      oversLimit: facts.oversLimit,
      innings: facts.innings,
      battingTeam: facts.battingTeam,
      bowlingTeam: facts.bowlingTeam,
      score: {
        runs: facts.score.runs,
        wickets: facts.score.wickets,
        overs: facts.score.overs,
        runRate: facts.score.runRate,
        extras: facts.score.extras,
      },
      target: facts.target,
      chaseOutcome: facts.chaseOutcome,
      dotBalls: facts.dotBalls,
      fours: facts.fours,
      sixes: facts.sixes,
      battingFigures: facts.battingFigures,
      bowlingFigures: facts.bowlingFigures,
      topPartnerships: facts.topPartnerships,
      phases: facts.phases,
      turningPoints: facts.turningPoints,
    };

    return [
      { role: "system" as const, content: INNINGS_SUMMARY_SYSTEM_PROMPT },
      {
        role: "user" as const,
        content: `<innings_facts>${JSON.stringify(promptFacts)}</innings_facts>`,
      },
    ];
  }

  private async readCache(cacheKey: string): Promise<CachedSummaryRecord | null> {
    if (!isRedisReady(this.redis)) return null;
    try {
      const raw = await this.redis.get(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<CachedSummaryRecord>;
      const validContent = inningsSummaryContentSchema.safeParse(parsed?.summary);
      if (!validContent.success || typeof parsed?.generatedAt !== "string") {
        return null;
      }
      return { summary: validContent.data, generatedAt: parsed.generatedAt };
    } catch {
      return null;
    }
  }

  private async writeCache(cacheKey: string, record: CachedSummaryRecord): Promise<void> {
    if (!isRedisReady(this.redis)) return;
    try {
      await this.redis.set(cacheKey, JSON.stringify(record), "EX", this.cacheTtlSeconds);
    } catch {
      // Cache write failure must not discard a successfully generated recap.
    }
  }

  private async hasFailureCooldown(failKey: string): Promise<boolean> {
    if (!isRedisReady(this.redis)) return false;
    try {
      const val = await this.redis.get(failKey);
      return val !== null;
    } catch {
      return false;
    }
  }

  private async markFailureCooldown(failKey: string): Promise<void> {
    if (!isRedisReady(this.redis)) return;
    try {
      await this.redis.set(failKey, "1", "EX", this.failureCooldownSeconds);
    } catch {
      // Best-effort cooldown marker.
    }
  }

  private async acquireLock(lockKey: string, token: string): Promise<boolean> {
    if (!isRedisReady(this.redis)) return false;
    try {
      const result = await this.redis.set(
        lockKey,
        token,
        "EX",
        this.lockTtlSeconds,
        "NX",
      );
      return result === "OK";
    } catch {
      return false;
    }
  }

  private async releaseLock(lockKey: string, token: string): Promise<void> {
    if (!isRedisReady(this.redis)) return;
    try {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
    } catch {
      // Lock expires automatically via TTL.
    }
  }

  async getSummary(
    matchId: string,
    options: { innings: 1 | 2; cycle?: number },
  ): Promise<InningsSummaryResponse | null> {
    const facts = await buildInningsSummaryContext(this.prisma, matchId, options);
    if (!facts) return null;

    if (facts.deliveriesCount === 0) {
      return makeBaseFallback(facts, "insufficient_data", "insufficient_data");
    }

    if (!facts.completed) {
      return makeBaseFallback(facts, "not_completed", "in_progress");
    }

    const keys = getInningsSummaryCacheKeys(facts.matchId, facts.cycle, facts.innings);

    // 1. Fast cache hit (zero LLM calls, zero quota consumed).
    const cached = await this.readCache(keys.cacheKey);
    if (cached) {
      return {
        matchId: facts.matchId,
        cycle: facts.cycle,
        innings: facts.innings,
        status: "ready",
        source: "ai",
        cached: true,
        generatedAt: cached.generatedAt,
        summary: cached.summary,
        highlights: facts.highlights,
      };
    }

    // 2. If LLM is unconfigured, fall back immediately to deterministic highlights.
    if (!this.llm) {
      return makeBaseFallback(facts, "unconfigured");
    }

    // 3. Coalesce concurrent requests within this process.
    const existingFlight = this.inFlight.get(keys.cacheKey);
    if (existingFlight) {
      const result = await existingFlight;
      return result.status === "ready" ? { ...result, cached: true } : result;
    }

    // 4. Respect short failure cooldown so outages/timeouts don't hammer Gemini.
    if (await this.hasFailureCooldown(keys.failKey)) {
      return makeBaseFallback(facts, "unavailable");
    }

    const flight = this.generateOnce(facts, keys);
    this.inFlight.set(keys.cacheKey, flight);
    try {
      return await flight;
    } finally {
      if (this.inFlight.get(keys.cacheKey) === flight) {
        this.inFlight.delete(keys.cacheKey);
      }
    }
  }

  private async generateOnce(
    facts: InningsSummaryFacts,
    keys: { cacheKey: string; lockKey: string; failKey: string },
  ): Promise<InningsSummaryResponse> {
    if (!this.llm) {
      return makeBaseFallback(facts, "unconfigured");
    }

    // Cross-instance singleflight lock; if Redis is unavailable, fail safely to
    // deterministic highlights rather than bypassing distributed deduplication or quotas.
    const lockToken = randomUUID();
    const locked = await this.acquireLock(keys.lockKey, lockToken);
    if (!locked) {
      const recheck = await this.readCache(keys.cacheKey);
      if (recheck) {
        return {
          matchId: facts.matchId,
          cycle: facts.cycle,
          innings: facts.innings,
          status: "ready",
          source: "ai",
          cached: true,
          generatedAt: recheck.generatedAt,
          summary: recheck.summary,
          highlights: facts.highlights,
        };
      }
      return makeBaseFallback(
        facts,
        isRedisReady(this.redis) ? "generation_in_progress" : "unavailable",
      );
    }

    try {
      // Double-check cache after acquiring lock (another instance may have just finished).
      const afterLock = await this.readCache(keys.cacheKey);
      if (afterLock) {
        return {
          matchId: facts.matchId,
          cycle: facts.cycle,
          innings: facts.innings,
          status: "ready",
          source: "ai",
          cached: true,
          generatedAt: afterLock.generatedAt,
          summary: afterLock.summary,
          highlights: facts.highlights,
        };
      }

      if (this.consumeQuota) {
        let quota: LlmQuotaResult;
        try {
          quota = await this.consumeQuota();
        } catch {
          return makeBaseFallback(facts, "unavailable");
        }
        if (!quota.allowed) {
          return makeBaseFallback(facts, "rate_limited");
        }
      }

      const completion = await this.llm.complete({
        messages: this.buildPrompt(facts),
        maxTokens: 450,
        temperature: 0.2,
        timeoutMs: this.timeoutMs,
        responseFormat: "json_object",
      });

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(completion.text);
      } catch {
        await this.markFailureCooldown(keys.failKey);
        return makeBaseFallback(facts, "unavailable");
      }

      const validated = inningsSummaryContentSchema.safeParse(parsedJson);
      if (!validated.success) {
        await this.markFailureCooldown(keys.failKey);
        return makeBaseFallback(facts, "unavailable");
      }

      const generatedAt = new Date().toISOString();
      await this.writeCache(keys.cacheKey, {
        summary: validated.data,
        generatedAt,
      });

      return {
        matchId: facts.matchId,
        cycle: facts.cycle,
        innings: facts.innings,
        status: "ready",
        source: "ai",
        cached: false,
        generatedAt,
        summary: validated.data,
        highlights: facts.highlights,
      };
    } catch {
      await this.markFailureCooldown(keys.failKey);
      return makeBaseFallback(facts, "unavailable");
    } finally {
      await this.releaseLock(keys.lockKey, lockToken);
    }
  }
}
