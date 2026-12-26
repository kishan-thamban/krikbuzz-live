import { randomUUID } from "node:crypto";
import {
  buildInningsSummaryContext,
  getSavedInningsSummary,
  listMatchInningsHistory,
  saveInningsSummaryIfAbsent,
  type InningsSummaryFacts,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  inningsSummaryContentSchema,
  type InningsHistoryResponse,
  type InningsSummaryContent,
  type InningsSummaryResponse,
  type InningsSummaryScorecard,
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

function buildScorecardSnapshot(
  facts: InningsSummaryFacts,
): InningsSummaryScorecard | undefined {
  if (facts.deliveriesCount === 0) return undefined;
  return {
    battingTeam: facts.battingTeam,
    bowlingTeam: facts.bowlingTeam,
    runs: facts.score.runs,
    wickets: facts.score.wickets,
    overs: facts.score.overs,
    runRate: facts.score.runRate,
    extras: facts.score.extras.total,
    target: facts.target,
    chaseOutcome: facts.chaseOutcome,
    battingFigures: facts.battingFigures.map((b) => ({
      batter: b.batter,
      runs: b.runs,
      ballsFaced: b.ballsFaced,
      fours: b.fours,
      sixes: b.sixes,
      dismissed: b.dismissed,
      dismissalType: b.dismissalType,
    })),
    bowlingFigures: facts.bowlingFigures.map((bw) => ({
      bowler: bw.bowler,
      overs: bw.overs,
      runsConceded: bw.runsConceded,
      wickets: bw.wickets,
      economy: bw.economy,
    })),
    topPartnerships: facts.topPartnerships,
    turningPoints: facts.turningPoints,
  };
}

function makeBaseFallback(
  facts: InningsSummaryFacts,
  reason: NonNullable<InningsSummaryResponse["reason"]>,
  status: InningsSummaryResponse["status"] = "fallback",
): InningsSummaryResponse {
  const scorecard = buildScorecardSnapshot(facts);
  return {
    matchId: facts.matchId,
    cycle: facts.cycle,
    innings: facts.innings,
    status,
    source: "deterministic",
    cached: false,
    persisted: false,
    generatedAt: null,
    reason,
    summary: null,
    highlights: facts.highlights,
    ...(scorecard ? { scorecard } : {}),
  };
}

function makeReadyResponse(
  facts: InningsSummaryFacts,
  record: CachedSummaryRecord,
  flags: { cached: boolean; persisted: boolean },
): InningsSummaryResponse {
  const scorecard = buildScorecardSnapshot(facts);
  return {
    matchId: facts.matchId,
    cycle: facts.cycle,
    innings: facts.innings,
    status: "ready",
    source: "ai",
    cached: flags.cached,
    persisted: flags.persisted,
    generatedAt: record.generatedAt,
    summary: record.summary,
    highlights: facts.highlights,
    ...(scorecard ? { scorecard } : {}),
  };
}

/**
 * Persistent + cached singleflight AI innings summary service.
 * Lookup order for completed innings:
 *   1. PostgreSQL `InningsSummary` table (permanent archive)
 *   2. Redis 24h cache (promotes valid cached AI summary into PostgreSQL)
 *   3. Gemini 3.1 Flash Lite generation (singleflight + Redis lock + shared quota)
 *   4. Deterministic highlights fallback (never overwrites a saved AI summary)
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

  public async listHistory(
    matchId: string,
    limit?: number,
  ): Promise<InningsHistoryResponse | null> {
    return listMatchInningsHistory(this.prisma, matchId, { limit });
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
      // Keep prompt compact while returning full figures on scorecard snapshots.
      battingFigures: facts.battingFigures.slice(0, 6),
      bowlingFigures: facts.bowlingFigures.slice(0, 5),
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
      // Cache write failure must not discard a successfully persisted recap.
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

  private async persistAndWarmCache(
    facts: InningsSummaryFacts,
    cacheKey: string,
    record: CachedSummaryRecord,
    model?: string | null,
  ): Promise<CachedSummaryRecord> {
    const parsedDate = new Date(record.generatedAt);
    const { record: saved } = await saveInningsSummaryIfAbsent(this.prisma, {
      matchId: facts.matchId,
      cycle: facts.cycle,
      innings: facts.innings,
      summary: record.summary,
      model: model ?? null,
      generatedAt: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
    });
    const canonical: CachedSummaryRecord = {
      summary: saved.summary,
      generatedAt: saved.generatedAt.toISOString(),
    };
    await this.writeCache(cacheKey, canonical);
    return canonical;
  }

  async getSummary(
    matchId: string,
    options: { innings: 1 | 2; cycle?: number },
  ): Promise<InningsSummaryResponse | null> {
    const facts = await buildInningsSummaryContext(this.prisma, matchId, options);
    if (!facts) return null;

    const keys = getInningsSummaryCacheKeys(facts.matchId, facts.cycle, facts.innings);

    // 1. Check PostgreSQL archive FIRST — even if historical balls were later pruned,
    //    a previously persisted valid AI summary remains accessible forever.
    const saved = await getSavedInningsSummary(this.prisma, {
      matchId: facts.matchId,
      cycle: facts.cycle,
      innings: facts.innings,
    });
    if (saved) {
      const record: CachedSummaryRecord = {
        summary: saved.summary,
        generatedAt: saved.generatedAt.toISOString(),
      };
      await this.writeCache(keys.cacheKey, record);
      return makeReadyResponse(facts, record, { cached: false, persisted: true });
    }

    if (facts.deliveriesCount === 0) {
      return makeBaseFallback(facts, "insufficient_data", "insufficient_data");
    }

    if (!facts.completed) {
      return makeBaseFallback(facts, "not_completed", "in_progress");
    }

    // 2. Check existing Redis 24h cache; if found, promote it into PostgreSQL!
    const cached = await this.readCache(keys.cacheKey);
    if (cached) {
      try {
        const persisted = await this.persistAndWarmCache(facts, keys.cacheKey, cached);
        return makeReadyResponse(facts, persisted, { cached: true, persisted: true });
      } catch {
        return makeReadyResponse(facts, cached, { cached: true, persisted: false });
      }
    }

    // 3. If LLM is unconfigured, fall back immediately (never persist deterministic fallback).
    if (!this.llm) {
      return makeBaseFallback(facts, "unconfigured");
    }

    // 4. Coalesce concurrent requests within this process.
    const existingFlight = this.inFlight.get(keys.cacheKey);
    if (existingFlight) {
      const result = await existingFlight;
      return result.status === "ready" ? { ...result, cached: true } : result;
    }

    // 5. Respect short failure cooldown so outages/timeouts don't hammer Gemini.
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

    const lockToken = randomUUID();
    const locked = await this.acquireLock(keys.lockKey, lockToken);
    if (!locked) {
      // Another instance may have just persisted or cached the summary.
      const savedAfter = await getSavedInningsSummary(this.prisma, {
        matchId: facts.matchId,
        cycle: facts.cycle,
        innings: facts.innings,
      });
      if (savedAfter) {
        return makeReadyResponse(
          facts,
          { summary: savedAfter.summary, generatedAt: savedAfter.generatedAt.toISOString() },
          { cached: false, persisted: true },
        );
      }
      const recheck = await this.readCache(keys.cacheKey);
      if (recheck) {
        return makeReadyResponse(facts, recheck, { cached: true, persisted: false });
      }
      return makeBaseFallback(
        facts,
        isRedisReady(this.redis) ? "generation_in_progress" : "unavailable",
      );
    }

    try {
      // Double-check PostgreSQL and Redis after acquiring the distributed lock.
      const savedAfterLock = await getSavedInningsSummary(this.prisma, {
        matchId: facts.matchId,
        cycle: facts.cycle,
        innings: facts.innings,
      });
      if (savedAfterLock) {
        const record: CachedSummaryRecord = {
          summary: savedAfterLock.summary,
          generatedAt: savedAfterLock.generatedAt.toISOString(),
        };
        await this.writeCache(keys.cacheKey, record);
        return makeReadyResponse(facts, record, { cached: false, persisted: true });
      }

      const afterLock = await this.readCache(keys.cacheKey);
      if (afterLock) {
        const persisted = await this.persistAndWarmCache(facts, keys.cacheKey, afterLock);
        return makeReadyResponse(facts, persisted, { cached: true, persisted: true });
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

      const record: CachedSummaryRecord = {
        summary: validated.data,
        generatedAt: new Date().toISOString(),
      };
      const saved = await this.persistAndWarmCache(
        facts,
        keys.cacheKey,
        record,
        completion.model ?? this.llm.model,
      );

      return makeReadyResponse(facts, saved, { cached: false, persisted: true });
    } catch {
      await this.markFailureCooldown(keys.failKey);
      return makeBaseFallback(facts, "unavailable");
    } finally {
      await this.releaseLock(keys.lockKey, lockToken);
    }
  }
}
