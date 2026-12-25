import "dotenv/config";
import { z } from "zod";

const DURATION_REGEX = /^\d+[smhd]$/;

function parseCorsOrigins(raw: string, nodeEnv: string): string[] {
  const parts = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  if (parts.length === 0) {
    throw new Error("CORS_ORIGIN must contain at least one origin");
  }

  for (const origin of parts) {
    if (origin === "*") {
      if (nodeEnv === "production") {
        throw new Error('CORS_ORIGIN cannot contain wildcard "*" in production');
      }
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`Invalid CORS_ORIGIN entry: "${origin}"`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`CORS_ORIGIN must use http or https: "${origin}"`);
    }
  }

  return parts;
}

function parseTrustProxy(raw: string | undefined): boolean | number {
  if (raw === undefined || raw.trim() === "" || raw.trim().toLowerCase() === "false") {
    return false;
  }
  if (raw.trim().toLowerCase() === "true") {
    return true;
  }
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < 0) {
    throw new Error('TRUST_PROXY must be "false", "true", or a non-negative integer');
  }
  return num;
}

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().trim().min(1).optional(),
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters long"),
  JWT_EXPIRES_IN: z
    .string()
    .trim()
    .regex(DURATION_REGEX, "JWT_EXPIRES_IN must match <number><s|m|h|d> (e.g. 24h)")
    .default("24h"),
  CORS_ORIGIN: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
  AUTH_SIGNUP_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_LOGIN_RATE_LIMIT: z.coerce.number().int().min(1).default(20),
  AUTH_LOGIN_FAIL_LIMIT: z.coerce.number().int().min(1).default(10),
  AUTH_RATE_WINDOW_SEC: z.coerce.number().int().min(1).default(900),
  MODERATION_PROVIDER: z.enum(["unconfigured", "llm"]).default("unconfigured"),
  MODERATION_TIMEOUT_MS: z.coerce.number().int().min(100).max(15000).default(3000),
  LLM_BASE_URL: z.string().trim().min(1).optional(),
  LLM_API_KEY: z.string().trim().min(1).optional(),
  LLM_MODEL: z.string().trim().min(1).optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(5000),
  LLM_REASONING_EFFORT: z
    .enum(["none", "minimal", "low", "medium", "high"])
    .optional(),
  LLM_RPM_LIMIT: z.coerce.number().int().min(1).default(12),
  LLM_DAILY_LIMIT: z.coerce.number().int().min(1).default(450),
  ASK_RATE_LIMIT: z.coerce.number().int().min(1).default(10),
  ASK_RATE_WINDOW_SEC: z.coerce.number().int().min(1).default(60),
  ASK_DAILY_LIMIT: z.coerce.number().int().min(1).default(200),
  COMMENTARY_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  WEB_PUSH_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  VAPID_PUBLIC_KEY: z.string().trim().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().trim().min(1).optional(),
  VAPID_SUBJECT: z.string().trim().min(1).optional(),
  EMBED_WORKER: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

export interface LlmEnvConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
}

export interface AppEnv {
  readonly nodeEnv: "development" | "test" | "production";
  readonly port: number;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly jwtSecret: string;
  readonly jwtExpiresIn: string;
  readonly corsOrigins: readonly string[];
  readonly trustProxy: boolean | number;
  readonly authRateLimit: {
    readonly signupLimit: number;
    readonly loginLimit: number;
    readonly loginFailLimit: number;
    readonly windowSeconds: number;
  };
  readonly moderationProvider: "unconfigured" | "llm";
  readonly moderationTimeoutMs: number;
  readonly llm: LlmEnvConfig | null;
  readonly llmRateLimit: {
    readonly rpmLimit: number;
    readonly dailyLimit: number;
  };
  readonly askRateLimit: {
    readonly limit: number;
    readonly windowSeconds: number;
    readonly dailyLimit: number;
  };
  readonly commentaryEnabled: boolean;
  readonly webPush: {
    readonly enabled: boolean;
    readonly publicKey: string | null;
    readonly privateKey: string | null;
    readonly subject: string | null;
  };
  readonly embedWorker: boolean;
}

