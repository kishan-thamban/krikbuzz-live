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
  SIMULATOR_LOCK_TTL_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  SIMULATOR_IDLE_PAUSE_MS: z.coerce.number().int().min(0).max(3600000).default(0),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60000).default(10000),
  OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(1).max(300).default(30),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(10),
  OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().min(50).max(60000).default(2000),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  BALL_RETENTION_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  BALL_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  BALL_RETENTION_KEEP_COMPLETED_CYCLES: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(1),
  BALL_RETENTION_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(500),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(5000).max(600000).default(120000),
  COMMENTARY_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  COMMENTARY_PROVIDER: z
    .enum(["gemini-live", "openai-compatible"])
    .default("gemini-live"),
  COMMENTARY_LIVE_MODEL: z
    .string()
    .trim()
    .min(1)
    .default("models/gemini-2.5-flash-native-audio-latest"),
  COMMENTARY_LIVE_POOL_SIZE: z.coerce.number().int().min(1).max(5).default(3),
  COMMENTARY_LIVE_ROTATE_AFTER: z.coerce.number().int().min(1).max(50).default(10),
  COMMENTARY_LIVE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
  COMMENTARY_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(1000),
  COMMENTARY_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(5),
  COMMENTARY_RETRY_BASE_MS: z.coerce.number().int().min(50).max(60000).default(2000),
  LLM_BASE_URL: z.string().trim().min(1).optional(),
  LLM_API_KEY: z.string().trim().min(1).optional(),
  LLM_MODEL: z.string().trim().min(1).optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(5000),
  LLM_REASONING_EFFORT: z
    .enum(["none", "minimal", "low", "medium", "high"])
    .optional(),
  WEB_PUSH_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  VAPID_PUBLIC_KEY: z.string().trim().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().trim().min(1).optional(),
  VAPID_SUBJECT: z.string().trim().min(1).optional(),
});

