import { loadEnv } from "./lib/env.js";
import { createPrismaClient } from "./lib/prisma.js";
import { createRedisClient } from "./lib/redis.js";
import { createApp } from "./app.js";

function main(): void {
  // Validate environment BEFORE initializing database or Redis clients.
  const env = loadEnv();
  const prisma = createPrismaClient(env.databaseUrl);
  const redis = createRedisClient(env.redisUrl);
  const app = createApp({ env, prisma, redis });

  const server = app.listen(env.port, () => {
    console.log(`Krikbuzz Live API running at http://localhost:${env.port}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    server.close(async () => {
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
