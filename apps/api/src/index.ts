import { createOpenAiCompatibleLlmClient, type LlmClient } from "@krikbuzz/shared";
import { loadEnv } from "./lib/env.js";
import { createPrismaClient } from "./lib/prisma.js";
import { createRedisClient } from "./lib/redis.js";
import { createApp } from "./app.js";
import { MatchWebSocketHub } from "./ws/hub.js";

function main(): void {
  // Validate environment BEFORE initializing database or Redis clients.
  const env = loadEnv();
  const prisma = createPrismaClient(env.databaseUrl);
  const redis = createRedisClient(env.redisUrl);
  // Dedicated Redis subscriber connection (separate from command client).
  const redisSub = createRedisClient(env.redisUrl);
  const llmClient: LlmClient | null = env.llm
    ? createOpenAiCompatibleLlmClient(env.llm)
    : null;
  const app = createApp({ env, prisma, redis, llmClient });

  const server = app.listen(env.port, "0.0.0.0", () => {
    console.log(
      `Krikbuzz Live API listening on 0.0.0.0:${env.port} (env=${env.nodeEnv}, moderation=${env.moderationProvider}, llm=${llmClient ? llmClient.model : "unconfigured"})`,
    );
  });

  const wsHub = new MatchWebSocketHub({
    server,
    prisma,
    redisSub,
    onInvalidPayload: (channel, reason) => {
      console.warn(`[ws] ignored invalid payload on ${channel}: ${reason}`);
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    try {
      await wsHub.close();
    } catch (err) {
      console.error("Error closing WebSocket hub:", err);
    }

    try {
      await llmClient?.close?.();
    } catch (err) {
      console.error("Error closing LLM client:", err);
    }

    server.close(async () => {
      try {
        await redisSub.quit();
      } catch (err) {
        console.error("Error closing Redis subscriber:", err);
      }
      try {
        await redis.quit();
      } catch (err) {
        console.error("Error closing Redis:", err);
      }
      try {
        await prisma.$disconnect();
      } catch (err) {
        console.error("Error disconnecting Prisma:", err);
      }
      process.exit(0);
    });
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main();
