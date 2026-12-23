import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import type { PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";
import type { AppEnv } from "./lib/env.js";
import { AppError } from "./lib/errors.js";
import { createJwtHelpers } from "./lib/jwt.js";
import { createErrorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createAdminRouter } from "./routes/admin.js";
import { createAuthRouter } from "./routes/auth.js";
import { createChatRouter } from "./routes/chat.js";
import { createHealthRouter } from "./routes/health.js";
import { createMatchesRouter } from "./routes/matches.js";
import { createPredictionsRouter } from "./routes/predictions.js";
import {
  createModerationProvider,
  type ModerationProvider,
} from "./services/moderation.js";

export interface AppDependencies {
  env: AppEnv;
  prisma: PrismaClient;
  redis: Redis;
  moderationProvider?: ModerationProvider;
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

  app.use(createHealthRouter({ prisma: deps.prisma, redis: deps.redis }));
  app.use(
    createAuthRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      jwt,
      env: deps.env,
    }),
  );
  app.use(createMatchesRouter({ prisma: deps.prisma, jwt }));
  app.use(createPredictionsRouter({ prisma: deps.prisma, jwt }));
  app.use(
    createChatRouter({
      prisma: deps.prisma,
      redis: deps.redis,
      jwt,
      moderationProvider:
        deps.moderationProvider ?? createModerationProvider(deps.env),
      moderationTimeoutMs: deps.env.moderationTimeoutMs,
    }),
  );
  app.use(createAdminRouter({ prisma: deps.prisma, jwt }));

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.env));

  return app;
}
