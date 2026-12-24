import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { DEFAULT_PG_POOL_OPTIONS, MatchStatus, OutboxStatus } from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createTestContext, type TestContext } from "./clients.js";

describe("health endpoints", () => {
  let ctx: TestContext;

  beforeAll(() => {
    ctx = createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("GET /api/health returns exact liveness payload { status: 'ok' }", async () => {
    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
    });

    const response = await request(app).get("/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("GET /api/health stays 200 even when downstream dependencies fail", async () => {
    const failingPrisma = {
      ...ctx.prisma,
      $queryRaw: vi.fn().mockRejectedValue(new Error("DB down")),
    } as unknown as typeof ctx.prisma;
    const failingRedis = {
      ...ctx.redis,
      ping: vi.fn().mockRejectedValue(new Error("Redis down")),
    } as unknown as typeof ctx.redis;

    const app = createApp({
      env: ctx.env,
      prisma: failingPrisma,
      redis: failingRedis,
    });

    const liveness = await request(app).get("/api/health");
    expect(liveness.status).toBe(200);
    expect(liveness.body).toEqual({ status: "ok" });
  });

  it("GET /api/health/details reports healthy database and redis", async () => {
    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
    });

    const response = await request(app).get("/api/health/details");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: "ok",
      database: "connected",
      redis: "connected",
      failedOutboxCount: 0,
    });
  });

  it("GET /api/health/details returns 503 when database is unavailable", async () => {
    const failingPrisma = {
      ...ctx.prisma,
      $queryRaw: vi.fn().mockRejectedValue(new Error("DB down")),
    } as unknown as typeof ctx.prisma;

    const app = createApp({
      env: ctx.env,
      prisma: failingPrisma,
      redis: ctx.redis,
    });

    const response = await request(app).get("/api/health/details");
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "error",
      database: "disconnected",
      redis: "connected",
      failedOutboxCount: null,
    });
  });

  it("GET /api/health/details returns 503 when redis is unavailable", async () => {
    const failingRedis = {
      ...ctx.redis,
      ping: vi.fn().mockRejectedValue(new Error("Redis down")),
    } as unknown as typeof ctx.redis;

    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: failingRedis,
    });

    const response = await request(app).get("/api/health/details");
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "error",
      database: "connected",
      redis: "disconnected",
      failedOutboxCount: 0,
    });
  });

  it("GET /api/health/details exposes failedOutboxCount and returns 503 if outbox check fails", async () => {
    const matchId = `health-outbox-${Date.now()}`;
    await ctx.prisma.match.create({
      data: {
        id: matchId,
        name: "Health Test",
        teamA: "A",
        teamB: "B",
        status: MatchStatus.LIVE,
        nextSeq: 2,
        cycle: 1,
      },
    });
    const outboxRow = await ctx.prisma.outboxEvent.create({
      data: {
        matchId,
        eventType: "BALL_COMMITTED",
        aggregateId: "agg-1",
        seq: 1,
        payload: {},
        status: OutboxStatus.FAILED,
        attempts: 5,
      },
    });

    try {
      const app = createApp({
        env: ctx.env,
        prisma: ctx.prisma,
        redis: ctx.redis,
      });
      const response = await request(app).get("/api/health/details");
      expect(response.status).toBe(200);
      expect(response.body.failedOutboxCount).toBeGreaterThanOrEqual(1);
    } finally {
      await ctx.prisma.outboxEvent.delete({ where: { id: outboxRow.id } });
      await ctx.prisma.match.delete({ where: { id: matchId } });
    }

    // Failing outbox inspection MUST return 503 (never accidentally report healthy)
    const failingOutboxPrisma = {
      ...ctx.prisma,
      $queryRaw: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      outboxEvent: {
        count: vi.fn().mockRejectedValue(new Error("outbox query failed")),
      },
    } as unknown as typeof ctx.prisma;

    const app = createApp({
      env: ctx.env,
      prisma: failingOutboxPrisma,
      redis: ctx.redis,
    });
    const failedRes = await request(app).get("/api/health/details");
    expect(failedRes.status).toBe(503);
    expect(failedRes.body).toEqual({
      status: "error",
      database: "connected",
      redis: "connected",
      failedOutboxCount: null,
    });
  });

  it("GET /api/health/details returns 503 when configured embedded worker is not running", async () => {
    const app = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: ctx.redis,
      getWorkerStatus: () => ({
        running: false,
        paused: false,
        isSimulatorLeader: false,
        commentaryEnabled: false,
        lastError: { component: "simulator", message: "Boot failed", at: new Date().toISOString() },
        lastBallSeq: null,
        startedAt: new Date(0).toISOString(),
      }),
    });

    const response = await request(app).get("/api/health/details");
    expect(response.status).toBe(503);
    expect(response.body.status).toBe("error");
    expect(response.body.worker.running).toBe(false);
  });

  it("configures conservative PostgreSQL pool options for Render Free", () => {
    expect(DEFAULT_PG_POOL_OPTIONS).toEqual({
      max: 5,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
    });
  });
});
