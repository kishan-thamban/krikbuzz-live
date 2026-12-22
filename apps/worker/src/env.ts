import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const workerEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().trim().min(1).optional(),
  DEMO_MATCH_ID: z.string().trim().min(1).max(128).default("demo"),
  SIMULATOR_INTERVAL_MS: z.coerce.number().int().min(100).max(3000).default(2500),
  SIMULATOR_LOCK_TTL_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(10000).default(250),
  OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(1).max(300).default(30),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
  OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().min(50).max(60000).default(500),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
});

export interface WorkerEnv {
  readonly nodeEnv: "development" | "test" | "production";
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly demoMatchId: string;
  readonly simulatorIntervalMs: number;
  readonly simulatorLockTtlMs: number;
  readonly outboxPollIntervalMs: number;
  readonly outboxLeaseSeconds: number;
  readonly outboxMaxAttempts: number;
  readonly outboxBackoffBaseMs: number;
  readonly outboxRetentionDays: number;
}

export function loadWorkerEnv(
  source?: Record<string, string | undefined>,
): WorkerEnv {
  const envSource = source ?? process.env;
  if (!source && !envSource["DATABASE_URL"]) {
    loadDotenv({
      path: path.resolve(__dirname, "../../api/.env"),
      override: false,
    });
  }

  const parsed = workerEnvSchema.safeParse(envSource);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".") || "env"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid worker environment: ${details}`);
  }

  const data = parsed.data;
  const redisUrl =
    data.REDIS_URL ??
    (data.NODE_ENV === "production" ? undefined : "redis://localhost:6379/0");

  if (!redisUrl) {
    throw new Error("Invalid worker environment: REDIS_URL is required in production");
  }

  return Object.freeze({
    nodeEnv: data.NODE_ENV,
    databaseUrl: data.DATABASE_URL,
    redisUrl,
    demoMatchId: data.DEMO_MATCH_ID,
    simulatorIntervalMs: data.SIMULATOR_INTERVAL_MS,
    simulatorLockTtlMs: data.SIMULATOR_LOCK_TTL_MS,
    outboxPollIntervalMs: data.OUTBOX_POLL_INTERVAL_MS,
    outboxLeaseSeconds: data.OUTBOX_LEASE_SECONDS,
    outboxMaxAttempts: data.OUTBOX_MAX_ATTEMPTS,
    outboxBackoffBaseMs: data.OUTBOX_BACKOFF_BASE_MS,
    outboxRetentionDays: data.OUTBOX_RETENTION_DAYS,
  });
}
