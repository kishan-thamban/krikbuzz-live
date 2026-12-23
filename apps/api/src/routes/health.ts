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
    outboxPolls: number;
    outboxPublished: number;
    reconcileRuns: number;
  };
}

export function createHealthRouter(deps: {
  prisma: Pick<PrismaClient, "$queryRaw">;
  redis: Pick<Redis, "ping">;
  getWorkerStatus?: () => HealthWorkerStatus;
}): ExpressRouter {
  const router = Router();

  // Liveness endpoint: confirms the API process is running without failing
  // on transient downstream dependency blips.
  router.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // Readiness/details endpoint: checks PostgreSQL, Redis, and optional embedded worker.
  router.get("/api/health/details", async (_req, res) => {
    let database: "connected" | "disconnected" = "disconnected";
    let redis: "connected" | "disconnected" = "disconnected";

    try {
      await deps.prisma.$queryRaw`SELECT 1`;
      database = "connected";
    } catch {
      database = "disconnected";
    }

    try {
      const pong = await deps.redis.ping();
      redis = pong === "PONG" ? "connected" : "disconnected";
    } catch {
      redis = "disconnected";
    }

    const worker = deps.getWorkerStatus?.();
    const healthy = database === "connected" && redis === "connected";
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "error",
      database,
      redis,
      ...(worker ? { worker } : {}),
    });
  });

  return router;
}