export function loadEnv(
  source: Record<string, string | undefined> = process.env,
): AppEnv {
  const parsed = rawEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;

  // Validate DATABASE_URL parses cleanly as a URL
  try {
    new URL(data.DATABASE_URL);
  } catch {
    throw new Error("Invalid environment configuration: DATABASE_URL must be a valid URL");
  }

  // Redis URL: explicit in production; safe local default in dev/test
  const redisUrl =
    data.REDIS_URL ??
    (data.NODE_ENV === "production" ? undefined : "redis://localhost:6379/0");

  if (!redisUrl) {
    throw new Error("Invalid environment configuration: REDIS_URL is required in production");
  }
  try {
    new URL(redisUrl);
  } catch {
    throw new Error("Invalid environment configuration: REDIS_URL must be a valid URL");
  }

  // CORS origins: explicit allowlist required in production; localhost:5173 in dev/test
  const rawCors =
    data.CORS_ORIGIN !== undefined && data.CORS_ORIGIN.trim().length > 0
      ? data.CORS_ORIGIN
      : data.NODE_ENV === "production"
        ? undefined
        : "http://localhost:5173";

  if (!rawCors) {
    throw new Error(
      "Invalid environment configuration: CORS_ORIGIN must be explicitly configured in production",
    );
  }

  const corsOrigins = parseCorsOrigins(rawCors, data.NODE_ENV);
  const trustProxy = parseTrustProxy(data.TRUST_PROXY);

  const hasAnyLlm =
    data.LLM_BASE_URL !== undefined ||
    data.LLM_API_KEY !== undefined ||
    data.LLM_MODEL !== undefined;

  let llm: LlmEnvConfig | null = null;
  if (hasAnyLlm) {
    if (!data.LLM_BASE_URL || !data.LLM_API_KEY || !data.LLM_MODEL) {
      throw new Error(
        "Invalid environment configuration: LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL must all be provided together",
      );
    }
    let parsedLlmUrl: URL;
    try {
      parsedLlmUrl = new URL(data.LLM_BASE_URL);
    } catch {
      throw new Error("Invalid environment configuration: LLM_BASE_URL must be a valid URL");
    }
    if (parsedLlmUrl.protocol !== "http:" && parsedLlmUrl.protocol !== "https:") {
      throw new Error("Invalid environment configuration: LLM_BASE_URL must use http or https");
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

  if (data.MODERATION_PROVIDER === "llm" && !llm) {
    throw new Error(
      "Invalid environment configuration: MODERATION_PROVIDER=llm requires LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL",
    );
  }

  let webPush: AppEnv["webPush"] = Object.freeze({
    enabled: false,
    publicKey: null,
    privateKey: null,
    subject: null,
  });
  if (data.WEB_PUSH_ENABLED) {
    if (!data.VAPID_PUBLIC_KEY || !data.VAPID_PRIVATE_KEY || !data.VAPID_SUBJECT) {
      throw new Error(
        "Invalid environment configuration: WEB_PUSH_ENABLED=true requires VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT",
      );
    }
    if (
      !data.VAPID_SUBJECT.startsWith("mailto:") &&
      !data.VAPID_SUBJECT.startsWith("https://")
    ) {
      throw new Error(
        "Invalid environment configuration: VAPID_SUBJECT must start with mailto: or https://",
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
    port: data.PORT,
    databaseUrl: data.DATABASE_URL,
    redisUrl,
    jwtSecret: data.JWT_SECRET,
    jwtExpiresIn: data.JWT_EXPIRES_IN,
    corsOrigins: Object.freeze(corsOrigins),
    trustProxy,
    authRateLimit: Object.freeze({
      signupLimit: data.AUTH_SIGNUP_RATE_LIMIT,
      loginLimit: data.AUTH_LOGIN_RATE_LIMIT,
      loginFailLimit: data.AUTH_LOGIN_FAIL_LIMIT,
      windowSeconds: data.AUTH_RATE_WINDOW_SEC,
    }),
    moderationProvider: data.MODERATION_PROVIDER,
    moderationTimeoutMs: data.MODERATION_TIMEOUT_MS,
    llm,
    llmRateLimit: Object.freeze({
      rpmLimit: data.LLM_RPM_LIMIT,
      dailyLimit: data.LLM_DAILY_LIMIT,
    }),
    askRateLimit: Object.freeze({
      limit: data.ASK_RATE_LIMIT,
      windowSeconds: data.ASK_RATE_WINDOW_SEC,
      dailyLimit: data.ASK_DAILY_LIMIT,
    }),
    commentaryEnabled: data.COMMENTARY_ENABLED,
    webPush,
    embedWorker: data.EMBED_WORKER,
  });
}
