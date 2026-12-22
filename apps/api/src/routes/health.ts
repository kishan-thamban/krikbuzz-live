import { Router, type Router as ExpressRouter } from "express";
import type { PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";

export function createHealthRouter(deps: {
  prisma: Pick<PrismaClient, "$queryRaw">;
  redis: Pick<Redis, "ping">;
}): ExpressRouter {
  const router = Router();

  // Liveness endpoint: confirms the API process is running without failing
  // on transient downstream dependency blips.
  router.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // Readiness/details endpoint: checks PostgreSQL and Redis connectivity.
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

    const healthy = database === "connected" && redis === "connected";
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "error",
      database,
      redis,
    });
  });

  return router;
}
