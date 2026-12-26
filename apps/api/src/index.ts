import { createOpenAiCompatibleLlmClient, type LlmClient } from "@krikbuzz/shared";
import { startWorkerRuntime, type WorkerRuntime } from "@krikbuzz/worker";
import { loadWorkerEnv } from "@krikbuzz/worker/env";
import { loadEnv } from "./lib/env.js";
import { createServiceLifecycle, createShutdownSignalHandler } from "./lib/lifecycle.js";
import { createPrismaClient } from "./lib/prisma.js";
import { createRedisClient } from "./lib/redis.js";
import { createApp } from "./app.js";
import { MatchWebSocketHub } from "./ws/hub.js";

function main(): void {
  // Validate API (and optional embedded worker) env BEFORE initializing clients.
  const env = loadEnv();
  const workerEnv = env.embedWorker ? loadWorkerEnv() : null;

  const prisma = createPrismaClient(env.databaseUrl);
  const redis = createRedisClient(env.redisUrl);
  // Dedicated Redis subscriber connection (separate from command client).
  const redisSub = createRedisClient(env.redisUrl, { subscriber: true });
  const llmClient: LlmClient | null = env.llm
    ? createOpenAiCompatibleLlmClient(env.llm)
    : null;

  let workerRuntime: WorkerRuntime | null = null;
  let wsHubRef: MatchWebSocketHub | null = null;

  const commentaryConfigured = workerEnv
    ? workerEnv.commentary.enabled &&
      (workerEnv.commentary.provider === "gemini-live"
        ? Boolean(workerEnv.commentary.live.apiKey)
        : Boolean(llmClient))
    : Boolean(env.commentaryEnabled && llmClient);

  const app = createApp({
    env,
    prisma,
    redis,
    llmClient,
    commentaryEnabled: commentaryConfigured,
    ...(env.embedWorker
      ? {
          onMatchActivity: () => workerRuntime?.notifyActivity(),
          getWorkerStatus: () =>
            workerRuntime?.status() ?? {
              running: false,
              paused: false,
              isSimulatorLeader: false,
              commentaryEnabled: commentaryConfigured,
              lastError: null,
              lastBallSeq: null,
              startedAt: new Date(0).toISOString(),
              ...(commentaryConfigured ? { commentary: null } : {}),
            },
        }
      : {}),
  });

  const server = app.listen(env.port, "0.0.0.0", () => {
    console.log(
      `Krikbuzz Live API listening on 0.0.0.0:${env.port} (env=${env.nodeEnv}, embedWorker=${env.embedWorker}, moderation=${env.moderationProvider}, llm=${llmClient ? llmClient.model : "unconfigured"})`,
    );
  });

  const wsHub = new MatchWebSocketHub({
    server,
    prisma,
    redisSub,
    onClientActivity: () => workerRuntime?.notifyActivity(),
    onInvalidPayload: (channel, reason) => {
      console.warn(`[ws] ignored invalid payload on ${channel}: ${reason}`);
    },
  });
  wsHubRef = wsHub;

  if (workerEnv) {
    try {
      workerRuntime = startWorkerRuntime({
        env: workerEnv,
        prisma,
        redis,
        llmClient,
        hasActiveViewers: () => (wsHubRef?.getActiveClientCount() ?? 0) > 0,
      });
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "embedded_worker_start_failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exitCode = 1;
    }
  }

  const lifecycle = createServiceLifecycle([
    {
      name: "worker",
      run: async () => {
        if (workerRuntime) {
          await workerRuntime.stop();
        }
      },
    },
    { name: "wsHub", run: () => wsHub.close() },
    {
      name: "httpServer",
      run: () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
    },
    {
      name: "llmClient",
      run: async () => {
        await llmClient?.close?.();
      },
    },
    {
      name: "redisSub",
      run: async () => {
        await redisSub.quit();
      },
    },
    {
      name: "redis",
      run: async () => {
        await redis.quit();
      },
    },
    { name: "prisma", run: () => prisma.$disconnect() },
  ]);

  const handleSignal = createShutdownSignalHandler({
    lifecycle,
    timeoutMs: 8_000,
    onTimeout: () => {
      process.exit(1);
    },
  });

  process.on("unhandledRejection", (reason: unknown) => {
    const context =
      reason instanceof Error
        ? { name: reason.name, message: reason.message.slice(0, 500) }
        : { message: String(reason).slice(0, 500) };
    console.error(
      JSON.stringify({
        level: "error",
        event: "unhandled_rejection",
        ...context,
      }),
    );
  });

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
}

main();
