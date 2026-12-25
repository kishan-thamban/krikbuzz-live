import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  appendNextBall,
  DismissalType,
  getMatchWithScore,
  listMatchesWithScores,
  MatchStatus,
  OutboxStatus,
  UserRole,
} from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createTestContext, type TestContext } from "./clients.js";

describe("match APIs, scoring, sequencing, and rollback", () => {
  let ctx: TestContext;
  let adminToken: string;
  let fanToken: string;

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.user.deleteMany({});
    await ctx.redis.flushdb();

    await ctx.prisma.match.create({
      data: {
        id: "demo",
        name: "IND vs AUS — Live Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        externalId: "demo",
        oversLimit: 1,
        nextSeq: 1,
        cycle: 1,
      },
    });

    const jwtHelpers = createJwtHelpers(ctx.env);
    const admin = await ctx.prisma.user.create({
      data: {
        email: "admin@test.local",
        name: "Admin",
        passwordHash: await hashPassword("AdminPassword123!"),
        role: UserRole.ADMIN,
      },
    });
    const fan = await ctx.prisma.user.create({
      data: {
        email: "fan@test.local",
        name: "Fan",
        passwordHash: await hashPassword("FanPassword123!"),
        role: UserRole.FAN,
      },
    });

    adminToken = jwtHelpers.signAccessToken({ sub: admin.id, role: "admin", tokenVersion: 0 });
    fanToken = jwtHelpers.signAccessToken({ sub: fan.id, role: "fan", tokenVersion: 0 });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("serves GET /api/matches, GET /api/matches/:id, and validates errors", async () => {
    const app = createApp(ctx);

    const listRes = await request(app).get("/api/matches");
    expect(listRes.status).toBe(200);
    expect(listRes.body.matches).toHaveLength(1);
    expect(listRes.body.matches[0]).toMatchObject({
      id: "demo",
      status: "live",
      innings1: { runs: 0, wickets: 0, overs: "0.0", runRate: 0 },
    });

    const detailRes = await request(app).get("/api/matches/demo");
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.match.id).toBe("demo");

    const missing = await request(app).get("/api/matches/no-such-match");
    expect(missing.status).toBe(404);
  });

  it("enforces ADMIN role on POST /api/matches/:id/simulate and persists Ball + OutboxEvent", async () => {
    const app = createApp(ctx);

    // Unauthenticated -> 401
    expect((await request(app).post("/api/matches/demo/simulate")).status).toBe(401);

    // FAN -> 403
    expect(
      (
        await request(app)
          .post("/api/matches/demo/simulate")
          .set("Authorization", `Bearer ${fanToken}`)
      ).status,
    ).toBe(403);

    // ADMIN simulates a wide with non-striker run-out
    const res = await request(app)
      .post("/api/matches/demo/simulate")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        wideRuns: 1,
        wicket: true,
        dismissalType: DismissalType.RUN_OUT,
        dismissedBatter: "Yashasvi Jaiswal",
      });

    expect(res.status).toBe(201);
    expect(res.body.ball).toMatchObject({
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ball: 1,
      wideRuns: 1,
      extras: 1,
      totalRuns: 1,
      legalBall: false,
      wicket: true,
      dismissalType: "RUN_OUT",
      dismissedBatter: "Yashasvi Jaiswal",
    });
    expect(res.body.scoreboard.innings1).toMatchObject({
      runs: 1,
      wickets: 1,
      legalBalls: 0,
      overs: "0.0",
    });

    // Web Push is disabled by default -> only BALL_COMMITTED is created (no WICKET_PUSH).
    const outbox = await ctx.prisma.outboxEvent.findMany({
      where: { matchId: "demo" },
      orderBy: { eventType: "asc" },
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      eventType: "BALL_COMMITTED",
      seq: 1,
      status: OutboxStatus.PENDING,
    });

    // When Web Push is explicitly enabled -> wicket creates both BALL_COMMITTED and WICKET_PUSH atomically.
    const pushEnabledCtx = createTestContext({
      WEB_PUSH_ENABLED: "true",
      VAPID_PUBLIC_KEY: "test-pub",
      VAPID_PRIVATE_KEY: "test-priv",
      VAPID_SUBJECT: "mailto:test@krikbuzz.example",
    });
    try {
      const pushApp = createApp(pushEnabledCtx);
      const pushRes = await request(pushApp)
        .post("/api/matches/demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          runs: 0,
          wicket: true,
          dismissalType: "BOWLED",
          dismissedBatter: "Rohit Sharma",
        });
      expect(pushRes.status).toBe(201);
      const pushOutbox = await ctx.prisma.outboxEvent.findMany({
        where: { matchId: "demo", eventType: "WICKET_PUSH" },
      });
      expect(pushOutbox).toHaveLength(1);
      expect(pushOutbox[0]).toMatchObject({
        eventType: "WICKET_PUSH",
        seq: null,
        status: OutboxStatus.PENDING,
      });
    } finally {
      await pushEnabledCtx.cleanup();
    }
  });

  it("returns balls strictly after since in ascending seq order", async () => {
    const app = createApp(ctx);

    for (let i = 0; i < 4; i++) {
      const res = await request(app)
        .post("/api/matches/demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ runs: i });
      expect(res.status).toBe(201);
    }

    const all = await request(app).get("/api/matches/demo/balls");
    expect(all.status).toBe(200);
    expect(all.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2, 3, 4]);

    const after2 = await request(app).get("/api/matches/demo/balls?since=2");
    expect(after2.status).toBe(200);
    expect(after2.body.balls.map((b: { seq: number }) => b.seq)).toEqual([3, 4]);

    const after4 = await request(app).get("/api/matches/demo/balls?since=4");
    expect(after4.status).toBe(200);
    expect(after4.body.balls).toEqual([]);

    const badSince = await request(app).get("/api/matches/demo/balls?since=-1");
    expect(badSince.status).toBe(400);

    const missing = await request(app).get("/api/matches/missing/balls?since=0");
    expect(missing.status).toBe(404);
  });

  it("handles 15 concurrent simulate requests with unique contiguous seqs", async () => {
    const app = createApp(ctx);

    const responses = await Promise.all(
      Array.from({ length: 15 }, () =>
        request(app)
          .post("/api/matches/demo/simulate")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ runs: 1 }),
      ),
    );

    for (const r of responses) {
      expect(r.status).toBe(201);
    }

    const seqs = responses
      .map((r) => r.body.ball.seq as number)
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));

    const outboxCount = await ctx.prisma.outboxEvent.count({
      where: { matchId: "demo" },
    });
    expect(outboxCount).toBe(15);
  });

  it("rolls back completely without consuming seq when delivery validation fails", async () => {
    await expect(
      appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: {
          runs: 1,
          wideRuns: 1, // Invalid combination: wide + batter runs
          noBallRuns: 0,
          byeRuns: 0,
          legByeRuns: 0,
          penaltyRuns: 0,
          wicket: false,
          dismissalType: null,
          dismissedBatter: null,
        },
      }),
    ).rejects.toThrow(/Invalid simulated delivery/);

    expect(await ctx.prisma.ball.count({ where: { matchId: "demo" } })).toBe(0);
    expect(await ctx.prisma.outboxEvent.count({ where: { matchId: "demo" } })).toBe(0);

    const match = await ctx.prisma.match.findUnique({ where: { id: "demo" } });
    expect(match?.nextSeq).toBe(1);
  });

  it("loops demo match cycle while preserving history and strictly monotonic seq", async () => {
    // 1-over demo match: 6 fair singles in inn 1 (target 7), then 2 balls (6 + 1) in inn 2
    const drafts = [
      ...Array.from({ length: 6 }, () => ({ runs: 1 })),
      { runs: 6 },
      { runs: 1 },
      { runs: 4 }, // Starts cycle 2, seq 9!
    ];

    let lastSeq = 0;
    let cycle2BallSeq = 0;
    for (const d of drafts) {
      const result = await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: {
          runs: d.runs,
          wideRuns: 0,
          noBallRuns: 0,
          byeRuns: 0,
          legByeRuns: 0,
          penaltyRuns: 0,
          wicket: false,
          dismissalType: null,
          dismissedBatter: null,
        },
      });
      expect(result.ball.seq).toBe(lastSeq + 1);
      lastSeq = result.ball.seq;
      if (result.ball.cycle === 2) {
        cycle2BallSeq = result.ball.seq;
      }
    }

    expect(cycle2BallSeq).toBe(9);
    const allBalls = await ctx.prisma.ball.findMany({
      where: { matchId: "demo" },
      orderBy: { seq: "asc" },
    });
    expect(allBalls).toHaveLength(9);
    expect(allBalls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Current-cycle filter returns only cycle 2 (not historical cycle 1 balls).
    const app = createApp(ctx);
    const cycle2Only = await request(app).get("/api/matches/demo/balls?since=0&cycle=2");
    expect(cycle2Only.status).toBe(200);
    expect(cycle2Only.body.balls.map((b: { seq: number }) => b.seq)).toEqual([9]);
    expect(cycle2Only.body.hasMore).toBe(false);
    expect(cycle2Only.body.nextSince).toBe(9);

    // Cycle 1 filter returns only historical cycle 1 balls.
    const cycle1Only = await request(app).get("/api/matches/demo/balls?since=0&cycle=1");
    expect(cycle1Only.status).toBe(200);
    expect(cycle1Only.body.balls.map((b: { seq: number }) => b.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(cycle1Only.body.hasMore).toBe(false);
    expect(cycle1Only.body.nextSince).toBe(8);
  });

  it("supports bounded cursor pagination and rejects invalid limit/cycle cursors", async () => {
    const app = createApp(ctx);
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post("/api/matches/demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ runs: i % 4 });
      expect(res.status).toBe(201);
    }

    const page1 = await request(app).get("/api/matches/demo/balls?since=0&limit=2");
    expect(page1.status).toBe(200);
    expect(page1.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2]);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.nextSince).toBe(2);

    const page2 = await request(app).get(
      `/api/matches/demo/balls?since=${page1.body.nextSince}&limit=2`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.balls.map((b: { seq: number }) => b.seq)).toEqual([3, 4]);
    expect(page2.body.hasMore).toBe(true);
    expect(page2.body.nextSince).toBe(4);

    const page3 = await request(app).get(
      `/api/matches/demo/balls?since=${page2.body.nextSince}&limit=2`,
    );
    expect(page3.status).toBe(200);
    expect(page3.body.balls.map((b: { seq: number }) => b.seq)).toEqual([5]);
    expect(page3.body.hasMore).toBe(false);
    expect(page3.body.nextSince).toBe(5);

    const empty = await request(app).get("/api/matches/demo/balls?since=5&limit=2");
    expect(empty.status).toBe(200);
    expect(empty.body.balls).toEqual([]);
    expect(empty.body.hasMore).toBe(false);
    expect(empty.body.nextSince).toBe(5);

    // Invalid pagination/cycle query params
    expect((await request(app).get("/api/matches/demo/balls?limit=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/demo/balls?limit=501")).status).toBe(400);
    expect((await request(app).get("/api/matches/demo/balls?limit=abc")).status).toBe(400);
    expect((await request(app).get("/api/matches/demo/balls?cycle=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/demo/balls?cycle=abc")).status).toBe(400);
  });

  it("batches listMatchesWithScores into at most 2 queries with exact scoreboard parity", async () => {
    const matchFindSpy = vi.spyOn(ctx.prisma.match, "findMany");
    const ballFindSpy = vi.spyOn(ctx.prisma.ball, "findMany");

    // 1) Zero matches -> 1 query only (ball query skipped)
    await ctx.prisma.match.deleteMany({});
    expect(await listMatchesWithScores(ctx.prisma)).toEqual([]);
    expect(matchFindSpy).toHaveBeenCalledTimes(1);
    expect(ballFindSpy).toHaveBeenCalledTimes(0);

    // 2) Single match with no active-cycle balls (nextSeq = 1) -> 1 query only
    matchFindSpy.mockClear();
    ballFindSpy.mockClear();
    await ctx.prisma.match.create({
      data: {
        id: "solo",
        name: "Solo Upcoming",
        teamA: "India",
        teamB: "New Zealand",
        status: MatchStatus.UPCOMING,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    const soloViews = await listMatchesWithScores(ctx.prisma);
    expect(matchFindSpy).toHaveBeenCalledTimes(1);
    expect(ballFindSpy).toHaveBeenCalledTimes(0);
    expect(soloViews).toHaveLength(1);
    expect(soloViews[0]).toEqual(await getMatchWithScore(ctx.prisma, "solo"));

    // 3) Multiple matches (upcoming, live multi-cycle, live empty-cycle, completed) -> exactly 2 queries
    await ctx.prisma.match.createMany({
      data: [
        {
          id: "live-multi",
          name: "Live Multi-Cycle",
          teamA: "India",
          teamB: "Australia",
          status: MatchStatus.LIVE,
          oversLimit: 1,
          nextSeq: 1,
          cycle: 1,
        },
        {
          id: "live-empty",
          name: "Live No Balls",
          teamA: "Pakistan",
          teamB: "Sri Lanka",
          status: MatchStatus.LIVE,
          oversLimit: 5,
          nextSeq: 1,
          cycle: 1,
        },
        {
          id: "done-match",
          name: "Completed Match",
          teamA: "England",
          teamB: "South Africa",
          status: MatchStatus.COMPLETED,
          oversLimit: 1,
          nextSeq: 1,
          cycle: 1,
        },
      ],
    });

    // Advance live-multi into cycle 2 so historical cycle 1 balls exist alongside active cycle 2 balls.
    await appendNextBall(ctx.prisma, {
      matchId: "live-multi",
      autoLoop: true,
      draft: {
        runs: 6,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });
    await ctx.prisma.match.update({
      where: { id: "live-multi" },
      data: { cycle: 2 },
    });
    await appendNextBall(ctx.prisma, {
      matchId: "live-multi",
      autoLoop: true,
      draft: {
        runs: 2,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });

    // Record 1 delivery on done-match and mark completed.
    await appendNextBall(ctx.prisma, {
      matchId: "done-match",
      autoLoop: false,
      draft: {
        runs: 4,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });
    await ctx.prisma.match.update({
      where: { id: "done-match" },
      data: { status: MatchStatus.COMPLETED },
    });

    matchFindSpy.mockClear();
    ballFindSpy.mockClear();
    const batched = await listMatchesWithScores(ctx.prisma);

    // Exactly 1 match query + 1 batched ball query regardless of 4 matches.
    expect(matchFindSpy).toHaveBeenCalledTimes(1);
    expect(ballFindSpy).toHaveBeenCalledTimes(1);
    expect(batched).toHaveLength(4);

    // Verify ordering matches status ASC, createdAt ASC and every match matches getMatchWithScore exactly.
    for (const view of batched) {
      const single = await getMatchWithScore(ctx.prisma, view.id);
      expect(view).toEqual(single);
    }

    // Verify active-cycle isolation: cycle 1's 6 runs must NOT leak into live-multi's cycle 2 score (2 runs).
    const multiView = batched.find((m) => m.id === "live-multi");
    expect(multiView?.cycle).toBe(2);
    expect(multiView?.innings1.runs).toBe(2);
    expect(multiView?.innings1.totalDeliveries).toBe(1);

    const emptyLiveView = batched.find((m) => m.id === "live-empty");
    expect(emptyLiveView?.innings1.runs).toBe(0);
    expect(emptyLiveView?.innings1.totalDeliveries).toBe(0);

    const doneView = batched.find((m) => m.id === "done-match");
    expect(doneView?.status).toBe("completed");
    expect(doneView?.innings1.runs).toBe(4);

    matchFindSpy.mockRestore();
    ballFindSpy.mockRestore();
  });
});
