import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { WebSocket } from "ws";
import { MatchStatus, UserRole } from "@krikbuzz/db";
import { createApp } from "../app.js";
import { loadEnv } from "../lib/env.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { createServiceLifecycle, createShutdownSignalHandler } from "../lib/lifecycle.js";
import { createRedisClient } from "../lib/redis.js";
import type { HealthWorkerStatus } from "../routes/health.js";
import { MatchWebSocketHub } from "../ws/hub.js";
import { createTestContext } from "./clients.js";

describe("combined free-tier API + worker mode", () => {
  it("defaults EMBED_WORKER to false and parses true explicitly", () => {
    const baseEnv = {
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
      JWT_SECRET: "a".repeat(40),
    };
    expect(loadEnv(baseEnv).embedWorker).toBe(false);
    expect(loadEnv({ ...baseEnv, EMBED_WORKER: "true" }).embedWorker).toBe(true);
    expect(loadEnv({ ...baseEnv, EMBED_WORKER: "false" }).embedWorker).toBe(false);
  });

  it("keeps /api/health strictly { status: 'ok' } and exposes worker status on /api/health/details", async () => {
    const ctx = createTestContext();
    try {
      const workerStatus: HealthWorkerStatus = {
        running: true,
        paused: false,
        isSimulatorLeader: true,
        commentaryEnabled: false,
        lastError: {
          component: "outbox",
          message: "Simulated transient error",
          at: "2026-12-23T06:00:00.000Z",
        },
        lastBallSeq: 12,
        startedAt: "2026-12-23T05:55:00.000Z",
        metrics: {
          ballsAppended: 12,
          lockAcquires: 1,
          lockRenewals: 2,
          idlePauses: 0,
          idleResumes: 0,
          matchRecoveries: 0,
          outboxPolls: 15,
          outboxPublished: 12,
          reconcileRuns: 1,
        },
      };

      const onMatchActivity = vi.fn();
      const app = createApp({
        ...ctx,
        onMatchActivity,
        getWorkerStatus: () => workerStatus,
      });

      const live = await request(app).get("/api/health");
      expect(live.status).toBe(200);
      expect(live.body).toEqual({ status: "ok" });

      const details = await request(app).get("/api/health/details");
      expect(details.status).toBe(200);
      expect(details.body).toMatchObject({
        status: "ok",
        database: "connected",
        redis: "connected",
        worker: workerStatus,
      });

      // Health checks must NEVER wake an idle-paused simulator.
      expect(onMatchActivity).not.toHaveBeenCalled();

      // Passive homepage list polls and read-only ball history reads must NOT reset idle pause.
      await request(app).get("/api/matches");
      await request(app).get("/api/matches/demo/balls?since=0&limit=6&cycle=1");
      expect(onMatchActivity).not.toHaveBeenCalled();

      // Match-page entry and mutating requests DO trigger activity notification.
      await request(app).get("/api/matches/demo");
      expect(onMatchActivity).toHaveBeenCalledTimes(1);

      await request(app).post("/api/matches/demo/predictions").send({});
      expect(onMatchActivity).toHaveBeenCalledTimes(2);
    } finally {
      await ctx.cleanup();
    }
  });

  it("exposes worker.commentary metrics when enabled and returns explicit null when unavailable", async () => {
    const ctx = createTestContext();
    try {
      const commentarySnapshot = {
        status: "healthy",
        queueDepth: 0,
        oldestPendingSeq: null,
        oldestPendingAgeMs: null,
        newestSimulatorSeq: 42,
        newestCommentarySeq: 42,
        backlogLagSeqs: 0,
        backlogTrend: "empty",
        commentaryPerMin: 20.5,
        simulatorPerMin: 20.0,
      };
      const withMetrics: HealthWorkerStatus = {
        running: true,
        paused: false,
        isSimulatorLeader: true,
        commentaryEnabled: true,
        lastError: null,
        lastBallSeq: 42,
        startedAt: "2026-12-26T06:00:00.000Z",
        commentary: commentarySnapshot,
      };
      const appWithMetrics = createApp({
        ...ctx,
        getWorkerStatus: () => withMetrics,
      });
      const resWith = await request(appWithMetrics).get("/api/health/details");
      expect(resWith.status).toBe(200);
      expect(resWith.body.worker.commentary).toEqual(commentarySnapshot);

      const withoutMetrics: HealthWorkerStatus = {
        running: true,
        paused: false,
        isSimulatorLeader: true,
        commentaryEnabled: true,
        lastError: null,
        lastBallSeq: 42,
        startedAt: "2026-12-26T06:00:00.000Z",
      };
      const appWithoutMetrics = createApp({
        ...ctx,
        getWorkerStatus: () => withoutMetrics,
      });
      const resWithout = await request(appWithoutMetrics).get("/api/health/details");
      expect(resWithout.status).toBe(200);
      expect("commentary" in resWithout.body.worker).toBe(true);
      expect(resWithout.body.worker.commentary).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it("wakes simulator on WebSocket connection and reflects upcoming-to-live transitions without WS viewers", async () => {
    const ctx = createTestContext();
    const redisSub = createRedisClient(ctx.env.redisUrl);
    const onMatchActivity = vi.fn();
    const onClientActivity = vi.fn();
    let hub: MatchWebSocketHub | null = null;
    let server: http.Server | null = null;

    try {
      await ctx.prisma.outboxEvent.deleteMany({});
      await ctx.prisma.ball.deleteMany({});
      await ctx.prisma.match.deleteMany({});
      await ctx.prisma.user.deleteMany({});

      await ctx.prisma.match.create({
        data: {
          id: "upcoming-demo",
          name: "Upcoming Demo",
          teamA: "India",
          teamB: "England",
          status: MatchStatus.UPCOMING,
          oversLimit: 5,
          nextSeq: 1,
          cycle: 1,
        },
      });
      const admin = await ctx.prisma.user.create({
        data: {
          email: "combined-admin@test.local",
          name: "Admin",
          passwordHash: "hash-not-used",
          role: UserRole.ADMIN,
        },
      });
      const adminToken = createJwtHelpers(ctx.env).signAccessToken({
        sub: admin.id,
        role: "admin",
        tokenVersion: 0,
      });

      const app = createApp({ ...ctx, onMatchActivity });
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

      hub = new MatchWebSocketHub({
        server,
        prisma: ctx.prisma,
        redisSub,
        heartbeatIntervalMs: 0,
        onClientActivity,
      });

      // Homepage sees match as upcoming without waking the simulator.
      const before = await request(app).get("/api/matches");
      expect(before.status).toBe(200);
      expect(before.body.matches[0]).toMatchObject({ id: "upcoming-demo", status: "upcoming" });
      expect(onMatchActivity).not.toHaveBeenCalled();

      // Admin mutation starts the match -> wakes activity and transitions to live in DB.
      const simRes = await request(app)
        .post("/api/matches/upcoming-demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ runs: 4 });
      expect(simRes.status).toBe(201);
      expect(onMatchActivity).toHaveBeenCalledTimes(1);

      // Next passive homepage poll discovers the live status immediately without any WS client connected.
      const after = await request(app).get("/api/matches");
      expect(after.status).toBe(200);
      expect(after.body.matches[0]).toMatchObject({
        id: "upcoming-demo",
        status: "live",
        innings1: { runs: 4 },
      });
      expect(onMatchActivity).toHaveBeenCalledTimes(1);

      // Opening a WebSocket connection wakes simulator via onClientActivity.
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=upcoming-demo&since=0`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      expect(onClientActivity).toHaveBeenCalledTimes(1);
      ws.close();
    } finally {
      if (hub) await hub.close();
      if (server?.listening) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await redisSub.quit();
      await ctx.cleanup();
    }
  });

  it("executes ordered idempotent graceful shutdown even when a step throws", async () => {
    const order: string[] = [];
    const logs: Record<string, unknown>[] = [];

    const lifecycle = createServiceLifecycle(
      [
        {
          name: "worker",
          run: vi.fn(async () => {
            order.push("worker");
            throw new Error("worker stop glitch");
          }),
        },
        {
          name: "wsHub",
          run: vi.fn(async () => {
            order.push("wsHub");
          }),
        },
        {
          name: "redis",
          run: vi.fn(async () => {
            order.push("redis");
          }),
        },
        {
          name: "prisma",
          run: vi.fn(async () => {
            order.push("prisma");
          }),
        },
      ],
      (entry) => logs.push(entry),
    );

    expect(lifecycle.isShuttingDown()).toBe(false);
    // Simultaneous SIGTERM + SIGINT only run shutdown steps once
    await Promise.all([
      lifecycle.shutdown("SIGTERM"),
      lifecycle.shutdown("SIGINT"),
    ]);
    expect(lifecycle.isShuttingDown()).toBe(true);
    expect(order).toEqual(["worker", "wsHub", "redis", "prisma"]);
    expect(logs.some((e) => e["event"] === "shutdown_step_failed" && e["step"] === "worker")).toBe(true);
    expect(logs.some((e) => e["event"] === "shutdown_completed")).toBe(true);
  });

  it("triggers shutdown timeout fuse when hung and clears it cleanly on normal completion", async () => {
    vi.useFakeTimers();
    try {
      // Case 1: Normal completion clears fuse and never invokes onTimeout
      const normalShutdown = vi.fn().mockResolvedValue(undefined);
      const normalTimeout = vi.fn();
      const normalHandler = createShutdownSignalHandler({
        lifecycle: { shutdown: normalShutdown, isShuttingDown: () => false },
        timeoutMs: 8_000,
        onTimeout: normalTimeout,
        onLog: vi.fn(),
      });

      normalHandler("SIGTERM");
      normalHandler("SIGINT"); // duplicate signal ignored
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(normalShutdown).toHaveBeenCalledTimes(1);
      expect(normalTimeout).not.toHaveBeenCalled();

      // Case 2: Hung shutdown triggers timeout fuse exactly once after 8s
      const hungShutdown = vi.fn(() => new Promise<void>(() => undefined));
      const hungTimeout = vi.fn();
      const logs: Record<string, unknown>[] = [];
      const hungHandler = createShutdownSignalHandler({
        lifecycle: { shutdown: hungShutdown, isShuttingDown: () => true },
        timeoutMs: 8_000,
        onTimeout: hungTimeout,
        onLog: (entry) => logs.push(entry),
      });

      hungHandler("SIGTERM");
      hungHandler("SIGTERM"); // duplicate ignored
      await vi.advanceTimersByTimeAsync(7_999);
      expect(hungTimeout).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(hungShutdown).toHaveBeenCalledTimes(1);
      expect(hungTimeout).toHaveBeenCalledWith("SIGTERM");
      expect(logs.some((e) => e["event"] === "shutdown_timeout_exceeded")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
