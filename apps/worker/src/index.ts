import { createPrismaClient } from "@krikbuzz/db";
import { Redis } from "ioredis";
import { loadWorkerEnv } from "./env.js";
import { DemoMatchSimulator } from "./simulator.js";

function main(): void {
  const env = loadWorkerEnv();
  const prisma = createPrismaClient(env.databaseUrl);
  const redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
  });

  redis.on("error", (err: Error) => {
    console.error("Worker Redis error:", err.message);
  });

  const simulator = new DemoMatchSimulator({
    prisma,
    redis,
    matchId: env.demoMatchId,
    intervalMs: env.simulatorIntervalMs,
    lockTtlMs: env.simulatorLockTtlMs,
    onBallAppended: ({ ball, scoreboard }) => {
      const score =
        scoreboard.currentInnings === 1
          ? scoreboard.innings1
          : scoreboard.innings2;
      console.log(
        `[sim:${ball.matchId}] seq=${ball.seq} cycle=${ball.cycle} inn=${ball.innings} ${ball.over}.${ball.ball}${ball.legalBall ? "" : "*"} runs=${ball.totalRuns}${ball.wicket ? " W" : ""} -> ${score.runs}/${score.wickets} (${score.overs})`,
      );
    },
    onError: (err) => {
      console.error("[sim] error:", err);
    },
  });

  simulator.start();
  console.log(
    `Krikbuzz Live Worker started (demo match "${env.demoMatchId}", interval ${env.simulatorIntervalMs}ms).`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Worker received ${signal}, shutting down...`);
    await simulator.stop();
    await redis.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main();
