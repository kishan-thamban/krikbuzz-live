import { Redis } from "ioredis";

export function createRedisClient(redisUrl: string): Redis {
  if (!redisUrl || redisUrl.trim().length === 0) {
    throw new Error("createRedisClient requires a non-empty redisUrl");
  }

  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  client.on("error", (error: Error) => {
    console.error("Redis connection error:", error.message);
  });

  return client;
}
