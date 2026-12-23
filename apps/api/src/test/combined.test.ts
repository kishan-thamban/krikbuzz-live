import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { loadEnv } from "../lib/env.js";
import { createServiceLifecycle } from "../lib/lifecycle.js";
import type { HealthWorkerStatus } from "../routes/health.js";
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

      // Match API traffic triggers activity callback to resume simulation.
      await request(app).get("/api/matches");
      expect(onMatchActivity).toHaveBeenCalledTimes(1);
    } finally {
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
});