export interface WorkerEnv {
  readonly nodeEnv: "development" | "test" | "production";
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly demoMatchId: string;
  readonly simulatorIntervalMs: number;
  readonly simulatorLockTtlMs: number;
  readonly simulatorIdlePauseMs: number;
  readonly outboxPollIntervalMs: number;
  readonly outboxLeaseSeconds: number;
  readonly outboxMaxAttempts: number;
  readonly outboxBackoffBaseMs: number;
  readonly outboxRetentionDays: number;
  readonly ballRetention: {
    readonly enabled: boolean;
    readonly retentionDays: number;
    readonly keepCompletedCycles: number;
    readonly batchSize: number;
  };
  readonly reconcileIntervalMs: number;
  readonly commentary: {
    readonly enabled: boolean;
    readonly provider: "gemini-live" | "openai-compatible";
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly retryBaseMs: number;
    readonly live: {
      readonly model: string;
      readonly poolSize: number;
      readonly rotateAfterDeliveries: number;
      readonly timeoutMs: number;
      readonly apiKey: string | null;
    };
  };
  readonly llm: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly model: string;
    readonly timeoutMs: number;
    readonly reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  } | null;
  readonly webPush: {
    readonly enabled: boolean;
    readonly publicKey: string | null;
    readonly privateKey: string | null;
    readonly subject: string | null;
  };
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

  const hasOpenAiCompatParts =
    data.LLM_BASE_URL !== undefined || data.LLM_MODEL !== undefined;
  const allowGeminiKeyOnly =
    data.COMMENTARY_ENABLED &&
    data.COMMENTARY_PROVIDER === "gemini-live" &&
    data.LLM_API_KEY !== undefined &&
    !hasOpenAiCompatParts;

  let llm: WorkerEnv["llm"] = null;
  if (hasOpenAiCompatParts || (data.LLM_API_KEY !== undefined && !allowGeminiKeyOnly)) {
    if (!data.LLM_BASE_URL || !data.LLM_API_KEY || !data.LLM_MODEL) {
      throw new Error(
        "Invalid worker environment: LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL must all be provided together",
      );
    }
    llm = Object.freeze({
      baseUrl: data.LLM_BASE_URL,
      apiKey: data.LLM_API_KEY,
      model: data.LLM_MODEL,
      timeoutMs: data.LLM_TIMEOUT_MS,
      ...(data.LLM_REASONING_EFFORT !== undefined
        ? { reasoningEffort: data.LLM_REASONING_EFFORT }
        : {}),
    });
  }

  if (data.COMMENTARY_ENABLED) {
    if (data.COMMENTARY_PROVIDER === "gemini-live" && !data.LLM_API_KEY) {
      throw new Error(
        "Invalid worker environment: COMMENTARY_ENABLED=true with COMMENTARY_PROVIDER=gemini-live requires LLM_API_KEY",
      );
    }
    if (data.COMMENTARY_PROVIDER === "openai-compatible" && !llm) {
      throw new Error(
        "Invalid worker environment: COMMENTARY_ENABLED=true with COMMENTARY_PROVIDER=openai-compatible requires LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL",
      );
    }
  }

  let webPush: WorkerEnv["webPush"] = Object.freeze({
    enabled: false,
    publicKey: null,
    privateKey: null,
    subject: null,
  });
  if (data.WEB_PUSH_ENABLED) {
    if (!data.VAPID_PUBLIC_KEY || !data.VAPID_PRIVATE_KEY || !data.VAPID_SUBJECT) {
      throw new Error(
        "Invalid worker environment: WEB_PUSH_ENABLED=true requires VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT",
      );
    }
    if (
      !data.VAPID_SUBJECT.startsWith("mailto:") &&
      !data.VAPID_SUBJECT.startsWith("https://")
    ) {
      throw new Error(
        "Invalid worker environment: VAPID_SUBJECT must start with mailto: or https://",
      );
    }
    webPush = Object.freeze({
      enabled: true,
      publicKey: data.VAPID_PUBLIC_KEY,
      privateKey: data.VAPID_PRIVATE_KEY,
      subject: data.VAPID_SUBJECT,
    });
  }

  return Object.freeze({
    nodeEnv: data.NODE_ENV,
    databaseUrl: data.DATABASE_URL,
    redisUrl,
    demoMatchId: data.DEMO_MATCH_ID,
    simulatorIntervalMs: data.SIMULATOR_INTERVAL_MS,
    simulatorLockTtlMs: data.SIMULATOR_LOCK_TTL_MS,
    simulatorIdlePauseMs: data.SIMULATOR_IDLE_PAUSE_MS,
    outboxPollIntervalMs: data.OUTBOX_POLL_INTERVAL_MS,
    outboxLeaseSeconds: data.OUTBOX_LEASE_SECONDS,
    outboxMaxAttempts: data.OUTBOX_MAX_ATTEMPTS,
    outboxBackoffBaseMs: data.OUTBOX_BACKOFF_BASE_MS,
    outboxRetentionDays: data.OUTBOX_RETENTION_DAYS,
    ballRetention: Object.freeze({
      enabled: data.BALL_RETENTION_ENABLED,
      retentionDays: data.BALL_RETENTION_DAYS,
      keepCompletedCycles: data.BALL_RETENTION_KEEP_COMPLETED_CYCLES,
      batchSize: data.BALL_RETENTION_BATCH_SIZE,
    }),
    reconcileIntervalMs: data.RECONCILE_INTERVAL_MS,
    commentary: Object.freeze({
      enabled: data.COMMENTARY_ENABLED,
      provider: data.COMMENTARY_PROVIDER,
      pollIntervalMs: data.COMMENTARY_POLL_INTERVAL_MS,
      batchSize: data.COMMENTARY_BATCH_SIZE,
      retryBaseMs: data.COMMENTARY_RETRY_BASE_MS,
      live: Object.freeze({
        model: data.COMMENTARY_LIVE_MODEL,
        poolSize: data.COMMENTARY_LIVE_POOL_SIZE,
        rotateAfterDeliveries: data.COMMENTARY_LIVE_ROTATE_AFTER,
        timeoutMs: data.COMMENTARY_LIVE_TIMEOUT_MS,
        apiKey: data.LLM_API_KEY ?? null,
      }),
    }),
    llm,
    webPush,
  });
}
