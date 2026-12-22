import { createPrismaClient, type PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";
import { loadEnv, type AppEnv } from "../lib/env.js";
import { createRedisClient } from "../lib/redis.js";
import { assertIsolatedTestEnv } from "./isolation.js";

export interface TestContext {
  env: AppEnv;
  prisma: PrismaClient;
  redis: Redis;
  cleanup: () => Promise<void>;
}

/**
 * Creates dedicated Prisma & Redis clients bound strictly to TEST_DATABASE_URL
 * and TEST_REDIS_URL. Never imports or reuses production singleton clients.
 */
export function createTestContext(overrides?: Partial<Record<string, string>>): TestContext {
  const { testDatabaseUrl, testRedisUrl } = assertIsolatedTestEnv(process.env);

  const env = loadEnv({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: testDatabaseUrl,
    REDIS_URL: testRedisUrl,
    JWT_SECRET:
      process.env["JWT_SECRET"] && process.env["JWT_SECRET"].length >= 32
        ? process.env["JWT_SECRET"]
        : "test-only-jwt-secret-key-at-least-32-chars",
    CORS_ORIGIN: overrides?.["CORS_ORIGIN"] ?? "http://localhost:5173",
    AUTH_SIGNUP_RATE_LIMIT: overrides?.["AUTH_SIGNUP_RATE_LIMIT"] ?? "50",
    AUTH_LOGIN_RATE_LIMIT: overrides?.["AUTH_LOGIN_RATE_LIMIT"] ?? "50",
    AUTH_LOGIN_FAIL_LIMIT: overrides?.["AUTH_LOGIN_FAIL_LIMIT"] ?? "10",
    AUTH_RATE_WINDOW_SEC: overrides?.["AUTH_RATE_WINDOW_SEC"] ?? "60",
    ...overrides,
  });

  const prisma = createPrismaClient(testDatabaseUrl);
  const redis = createRedisClient(testRedisUrl);

  return {
    env,
    prisma,
    redis,
    async cleanup() {
      await redis.quit();
      await prisma.$disconnect();
    },
  };
}
