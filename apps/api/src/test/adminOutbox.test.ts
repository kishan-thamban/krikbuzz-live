import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { MatchStatus, OutboxStatus, UserRole } from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createTestContext, type TestContext } from "./clients.js";

describe("admin failed outbox inspection", () => {
  let ctx: TestContext;
  let adminToken: string;
  let fanToken: string;

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.user.deleteMany({});

    await ctx.prisma.match.createMany({
      data: [
        { id: "m1", name: "M1", teamA: "A", teamB: "B", status: MatchStatus.LIVE },
        { id: "m2", name: "M2", teamA: "C", teamB: "D", status: MatchStatus.LIVE },
      ],
    });

    await ctx.prisma.outboxEvent.createMany({
      data: [
        {
          matchId: "m1",
          eventType: "BALL_COMMITTED",
          aggregateId: "b1",
          seq: 4,
          payload: {},
          status: OutboxStatus.FAILED,
          attempts: 5,
          lastError: "Redis ECONNREFUSED",
        },
        {
          matchId: "m2",
          eventType: "BALL_COMMITTED",
          aggregateId: "b2",
          seq: 1,
          payload: {},
          status: OutboxStatus.FAILED,
          attempts: 5,
          lastError: "Timeout",
        },
        {
          matchId: "m1",
          eventType: "BALL_COMMITTED",
          aggregateId: "b3",
          seq: 5,
          payload: {},
          status: OutboxStatus.PENDING,
          attempts: 0,
        },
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
    adminToken = jwtHelpers.signAccessToken({ sub: admin.id, role: "admin" });
    fanToken = jwtHelpers.signAccessToken({ sub: fan.id, role: "fan" });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("enforces ADMIN auth and lists FAILED outbox events without discarding them", async () => {
    const app = createApp(ctx);

    expect(
      (await request(app).get("/api/admin/outbox/failed")).status,
    ).toBe(401);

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
});
