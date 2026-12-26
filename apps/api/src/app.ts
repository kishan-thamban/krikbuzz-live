import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import type { PrismaClient } from "@krikbuzz/db";
import type { LlmClient } from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import type { AppEnv } from "./lib/env.js";
import { AppError } from "./lib/errors.js";
import { createJwtHelpers } from "./lib/jwt.js";
import { createErrorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { consumeSharedLlmQuota } from "./middleware/llmQuota.js";
import { createAdminRouter } from "./routes/admin.js";
import { createAskRouter } from "./routes/ask.js";
import { createAuthRouter } from "./routes/auth.js";
import { createChatRouter } from "./routes/chat.js";
import { createHealthRouter, type HealthWorkerStatus } from "./routes/health.js";
import { createInningsSummaryRouter } from "./routes/inningsSummary.js";
import { createMatchesRouter } from "./routes/matches.js";
import { createPredictionsRouter } from "./routes/predictions.js";
import { createPushRouter } from "./routes/push.js";
import { AskMatchService } from "./services/ask.js";
import { InningsSummaryService } from "./services/inningsSummary.js";
import {
  createModerationProvider,
  type ModerationProvider,
} from "./services/moderation.js";

export interface AppDependencies {
  env: AppEnv;
  prisma: PrismaClient;
  redis: Redis;
  llmClient?: LlmClient | null;
  moderationProvider?: ModerationProvider;
  askService?: AskMatchService;
  inningsSummaryService?: InningsSummaryService;
  getWorkerStatus?: () => HealthWorkerStatus;
  commentaryEnabled?: boolean;
  /** Invoked on match API traffic (NOT health checks) to resume an idle-paused simulator. */
  onMatchActivity?: () => void;
}

export function createApp(deps: AppDependencies): Express {
  const app: Express = express();
  const jwt = createJwtHelpers(deps.env);

  app.set("trust proxy", deps.env.trustProxy);
  app.use(helmet());

  const allowedOrigins = new Set(deps.env.corsOrigins);
  const allowWildcard = allowedOrigins.has("*");
  app.use(
    cors({
      origin(origin, callback) {
        // Allow same-origin / non-browser requests with no Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        if (allowWildcard || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(new AppError(403, "Origin not allowed by CORS", "CORS_FORBIDDEN"));
      },
      credentials: !allowWildcard,
    }),
  );

  app.use(express.json({ limit: "64kb" }));

  app.use(
    createHealthRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      getWorkerStatus: deps.getWorkerStatus,
    }),
  );
  app.use(
    createAuthRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      jwt,
      env: deps.env,
    }),
  );
  const llmClient = deps.llmClient ?? null;
  const moderationProvider =
    deps.moderationProvider ?? createModerationProvider(deps.env, llmClient);
  const askService =
    deps.askService ??
    new AskMatchService({
      prisma: deps.prisma,
      llm: llmClient,
      timeoutMs: deps.env.llm?.timeoutMs ?? 5000,
      consumeQuota: () =>
        consumeSharedLlmQuota(deps.redis, {
          rpmLimit: deps.env.llmRateLimit.rpmLimit,
          dailyLimit: deps.env.llmRateLimit.dailyLimit,
          askDailyLimit: deps.env.askRateLimit.dailyLimit,
        }),
    });
  const inningsSummaryService =
    deps.inningsSummaryService ??
    new InningsSummaryService({
      prisma: deps.prisma,
      redis: deps.redis,
      llm: llmClient,
      timeoutMs: Math.max(deps.env.llm?.timeoutMs ?? 5000, 8000),
      consumeQuota: () =>
        consumeSharedLlmQuota(deps.redis, {
          rpmLimit: deps.env.llmRateLimit.rpmLimit,
          dailyLimit: deps.env.llmRateLimit.dailyLimit,
        }),
    });

  // Lightweight, secret-free capability flags so clients can honestly show
  // unconfigured/unavailable AI features upfront without waiting for a 503.
  app.get("/api/capabilities", (_req, res) => {
    res.status(200).json({
      chatModeration: moderationProvider.name !== "unconfigured",
      askMatch: askService.isConfigured(),
      commentary: Boolean(deps.commentaryEnabled),
      wicketPush: deps.env.webPush.enabled,
    });
  });

  if (deps.onMatchActivity) {
    app.use("/api/matches", (req, _res, next) => {
      // Passive homepage list polls (`GET /api/matches`) and read-only ball
      // history reads (`GET /api/matches/:id/balls`) must NOT reset idle pause;
      // match-page entries, WebSocket connects, and mutations still wake the simulator.
      const isPassiveRead =
        (req.method === "GET" || req.method === "HEAD") &&
        (req.path === "/" ||
          req.path === "" ||
          /^\/[^/]+\/balls\/?$/.test(req.path));
      if (!isPassiveRead) {
        deps.onMatchActivity?.();
      }
      next();
    });
  }

  app.use(
    createMatchesRouter({
      prisma: deps.prisma,
      jwt,
      redis: deps.redis,
      webPushEnabled: deps.env.webPush.enabled,
    }),
  );
  app.use(createPredictionsRouter({ prisma: deps.prisma, jwt }));
  app.use(
    createPushRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      jwt,
      webPush: deps.env.webPush,
    }),
  );
  app.use(
    createChatRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      jwt,
      moderationProvider,
      moderationTimeoutMs: deps.env.moderationTimeoutMs,
      llmRateLimit: deps.env.llmRateLimit,
    }),
  );
  app.use(createAskRouter({ askService, redis: deps.redis, env: deps.env }));
  app.use(createInningsSummaryRouter({ inningsSummaryService, redis: deps.redis }));
  app.use(createAdminRouter({ prisma: deps.prisma, jwt }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.env));

  return app;
}
