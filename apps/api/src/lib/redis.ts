import { Redis } from "ioredis";

export interface RedisClientOptions {
  /** Use true for dedicated pub/sub subscriber connections so brief TLS resets recover cleanly. */
  subscriber?: boolean;
}

export function createRedisClient(
  redisUrl: string,
  options: RedisClientOptions = {},
): Redis {
  if (!redisUrl || redisUrl.trim().length === 0) {
    throw new Error("createRedisClient requires a non-empty redisUrl");
  }

  const useTls = redisUrl.trim().toLowerCase().startsWith("rediss://");

  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: options.subscriber ? null : 2,
    enableReadyCheck: true,
    lazyConnect: false,
    ...(useTls ? { tls: {} } : {}),
  });

  client.on("error", (error: Error) => {
    console.error("Redis connection error:", error.message);
  });

  return client;
}
