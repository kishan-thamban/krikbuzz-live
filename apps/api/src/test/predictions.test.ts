import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import {
  appendNextBall,
  MatchStatus,
  OutboxStatus,
  reconcileUnsettledOvers,
  UserRole,
} from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createTestContext, type TestContext } from "./clients.js";

function makeDraft(
  overrides: Partial<{
    runs: number;
    wideRuns: number;
    noBallRuns: number;
    byeRuns: number;
    legByeRuns: number;
    penaltyRuns: number;
    wicket: boolean;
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

describe("predictions, over locking, settlement, and leaderboard", () => {
  let ctx: TestContext;
  let adminToken: string;
  let fanAToken: string;
  let fanBToken: string;
  let fanCToken: string;
  let fanAId: string;
  let fanBId: string;
  let fanCId: string;

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.prediction.deleteMany({});
    await ctx.prisma.chatMessage.deleteMany({});
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.user.deleteMany({});
    await ctx.redis.flushdb();

    await ctx.prisma.match.create({
      data: {
        id: "demo",
        name: "IND vs AUS",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        externalId: "demo",
        oversLimit: 2,
        nextSeq: 1,
        cycle: 1,
      },
    });

    const jwtHelpers = createJwtHelpers(ctx.env);
    const pw = await hashPassword("Password123!");

    const admin = await ctx.prisma.user.create({
      data: { email: "admin@pred.local", name: "Admin", passwordHash: pw, role: UserRole.ADMIN },
    });
    const fanA = await ctx.prisma.user.create({
      data: { email: "alice@pred.local", name: "Alice", passwordHash: pw, role: UserRole.FAN },
    });
    const fanB = await ctx.prisma.user.create({
      data: { email: "bob@pred.local", name: "Bob", passwordHash: pw, role: UserRole.FAN },
    });
    const fanC = await ctx.prisma.user.create({
      data: { email: "charlie@pred.local", name: "Charlie", passwordHash: pw, role: UserRole.FAN },
    });

    fanAId = fanA.id;
    fanBId = fanB.id;
    fanCId = fanC.id;

    adminToken = jwtHelpers.signAccessToken({ sub: admin.id, role: "admin", tokenVersion: 0 });
    fanAToken = jwtHelpers.signAccessToken({ sub: fanA.id, role: "fan", tokenVersion: 0 });
    fanBToken = jwtHelpers.signAccessToken({ sub: fanB.id, role: "fan", tokenVersion: 0 });
    fanCToken = jwtHelpers.signAccessToken({ sub: fanC.id, role: "fan", tokenVersion: 0 });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("enforces FAN authentication, validation, match existence, and over bounds", async () => {
    const app = createApp(ctx);

    // Unauthenticated -> 401
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(401);

    // ADMIN -> 403 (FAN only)
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(403);

    // Invalid bucket -> 400
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 0, bucket: "0-4" })
      ).status,
    ).toBe(400);

    // Unknown match -> 404
    expect(
      (
        await request(app)
          .post("/api/matches/unknown/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(404);

    // Over beyond match oversLimit (2) -> 400
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 2, bucket: "6-10" })
      ).status,
    ).toBe(400);

    // Valid prediction -> 201
    const ok = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 0, bucket: "6-10" });
    expect(ok.status).toBe(201);
    expect(ok.body.prediction).toMatchObject({
      userId: fanAId,
      matchId: "demo",
      cycle: 1,
      innings: 1,
      over: 0,
      bucket: "6-10",
      points: 0,
      settledAt: null,
    });
  });

  it("prevents duplicate and concurrent submissions at the database level", async () => {
    const app = createApp(ctx);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" }),
      ),
    );

    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(5);

    expect(
      await ctx.prisma.prediction.count({
        where: { userId: fanAId, matchId: "demo", innings: 1, over: 0 },
      }),
    ).toBe(1);
  });

  it("locks predictions the moment the first delivery (even illegal) of an over starts", async () => {
    const app = createApp(ctx);

    // Start over 0 with a WIDE (illegal ball)
    await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: makeDraft({ wideRuns: 1 }),
    });

    // Late prediction for over 0 MUST be rejected (409)
    const late = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 0, bucket: "0-5" });
    expect(late.status).toBe(409);

    // Prediction for upcoming over 1 is still allowed (201)
    const upcoming = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 1, bucket: "6-10" });
    expect(upcoming.status).toBe(201);
  });

  it("coordinates prediction submission and first ball insertion via the same Match row lock", async () => {
    const app = createApp(ctx);

    // Race prediction for over 0 against the first delivery of over 0
    const [predRes, ballRes] = await Promise.all([
      request(app)
        .post("/api/matches/demo/predictions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send({ innings: 1, over: 0, bucket: "0-5" }),
      appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: makeDraft({ runs: 1 }),
      }),
    ]);

    expect(ballRes.ball.over).toBe(0);
    // Either prediction won the lock BEFORE ball 1 (201), or lost and was rejected (409)
    expect([201, 409]).toContain(predRes.status);
    const predCount = await ctx.prisma.prediction.count({ where: { matchId: "demo" } });
    expect(predCount).toBe(predRes.status === 201 ? 1 : 0);
  });

  it("settles only on 6 legal balls (including extras in actualRuns) and scores 10 / 3 / 0", async () => {
    const app = createApp(ctx);

    // All 3 fans predict over 0 before it starts
    await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 0, bucket: "6-10" }); // exact -> 10
    await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 0, bucket: "0-5" }); // adjacent -> 3
    await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanCToken}`)
      .send({ innings: 1, over: 0, bucket: "11+" }); // Wait: 8 is in 6-10, so 11+ is adjacent (3) too!

    // Over 0 deliveries: 2 wides + 4 legal balls = 6 TOTAL balls, but ONLY 4 legal!
    const firstSixDeliveries = [
      makeDraft({ wideRuns: 1 }), // total 1 (illegal)
      makeDraft({ noBallRuns: 1, runs: 1 }), // total 2 (illegal)
      makeDraft({ runs: 1 }), // total 1 (legal 1)
      makeDraft({ runs: 1 }), // total 1 (legal 2)
      makeDraft({ runs: 0 }), // total 0 (legal 3)
      makeDraft({ runs: 2 }), // total 2 (legal 4)
    ];

    for (const draft of firstSixDeliveries) {
      await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, draft });
    }

    // MUST NOT have settled yet (only 4 legal balls!)
    const unsettledCount = await ctx.prisma.prediction.count({
      where: { matchId: "demo", settledAt: null },
    });
    expect(unsettledCount).toBe(3);

    // Legal ball 5 (0 runs) -> still not complete
    await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: makeDraft({ runs: 0 }),
    });
    expect(
      await ctx.prisma.prediction.count({
        where: { matchId: "demo", settledAt: null },
      }),
    ).toBe(3);

    // Legal ball 6 (1 bye) -> total runs in over = 1+2+1+1+0+2+0+1 = 8 ("6-10")!
    await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: makeDraft({ byeRuns: 1 }),
    });

    const settled = await ctx.prisma.prediction.findMany({
      where: { matchId: "demo" },
      orderBy: { userId: "asc" },
    });
    expect(settled.every((p) => p.settledAt !== null)).toBe(true);
    expect(settled.every((p) => p.actualRuns === 8)).toBe(true);
    expect(settled.every((p) => p.actualBucket === "SIX_TO_TEN")).toBe(true);

    // Outbox emitted a non-ball leaderboard update event
    const lbOutbox = await ctx.prisma.outboxEvent.findMany({
      where: { matchId: "demo", eventType: "PREDICTIONS_SETTLED" },
    });
    expect(lbOutbox).toHaveLength(1);
    expect(lbOutbox[0]?.seq).toBeNull();
    expect(lbOutbox[0]?.status).toBe(OutboxStatus.PENDING);

    // Concurrent settlement reconciliation is strictly idempotent (settled once!)
    const [r1, r2] = await Promise.all([
      reconcileUnsettledOvers(ctx.prisma, "demo"),
      reconcileUnsettledOvers(ctx.prisma, "demo"),
    ]);
    expect(r1.predictionsSettled).toBe(0);
    expect(r2.predictionsSettled).toBe(0);

    // Leaderboard check: Alice = 10 (rank 1), Bob = 3 (rank 2), Charlie = 3 (rank 2, deterministic alpha order)
    const lb = await request(app).get("/api/matches/demo/leaderboard");
    expect(lb.status).toBe(200);
    expect(lb.body.leaderboard).toEqual([
      { rank: 1, userId: fanAId, name: "Alice", points: 10, predictionsCount: 1, exactHits: 1 },
      { rank: 2, userId: fanBId, name: "Bob", points: 3, predictionsCount: 1, exactHits: 0 },
      { rank: 2, userId: fanCId, name: "Charlie", points: 3, predictionsCount: 1, exactHits: 0 },
    ]);

    // Now test 0-point opposite bucket on over 1 (actual runs = 0 -> "0-5", Charlie predicts "11+" -> 0 pts)
    await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanCToken}`)
      .send({ innings: 1, over: 1, bucket: "11+" });

    for (let i = 0; i < 6; i++) {
      await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: makeDraft({ runs: 0 }),
      });
    }

    // Direct assertion on 0-point opposite-bucket settlement row
    const charlieOver1 = await ctx.prisma.prediction.findUnique({
      where: {
        userId_matchId_cycle_innings_over: {
          userId: fanCId,
          matchId: "demo",
          cycle: 1,
          innings: 1,
          over: 1,
        },
      },
    });
    expect(charlieOver1).toMatchObject({
      actualRuns: 0,
      actualBucket: "ZERO_TO_FIVE",
      points: 0,
    });
    expect(charlieOver1?.settledAt).not.toBeNull();

    const lb2 = await request(app).get("/api/matches/demo/leaderboard?cycle=1");
    expect(lb2.status).toBe(200);
    expect(lb2.body.leaderboard[2]).toMatchObject({
      userId: fanCId,
      points: 3,
      predictionsCount: 2,
    });
  });

  it("accepts only the next eligible unstarted over across innings, completion, and cycle changes", async () => {
    const app = createApp(ctx);

    // At 0.0 (no balls yet): ONLY (1, 0) is eligible
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 1, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 2, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(201);

    // Start over 0 (1 ball) -> ONLY (1, 1) is eligible
    await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: makeDraft({ runs: 1 }),
    });
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanBToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanBToken}`)
          .send({ innings: 2, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanBToken}`)
          .send({ innings: 1, over: 1, bucket: "6-10" })
      ).status,
    ).toBe(201);

    // Finish over 0 (5 more legal balls) and start over 1 (final over of innings 1, oversLimit=2)
    for (let i = 0; i < 6; i++) {
      await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: makeDraft({ runs: 1 }),
      });
    }
    // During final over of innings 1: NO over left in innings 1, and innings 2 hasn't started yet
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanCToken}`)
          .send({ innings: 1, over: 1, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanCToken}`)
          .send({ innings: 2, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(409);

    // Finish innings 1 (5 more legal balls) -> now innings 2 over 0 is eligible!
    for (let i = 0; i < 5; i++) {
      await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: makeDraft({ runs: 1 }),
      });
    }
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanCToken}`)
          .send({ innings: 2, over: 1, bucket: "0-5" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanCToken}`)
          .send({ innings: 2, over: 0, bucket: "6-10" })
      ).status,
    ).toBe(201);

    // Chase target in innings 2 (12 runs + 1 = 13) -> autoLoop=false completes match
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: false, draft: makeDraft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: false, draft: makeDraft({ runs: 6 }) });
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: false, draft: makeDraft({ runs: 1 }) });

    // Match completed -> all predictions rejected
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 2, over: 1, bucket: "0-5" })
      ).status,
    ).toBe(409);

    // Roll into cycle 2 with autoLoop=true (starts cycle 2, innings 1, over 0)
    const c2Ball1 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: makeDraft({ runs: 2 }),
    });
    expect(c2Ball1.ball.cycle).toBe(2);

    // In cycle 2 after ball 1: (1, 0) locked, (1, 1) eligible even though fanB predicted (1, 1) in cycle 1!
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanBToken}`)
          .send({ innings: 1, over: 0, bucket: "0-5" })
      ).status,
    ).toBe(409);
    const c2Pred = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 1, bucket: "11+" });
    expect(c2Pred.status).toBe(201);
    expect(c2Pred.body.prediction.cycle).toBe(2);
  });

  it("serializes concurrent HTTP prediction and HTTP simulate requests on the Match row lock", async () => {
    const app = createApp(ctx);

    const [predRes, simRes] = await Promise.all([
      request(app)
        .post("/api/matches/demo/predictions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send({ innings: 1, over: 0, bucket: "0-5" }),
      request(app)
        .post("/api/matches/demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ runs: 1 }),
    ]);

    expect(simRes.status).toBe(201);
    expect([201, 409]).toContain(predRes.status);
    expect(await ctx.prisma.prediction.count({ where: { matchId: "demo" } })).toBe(
      predRes.status === 201 ? 1 : 0,
    );
  });

  it("recovers unsettled predictions on completed overs via reconcileUnsettledOvers", async () => {
    // Complete over 0 first, then insert an unsettled prediction simulating crash before settlement
    for (let i = 0; i < 6; i++) {
      await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        draft: makeDraft({ runs: 2 }), // total 12 -> "11+"
      });
    }

    await ctx.prisma.prediction.create({
      data: {
        userId: fanAId,
        matchId: "demo",
        cycle: 1,
        innings: 1,
        over: 0,
        bucket: "ELEVEN_PLUS",
        points: 0,
        settledAt: null,
      },
    });

    const recovered = await reconcileUnsettledOvers(ctx.prisma, "demo");
    expect(recovered).toEqual({
      oversSettled: 1,
      predictionsSettled: 1,
      failedGroups: 0,
    });

    const pred = await ctx.prisma.prediction.findFirst({ where: { userId: fanAId } });
    expect(pred?.points).toBe(10);
    expect(pred?.actualRuns).toBe(12);
    expect(pred?.settledAt).not.toBeNull();
  });

  it("accumulates leaderboard points across cycles by default and supports ?cycle= filtering", async () => {
    const app = createApp(ctx);

    await ctx.prisma.prediction.createMany({
      data: [
        {
          userId: fanAId,
          matchId: "demo",
          cycle: 1,
          innings: 1,
          over: 0,
          bucket: "ZERO_TO_FIVE",
          points: 10,
          actualRuns: 3,
          actualBucket: "ZERO_TO_FIVE",
          settledAt: new Date(),
        },
        {
          userId: fanAId,
          matchId: "demo",
          cycle: 2,
          innings: 1,
          over: 0,
          bucket: "SIX_TO_TEN",
          points: 3,
          actualRuns: 2,
          actualBucket: "ZERO_TO_FIVE",
          settledAt: new Date(),
        },
      ],
    });

    const allCycles = await request(app).get("/api/matches/demo/leaderboard");
    expect(allCycles.status).toBe(200);
    expect(allCycles.body.cycle).toBeNull();
    expect(allCycles.body.leaderboard[0]).toMatchObject({
      userId: fanAId,
      points: 13,
      predictionsCount: 2,
      exactHits: 1,
    });

    const cycle2Only = await request(app).get("/api/matches/demo/leaderboard?cycle=2");
    expect(cycle2Only.status).toBe(200);
    expect(cycle2Only.body.cycle).toBe(2);
    expect(cycle2Only.body.leaderboard[0]).toMatchObject({
      userId: fanAId,
      points: 3,
      predictionsCount: 1,
      exactHits: 0,
    });

    expect((await request(app).get("/api/matches/demo/leaderboard?cycle=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/missing/leaderboard")).status).toBe(404);
  });

  it("returns only the authenticated user's persisted predictions for the active or requested cycle", async () => {
    const app = createApp(ctx);

    // Unauthenticated -> 401
    expect((await request(app).get("/api/matches/demo/predictions/me")).status).toBe(401);

    // Unknown match -> 404
    expect(
      (
        await request(app)
          .get("/api/matches/missing/predictions/me")
          .set("Authorization", `Bearer ${fanAToken}`)
      ).status,
    ).toBe(404);

    // Invalid cycle -> 400
    expect(
      (
        await request(app)
          .get("/api/matches/demo/predictions/me?cycle=0")
          .set("Authorization", `Bearer ${fanAToken}`)
      ).status,
    ).toBe(400);

    // Seed cycle 1 predictions for Fan A and Fan B, plus cycle 1 on active cycle 2 match
    const c1FanA = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 0, bucket: "6-10" });
    expect(c1FanA.status).toBe(201);

    const c1FanB = await request(app)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 0, bucket: "0-5" });
    expect(c1FanB.status).toBe(201);

    // Client-supplied userId query param MUST be ignored (strictly scoped to req.user.id)
    const fanAMine = await request(app)
      .get(`/api/matches/demo/predictions/me?userId=${fanBId}`)
      .set("Authorization", `Bearer ${fanAToken}`);
    expect(fanAMine.status).toBe(200);
    expect(fanAMine.body.matchId).toBe("demo");
    expect(fanAMine.body.cycle).toBe(1);
    expect(fanAMine.body.predictions).toHaveLength(1);
    expect(fanAMine.body.predictions[0]).toMatchObject({
      userId: fanAId,
      cycle: 1,
      innings: 1,
      over: 0,
      bucket: "6-10",
    });

    // Fan B sees only Fan B's prediction
    const fanBMine = await request(app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${fanBToken}`);
    expect(fanBMine.status).toBe(200);
    expect(fanBMine.body.predictions).toHaveLength(1);
    expect(fanBMine.body.predictions[0].userId).toBe(fanBId);
    expect(fanBMine.body.predictions[0].bucket).toBe("0-5");

    // Duplicate protection remains enforced
    expect(
      (
        await request(app)
          .post("/api/matches/demo/predictions")
          .set("Authorization", `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 0, bucket: "11+" })
      ).status,
    ).toBe(409);

    // Explicit ?cycle= filtering works when match advances to cycle 2
    await ctx.prisma.match.update({ where: { id: "demo" }, data: { cycle: 2 } });
    const c2Default = await request(app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${fanAToken}`);
    expect(c2Default.status).toBe(200);
    expect(c2Default.body.cycle).toBe(2);
    expect(c2Default.body.predictions).toEqual([]);

    const c1Explicit = await request(app)
      .get("/api/matches/demo/predictions/me?cycle=1")
      .set("Authorization", `Bearer ${fanAToken}`);
    expect(c1Explicit.status).toBe(200);
    expect(c1Explicit.body.cycle).toBe(1);
    expect(c1Explicit.body.predictions).toHaveLength(1);
  });
});
