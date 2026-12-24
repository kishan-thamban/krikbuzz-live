import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import {
  appendNextBall,
  claimBallOutboxEvents,
  markOutboxPublished,
  MatchStatus,
  OutboxStatus,
  UserRole,
} from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createTestContext, type TestContext } from "./clients.js";

describe("admin failed outbox inspection and recovery", () => {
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

    await ctx.prisma.match.createMany({
      data: [
        { id: "m1", name: "M1", teamA: "India", teamB: "Australia", status: MatchStatus.LIVE, nextSeq: 1, cycle: 1 },
        { id: "m2", name: "M2", teamA: "England", teamB: "Pakistan", status: MatchStatus.LIVE, nextSeq: 1, cycle: 1 },
      ],
    });

    const jwtHelpers = createJwtHelpers(ctx.env);
    const admin = await ctx.prisma.user.create({
      data: {
        email: "ops@test.local",
        name: "Ops",
        passwordHash: await hashPassword("OpsPassword123!"),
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

  it("enforces ADMIN auth and lists FAILED outbox events without discarding them", async () => {
    await ctx.prisma.outboxEvent.createMany({
      data: [
        {
          matchId: "m1",
          eventType: "BALL_COMMITTED",
          aggregateId: "b1",
          seq: 4,
          payload: { type: "ball", eventId: "ball:m1:4", seq: 4 },
          status: OutboxStatus.FAILED,
          attempts: 5,
          lastError: "Redis ECONNREFUSED",
        },
        {
          matchId: "m2",
          eventType: "BALL_COMMITTED",
          aggregateId: "b2",
          seq: 1,
          payload: { type: "ball", eventId: "ball:m2:1", seq: 1 },
          status: OutboxStatus.FAILED,
          attempts: 5,
          lastError: "Timeout",
        },
        {
          matchId: "m1",
          eventType: "BALL_COMMITTED",
          aggregateId: "b3",
          seq: 5,
          payload: { type: "ball", eventId: "ball:m1:5", seq: 5 },
          status: OutboxStatus.PENDING,
          attempts: 0,
        },
      ],
    });

    const app = createApp(ctx);

    expect((await request(app).get("/api/admin/outbox/failed")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/api/admin/outbox/failed")
          .set("Authorization", `Bearer ${fanToken}`)
      ).status,
    ).toBe(403);

    const allRes = await request(app)
      .get("/api/admin/outbox/failed")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.events).toHaveLength(2);
    expect(allRes.body.events[0]).toMatchObject({
      matchId: "m1",
      seq: 4,
      attempts: 5,
      lastError: "Redis ECONNREFUSED",
    });

    const filtered = await request(app)
      .get("/api/admin/outbox/failed?matchId=m2")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.events).toHaveLength(1);
    expect(filtered.body.events[0]).toMatchObject({
      matchId: "m2",
      seq: 1,
      attempts: 5,
      lastError: "Timeout",
    });

    // Must remain strictly read-only
    expect(
      await ctx.prisma.outboxEvent.count({ where: { status: OutboxStatus.FAILED } }),
    ).toBe(2);
  });

  it("safely recovers a FAILED event preserving seq/eventId/Ball and blocking later seq until published", async () => {
    const app = createApp(ctx);
    const ball1 = await appendNextBall(ctx.prisma, {
      matchId: "m1",
      autoLoop: true,
      rng: () => 0.1,
    });
    const ball2 = await appendNextBall(ctx.prisma, {
      matchId: "m1",
      autoLoop: true,
      rng: () => 0.1,
    });

    // Mark ball 1 FAILED (permanent error after 5 attempts)
    await ctx.prisma.outboxEvent.update({
      where: { id: ball1.outboxEventId },
      data: {
        status: OutboxStatus.FAILED,
        attempts: 5,
        lastError: "Redis outage",
      },
    });

    // Auth checks on recovery endpoint
    expect(
      (await request(app).post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)
          .set("Authorization", `Bearer ${fanToken}`)
      ).status,
    ).toBe(403);

    // Inspect single event before retrying
    const inspect = await request(app)
      .get(`/api/admin/outbox/failed/${ball1.outboxEventId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(inspect.status).toBe(200);
    expect(inspect.body.event).toMatchObject({
      id: ball1.outboxEventId,
      matchId: "m1",
      seq: 1,
      attempts: 5,
      lastError: "Redis outage",
      status: "FAILED",
    });

    // Unknown ID -> 404
    expect(
      (
        await request(app)
          .post("/api/admin/outbox/no-such-id/retry")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(404);

    // Recover FAILED event -> requeued, preserves seq=1/eventId/payload & creates NO new Ball
    const retryRes = await request(app)
      .post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.outcome).toBe("requeued");
    expect(retryRes.body.previousAttempts).toBe(5);
    expect(retryRes.body.event).toMatchObject({
      id: ball1.outboxEventId,
      matchId: "m1",
      seq: 1,
      status: "PENDING",
      attempts: 0,
    });
    expect(retryRes.body.event.payload.eventId).toBe("ball:m1:1");
    expect(retryRes.body.event.lastError).toContain("prevAttempts=5");

    // No duplicate Ball or sequence allocation occurred
    expect(await ctx.prisma.ball.count({ where: { matchId: "m1" } })).toBe(2);
    expect((await ctx.prisma.match.findUnique({ where: { id: "m1" } }))?.nextSeq).toBe(3);

    // Repeated recovery request while PENDING is idempotent
    const retryAgain = await request(app)
      .post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryAgain.status).toBe(200);
    expect(retryAgain.body.outcome).toBe("already_pending");

    // Relay claims seq 1 first (seq 2 CANNOT overtake seq 1!)
    const [claimed1] = await claimBallOutboxEvents(ctx.prisma, {
      workerId: "recovery-relay",
      leaseSeconds: 30,
      limit: 5,
    });
    expect(claimed1?.id).toBe(ball1.outboxEventId);
    expect(claimed1?.seq).toBe(1);

    // Trying to recover while actively leased returns 409 (active lease protection!)
    const whileLeased = await request(app)
      .post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(whileLeased.status).toBe(409);

    // Seq 2 stays strictly blocked while seq 1 is PROCESSING
    expect(
      await claimBallOutboxEvents(ctx.prisma, {
        workerId: "other-relay",
        leaseSeconds: 30,
        limit: 5,
      }),
    ).toHaveLength(0);

    // Once seq 1 publishes, seq 2 unlocks cleanly; retry on PUBLISHED is idempotent
    await markOutboxPublished(ctx.prisma, {
      id: claimed1!.id,
      leaseOwner: claimed1!.leaseOwner,
      attempts: claimed1!.attempts,
    });

    const retryPublished = await request(app)
      .post(`/api/admin/outbox/${ball1.outboxEventId}/retry`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryPublished.status).toBe(200);
    expect(retryPublished.body.outcome).toBe("already_published");

    const [claimed2] = await claimBallOutboxEvents(ctx.prisma, {
      workerId: "recovery-relay",
      leaseSeconds: 30,
      limit: 5,
    });
    expect(claimed2?.id).toBe(ball2.outboxEventId);
    expect(claimed2?.seq).toBe(2);
  });
});
