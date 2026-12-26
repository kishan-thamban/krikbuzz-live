import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  appendNextBall,
  DismissalType,
  MatchStatus,
  saveInningsSummaryIfAbsent,
} from "@krikbuzz/db";
import type { LlmClient, LlmCompleteRequest } from "@krikbuzz/shared";
import { createApp } from "../app.js";
import { getInningsSummaryCacheKeys } from "../services/inningsSummary.js";
import { createTestContext, type TestContext } from "./clients.js";

function makeFakeLlm(handler: (req: LlmCompleteRequest) => Promise<string>): LlmClient {
  return {
    name: "fake-llm",
    model: "gemini-3.1-flash-lite",
    async complete(req) {
      const text = await handler(req);
      return { text, model: "gemini-3.1-flash-lite" };
    },
  };
}

function draft(
  overrides: Partial<{
    runs: number;
    wideRuns: number;
    noBallRuns: number;
    byeRuns: number;
    legByeRuns: number;
    penaltyRuns: number;
    wicket: boolean;
    dismissalType: DismissalType | null;
    dismissedBatter: string | null;
  }> = {},
) {
  return {
    runs: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    ...overrides,
  };
}

describe("AI-powered innings summary & persistent archive", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await ctx.redis.flushdb();
    await ctx.prisma.inningsSummary.deleteMany();
    await ctx.prisma.outboxEvent.deleteMany();
    await ctx.prisma.ball.deleteMany();
    await ctx.prisma.match.deleteMany();
    await ctx.prisma.match.create({
      data: {
        id: "sum1",
        name: "IND vs AUS — Test Summary",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 1,
        nextSeq: 1,
        cycle: 1,
      },
    });
  });

  async function completeInnings1WithBigOverAndWicket() {
    // 1-over innings: 4, 6, 4, 0, W (bowled), 2 = 16/1 in 1.0 ov
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 4 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 4 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 0 }) });
    await appendNextBall(ctx.prisma, {
      matchId: "sum1",
      autoLoop: false,
      draft: draft({
        wicket: true,
        dismissalType: DismissalType.BOWLED,
        dismissedBatter: "Rohit Sharma",
      }),
    });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 2 }) });
  }

  async function completeCycle1AndStartCycle2() {
    await completeInnings1WithBigOverAndWicket();
    // Innings 2 chase victory (6, 6, 6 = 18/0) -> autoLoop starts cycle 2
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });
    // First ball of cycle 2 innings 1 (in progress)
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 1 }) });
  }

  it("validates query params and handles unknown matches with 404 on both endpoints", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis, llmClient: null });
    expect((await request(app).get("/api/matches/sum1/innings-summary")).status).toBe(400);
    expect((await request(app).get("/api/matches/sum1/innings-summary?innings=3")).status).toBe(400);
    expect((await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/unknown/innings-summary?innings=1")).status).toBe(404);
    expect((await request(app).get("/api/matches/sum1/innings-history?limit=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/unknown/innings-history")).status).toBe(404);
  });

  it("returns insufficient_data for empty innings and in_progress while incomplete without calling LLM", async () => {
    const llmSpy = vi.fn().mockResolvedValue("{}");
    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(llmSpy),
    });

    const emptyRes = await request(app).get("/api/matches/sum1/innings-summary?innings=1");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.status).toBe("insufficient_data");
    expect(emptyRes.body.source).toBe("deterministic");
    expect(llmSpy).not.toHaveBeenCalled();

    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 4 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 1 }) });

    const progRes = await request(app).get("/api/matches/sum1/innings-summary?innings=1");
    expect(progRes.status).toBe(200);
    expect(progRes.body.status).toBe("in_progress");
    expect(progRes.body.reason).toBe("not_completed");
    expect(progRes.body.highlights.totalFours).toBe(1);
    expect(llmSpy).not.toHaveBeenCalled();
  });

  it("persists to PostgreSQL, deduplicates concurrent calls, serves from DB after Redis flush, and never overwrites saved AI summary", async () => {
    await completeInnings1WithBigOverAndWicket();

    interface CapturedFacts {
      score: { runs: number; wickets: number };
      fours: number;
      sixes: number;
      topPartnerships: Array<{ runs: number }>;
      turningPoints: Array<{ type: string }>;
    }
    let capturedFacts: CapturedFacts | undefined;
    const llmCalls = vi.fn(async (req: LlmCompleteRequest) => {
      const userContent = req.messages[1]?.content ?? "";
      const match = userContent.match(/<innings_facts>(.*)<\/innings_facts>/s);
      capturedFacts = match ? (JSON.parse(match[1]!) as CapturedFacts) : undefined;
      await new Promise((r) => setTimeout(r, 40));
      return JSON.stringify({
        headline: "India power to 16/1 in a frantic single-over innings",
        overview: "India struck two fours and a six to finish on 16/1 off 1.0 over against Australia.",
        batting: "Rohit Sharma led the charge with 14 runs from 5 balls before falling bowled.",
        bowling: "Mitchell Starc conceded 16 runs in his over while picking up 1 wicket.",
        turningPoints: "A 16-run over opened strongly with 14 off the first 3 balls before the 0.5 wicket.",
      });
    });

    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(llmCalls),
    });

    // 3 concurrent requests -> singleflight MUST invoke LLM exactly once
    const [r1, r2, r3] = await Promise.all([
      request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1"),
      request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1"),
      request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1"),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(llmCalls).toHaveBeenCalledTimes(1);
    expect(r1.body.status).toBe("ready");
    expect(r1.body.source).toBe("ai");
    expect(r1.body.persisted).toBe(true);
    expect(r1.body.scorecard.runs).toBe(16);
    expect(r1.body.scorecard.battingFigures.length).toBeGreaterThan(0);
    expect(r1.body.scorecard.bowlingFigures.length).toBeGreaterThan(0);

    // Grounded facts verified
    expect(capturedFacts).toBeDefined();
    expect(capturedFacts!.score.runs).toBe(16);
    expect(capturedFacts!.fours).toBe(2);
    expect(capturedFacts!.sixes).toBe(1);
    expect(capturedFacts!.topPartnerships[0]?.runs).toBe(14);
    expect(capturedFacts!.turningPoints.some((t) => t.type === "big_over")).toBe(true);
    expect(capturedFacts!.turningPoints.some((t) => t.type === "wicket")).toBe(true);

    // Row is persisted in PostgreSQL
    const dbCount = await ctx.prisma.inningsSummary.count({
      where: { matchId: "sum1", cycle: 1, innings: 1 },
    });
    expect(dbCount).toBe(1);

    // Attempting to insert a second summary for same (matchId, cycle, innings) MUST NOT overwrite
    const attemptOverwrite = await saveInningsSummaryIfAbsent(ctx.prisma, {
      matchId: "sum1",
      cycle: 1,
      innings: 1,
      summary: {
        headline: "Attempted overwrite",
        overview: "Should not persist.",
        batting: "Ignored.",
        bowling: "Ignored.",
        turningPoints: null,
      },
    });
    expect(attemptOverwrite.created).toBe(false);
    expect(attemptOverwrite.record.summary.headline).toContain("16/1");

    // Flush Redis completely -> PostgreSQL archive MUST serve summary with 0 extra LLM calls!
    await ctx.redis.flushdb();
    const afterFlush = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    expect(afterFlush.status).toBe(200);
    expect(afterFlush.body.status).toBe("ready");
    expect(afterFlush.body.persisted).toBe(true);
    expect(afterFlush.body.summary.headline).toContain("16/1");
    expect(llmCalls).toHaveBeenCalledTimes(1);

    // Even if historical Ball rows are later pruned, the saved AI summary remains accessible!
    await ctx.prisma.ball.deleteMany({ where: { matchId: "sum1", cycle: 1, innings: 1 } });
    const afterPrune = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    expect(afterPrune.status).toBe(200);
    expect(afterPrune.body.status).toBe("ready");
    expect(afterPrune.body.persisted).toBe(true);
    expect(afterPrune.body.summary.headline).toContain("16/1");
    expect(afterPrune.body.scorecard).toBeUndefined();

    const histAfterPrune = await request(app).get("/api/matches/sum1/innings-history");
    expect(histAfterPrune.status).toBe(200);
    expect(histAfterPrune.body.entries.some((e: { cycle: number; innings: number; hasSummary: boolean }) =>
      e.cycle === 1 && e.innings === 1 && e.hasSummary,
    )).toBe(true);
  });

  it("recovers a Redis-only cached AI summary into PostgreSQL permanently", async () => {
    await completeInnings1WithBigOverAndWicket();

    const keys = getInningsSummaryCacheKeys("sum1", 1, 1);
    const cachedPayload = {
      summary: {
        headline: "Recovered from Redis cache",
        overview: "India finished 16/1 from 1.0 over.",
        batting: "Rohit Sharma top scored.",
        bowling: "Mitchell Starc took a wicket.",
        turningPoints: null,
      },
      generatedAt: "2026-12-26T10:00:00.000Z",
    };
    await ctx.redis.set(keys.cacheKey, JSON.stringify(cachedPayload), "EX", 3600);

    const llmSpy = vi.fn();
    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(llmSpy),
    });

    const res = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ready");
    expect(res.body.cached).toBe(true);
    expect(res.body.persisted).toBe(true);
    expect(res.body.summary.headline).toBe("Recovered from Redis cache");
    expect(llmSpy).not.toHaveBeenCalled();

    // Confirm promoted permanently to PostgreSQL
    const persisted = await ctx.prisma.inningsSummary.findUnique({
      where: { matchId_cycle_innings: { matchId: "sum1", cycle: 1, innings: 1 } },
    });
    expect(persisted).not.toBeNull();
  });

  it("lists multiple cycles newest-first, generates older summary after cycle rollover, and isolates cross-cycle data", async () => {
    await completeCycle1AndStartCycle2();

    const llmCalls = vi.fn(async (req: LlmCompleteRequest) => {
      const m = (req.messages[1]?.content ?? "").match(/<innings_facts>(.*)<\/innings_facts>/s);
      const parsed = JSON.parse(m![1]!) as { innings: number; score: { runs: number } };
      return JSON.stringify({
        headline: `Innings ${parsed.innings} recap (${parsed.score.runs} runs)`,
        overview: `Team posted ${parsed.score.runs} runs.`,
        batting: "Solid batting display.",
        bowling: "Challenging bowling conditions.",
        turningPoints: null,
      });
    });

    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(llmCalls),
    });

    // Before generating any summaries: check history distinguishes completed_no_summary vs in_progress
    const histBefore = await request(app).get("/api/matches/sum1/innings-history");
    expect(histBefore.status).toBe(200);
    expect(histBefore.body.activeCycle).toBe(2);
    expect(histBefore.body.entries.map((e: { cycle: number; innings: number; status: string }) => [e.cycle, e.innings, e.status])).toEqual([
      [2, 1, "in_progress"],
      [1, 2, "completed_no_summary"],
      [1, 1, "completed_no_summary"],
    ]);

    // Generate cycle 1 innings 1 AFTER cycle 2 has already started!
    const c1Inn1 = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    expect(c1Inn1.status).toBe(200);
    expect(c1Inn1.body.persisted).toBe(true);
    expect(c1Inn1.body.summary.headline).toContain("Innings 1 recap (16 runs)");
    expect(c1Inn1.body.scorecard.runs).toBe(16);

    // Cycle 1 innings 2 has strictly its own 18 runs and chase outcome (no cycle 1 inn 1 or cycle 2 bleed)
    const c1Inn2 = await request(app).get("/api/matches/sum1/innings-summary?innings=2&cycle=1");
    expect(c1Inn2.body.summary.headline).toContain("Innings 2 recap (18 runs)");
    expect(c1Inn2.body.scorecard.runs).toBe(18);
    expect(c1Inn2.body.scorecard.chaseOutcome).toContain("Australia");

    // Cycle 2 innings 1 is still in progress (never receives cycle 1's summary!)
    const c2Inn1 = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=2");
    expect(c2Inn1.body.status).toBe("in_progress");
    expect(c2Inn1.body.summary).toBeNull();
    expect(c2Inn1.body.scorecard.runs).toBe(1);

    // History now reflects saved AI summaries for cycle 1 innings 1 & 2
    const histAfter = await request(app).get("/api/matches/sum1/innings-history");
    expect(histAfter.body.entries.map((e: { cycle: number; innings: number; status: string }) => [e.cycle, e.innings, e.status])).toEqual([
      [2, 1, "in_progress"],
      [1, 2, "completed_with_summary"],
      [1, 1, "completed_with_summary"],
    ]);
    expect(llmCalls).toHaveBeenCalledTimes(2);
  });

  it("falls back without persisting deterministic output when unconfigured, malformed, or rate-limited", async () => {
    await completeInnings1WithBigOverAndWicket();

    const offApp = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis, llmClient: null });
    const offRes = await request(offApp).get("/api/matches/sum1/innings-summary?innings=1");
    expect(offRes.status).toBe(200);
    expect(offRes.body.status).toBe("fallback");
    expect(offRes.body.reason).toBe("unconfigured");
    expect(offRes.body.persisted).toBe(false);
    expect(await ctx.prisma.inningsSummary.count()).toBe(0);

    const badLlm = vi.fn().mockResolvedValue("not valid json");
    const badApp = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(badLlm),
    });
    const bad1 = await request(badApp).get("/api/matches/sum1/innings-summary?innings=1");
    const bad2 = await request(badApp).get("/api/matches/sum1/innings-summary?innings=1");
    expect(bad1.body.status).toBe("fallback");
    expect(bad2.body.status).toBe("fallback");
    expect(badLlm).toHaveBeenCalledTimes(1);
    expect(await ctx.prisma.inningsSummary.count()).toBe(0);

    const keys = getInningsSummaryCacheKeys("sum1", 1, 1);
    await ctx.redis.del(keys.failKey);
    const utcDay = new Date().toISOString().slice(0, 10);
    await ctx.redis.set(`rl:llm:daily:${utcDay}`, "450", "EX", 300);

    const quotaLlm = vi.fn().mockResolvedValue("{}");
    const quotaApp = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      llmClient: makeFakeLlm(quotaLlm),
    });
    const rlRes = await request(quotaApp).get("/api/matches/sum1/innings-summary?innings=1");
    expect(rlRes.body.status).toBe("fallback");
    expect(rlRes.body.reason).toBe("rate_limited");
    expect(quotaLlm).not.toHaveBeenCalled();
    expect(await ctx.prisma.inningsSummary.count()).toBe(0);
  });

  it("enforces IP rate limit on innings-history/summary and admin rate limit on simulate", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis, llmClient: null });

    // Saturate IP summary rate limit key (limit = 60/60s)
    await ctx.redis.set("rl:summary:ip:::ffff:127.0.0.1", "60", "EX", 60);
    await ctx.redis.set("rl:summary:ip:127.0.0.1", "60", "EX", 60);

    const hist429 = await request(app).get("/api/matches/sum1/innings-history");
    expect(hist429.status).toBe(429);
    expect(Number(hist429.headers["retry-after"])).toBeGreaterThan(0);

    const sum429 = await request(app).get("/api/matches/sum1/innings-summary?innings=1");
    expect(sum429.status).toBe(429);
    expect(Number(sum429.headers["retry-after"])).toBeGreaterThan(0);

    // Create admin user & saturate simulate rate limit (limit = 60/60s)
    const signup = await request(app).post("/api/auth/signup").send({
      email: "sim-admin@example.com",
      password: "StrongPassword123!",
      name: "Sim Admin",
    });
    expect(signup.status).toBe(201);
    const adminId = signup.body.user.id as string;
    await ctx.prisma.user.update({ where: { id: adminId }, data: { role: "ADMIN" } });
    await ctx.redis.set(`rl:simulate:user:${adminId}`, "60", "EX", 60);

    const sim429 = await request(app)
      .post("/api/matches/sum1/simulate")
      .set("Authorization", `Bearer ${signup.body.token}`)
      .send({});
    expect(sim429.status).toBe(429);
    expect(Number(sim429.headers["retry-after"])).toBeGreaterThan(0);
  });
});
