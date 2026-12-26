import { Router, type Router as ExpressRouter } from "express";
import type { PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";

export interface HealthWorkerStatus {
  running: boolean;
  paused?: boolean;
  isSimulatorLeader: boolean;
  commentaryEnabled: boolean;
  lastError: { component: string; message: string; at: string } | null;
  lastBallSeq: number | null;
  startedAt: string;
  metrics?: {
    ballsAppended: number;
    lockAcquires: number;
    lockRenewals: number;
    idlePauses: number;
    idleResumes: number;
    matchRecoveries: number;
    lastTickDurationMs?: number | null;
    lastTickStartIntervalMs?: number | null;
    lastCommittedIntervalMs?: number | null;
    slowTicks?: number;
    outboxPolls: number;
    outboxPublished: number;
    reconcileRuns: number;
  };
  commentary?: object | null;
}

export function createHealthRouter(deps: {
  prisma: Pick<PrismaClient, "$queryRaw" | "outboxEvent">;
  redis: Pick<Redis, "ping">;
  getWorkerStatus?: () => HealthWorkerStatus;
}): ExpressRouter {
  const router = Router();

  // Liveness endpoint: confirms the API process is running without failing
  // on transient downstream dependency blips or waking an idle simulator.
  router.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // Readiness/details endpoint: checks PostgreSQL, Redis, failed outbox count,
  // and embedded worker health when configured.
  router.get("/api/health/details", async (_req, res) => {
    let database: "connected" | "disconnected" = "disconnected";
    let redis: "connected" | "disconnected" = "disconnected";
    let failedOutboxCount: number | null = null;
    let outboxCheckOk = false;

    try {
      await deps.prisma.$queryRaw`SELECT 1`;
      database = "connected";
    } catch {
      database = "disconnected";
    }

    if (database === "connected") {
      try {
        failedOutboxCount = await deps.prisma.outboxEvent.count({
          where: { status: "FAILED" },
        });
        outboxCheckOk = true;
      } catch {
        failedOutboxCount = null;
        outboxCheckOk = false;
      }
    }

    try {
      const pong = await deps.redis.ping();
      redis = pong === "PONG" ? "connected" : "disconnected";
    } catch {
      redis = "disconnected";
    }

    const rawWorker = deps.getWorkerStatus?.();
    const worker = rawWorker
      ? rawWorker.commentaryEnabled && rawWorker.commentary === undefined
        ? { ...rawWorker, commentary: null }
        : rawWorker
      : undefined;
    const workerHealthy = worker ? worker.running === true : true;
    const healthy =
      database === "connected" &&
      redis === "connected" &&
      outboxCheckOk &&
      workerHealthy;

    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "error",
      database,
      redis,
      failedOutboxCount,
      ...(worker ? { worker } : {}),
    });
  });

  return router;
}
