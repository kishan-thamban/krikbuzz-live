import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { appendNextBall, DismissalType, MatchStatus } from "@krikbuzz/db";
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

describe("AI-powered innings summary (GET /api/matches/:id/innings-summary)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await ctx.redis.flushdb();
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
    // 1-over innings: 4, 6, 4, 0, W (bowled), 2 = 16/1 in 1.0 ov (big over + wicket!)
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

  it("validates query params and handles unknown matches with 404", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis, llmClient: null });
    expect((await request(app).get("/api/matches/sum1/innings-summary")).status).toBe(400);
    expect((await request(app).get("/api/matches/sum1/innings-summary?innings=3")).status).toBe(400);
    expect((await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/unknown/innings-summary?innings=1")).status).toBe(404);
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

    // 2 legal balls in a 1-over innings -> still in progress
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 4 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: false, draft: draft({ runs: 1 }) });

    const progRes = await request(app).get("/api/matches/sum1/innings-summary?innings=1");
    expect(progRes.status).toBe(200);
    expect(progRes.body.status).toBe("in_progress");
    expect(progRes.body.reason).toBe("not_completed");
    expect(progRes.body.highlights.totalFours).toBe(1);
    expect(llmSpy).not.toHaveBeenCalled();
  });

  it("generates grounded AI recap for completed innings, caches it, and deduplicates concurrent requests", async () => {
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

    // Fire 3 concurrent requests -> singleflight MUST make exactly 1 LLM call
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
    expect(r1.body.cycle).toBe(1);
    expect(r1.body.innings).toBe(1);
    expect(r1.body.summary.headline).toContain("16/1");

    // Verify grounded facts passed to Gemini contain exact computed stats
    expect(capturedFacts).toBeDefined();
    expect(capturedFacts!.score.runs).toBe(16);
    expect(capturedFacts!.score.wickets).toBe(1);
    expect(capturedFacts!.fours).toBe(2);
    expect(capturedFacts!.sixes).toBe(1);
    expect(capturedFacts!.topPartnerships[0]?.runs).toBe(14);
    expect(capturedFacts!.turningPoints.some((t) => t.type === "big_over")).toBe(true);
    expect(capturedFacts!.turningPoints.some((t) => t.type === "wicket")).toBe(true);

    // Subsequent sequential call hits Redis cache with zero additional LLM calls
    const r4 = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    expect(r4.status).toBe(200);
    expect(r4.body.cached).toBe(true);
    expect(r4.body.source).toBe("ai");
    expect(llmCalls).toHaveBeenCalledTimes(1);

    // Requesting innings 2 does NOT leak innings 1's cached summary
    const inn2 = await request(app).get("/api/matches/sum1/innings-summary?innings=2&cycle=1");
    expect(inn2.status).toBe(200);
    expect(inn2.body.innings).toBe(2);
    expect(inn2.body.summary).toBeNull();
    expect(inn2.body.status).toBe("insufficient_data");
  });

  it("falls back to deterministic highlights when unconfigured, malformed, or rate-limited, and cools down failures", async () => {
    await completeInnings1WithBigOverAndWicket();

    // 1) Unconfigured LLM
    const offApp = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis, llmClient: null });
    const offRes = await request(offApp).get("/api/matches/sum1/innings-summary?innings=1");
    expect(offRes.status).toBe(200);
    expect(offRes.body.status).toBe("fallback");
    expect(offRes.body.reason).toBe("unconfigured");
    expect(offRes.body.highlights.totalBoundaries).toBe(3);

    // 2) Malformed JSON -> fallback + cooldown stops hammering Gemini on immediate retry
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
    expect(bad1.body.reason).toBe("unavailable");
    expect(bad2.body.status).toBe("fallback");
    expect(badLlm).toHaveBeenCalledTimes(1);

    // Clear cooldown and verify shared LLM quota exhaustion falls back with rate_limited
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
    expect(rlRes.status).toBe(200);
    expect(rlRes.body.status).toBe("fallback");
    expect(rlRes.body.reason).toBe("rate_limited");
    expect(quotaLlm).not.toHaveBeenCalled();
  });

  it("handles cycle separation cleanly when a match advances to cycle 2", async () => {
    await completeInnings1WithBigOverAndWicket();
    // Complete innings 2 with a chase victory (autoLoop: true starts cycle 2)
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "sum1", autoLoop: true, draft: draft({ runs: 6 }) });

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

    const c1Inn1 = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=1");
    const c1Inn2 = await request(app).get("/api/matches/sum1/innings-summary?innings=2&cycle=1");
    const c2Inn1 = await request(app).get("/api/matches/sum1/innings-summary?innings=1&cycle=2");

    expect(c1Inn1.body.summary.headline).toContain("Innings 1 recap (16 runs)");
    expect(c1Inn2.body.summary.headline).toContain("Innings 2 recap (18 runs)");
    expect(c2Inn1.body.status).toBe("insufficient_data");
    expect(c2Inn1.body.summary).toBeNull();
    expect(llmCalls).toHaveBeenCalledTimes(2);
  });
});
