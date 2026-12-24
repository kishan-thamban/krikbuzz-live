import { Router, type Router as ExpressRouter } from "express";
import { UserRole, type PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";
import {
  loginRequestSchema,
  signupRequestSchema,
  type LoginRequest,
  type SignupRequest,
} from "@krikbuzz/shared";
import type { AppEnv } from "../lib/env.js";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import {
  hashPassword,
  verifyDummyPassword,
  verifyPassword,
} from "../lib/password.js";
import { PUBLIC_USER_SELECT, toAuthUser } from "../middleware/auth.js";
import {
  checkRateLimitCount,
  clearRateLimitKey,
  consumeRateLimit,
  createIpRateLimitMiddleware,
} from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";

export function createAuthRouter(deps: {
  prisma: PrismaClient;
  redis: Redis;
  jwt: JwtHelpers;
  env: Pick<AppEnv, "authRateLimit">;
}): ExpressRouter {
  const router = Router();
  const { windowSeconds, signupLimit, loginLimit, loginFailLimit } =
    deps.env.authRateLimit;

  const signupLimiter = createIpRateLimitMiddleware({
    redis: deps.redis,
    prefix: "rl:auth:signup:ip",
    limit: signupLimit,
    windowSeconds,
  });

  const loginIpLimiter = createIpRateLimitMiddleware({
    redis: deps.redis,
    prefix: "rl:auth:login:ip",
    limit: loginLimit,
    windowSeconds,
  });

  router.post(
    "/api/auth/signup",
    signupLimiter,
    validateBody(signupRequestSchema),
    async (req, res, next) => {
      const { email, password, name } = req.body as SignupRequest;

      try {
        const passwordHash = await hashPassword(password);

        // Role is ALWAYS hardcoded to FAN; client-supplied roles are never accepted.
        const created = await deps.prisma.user.create({
          data: {
            email,
            name,
            passwordHash,
            role: UserRole.FAN,
          },
          select: PUBLIC_USER_SELECT,
        });

        const user = toAuthUser(created);
        const token = deps.jwt.signAccessToken({
          sub: user.id,
          role: user.role,
        });

        res.status(201).json({ token, user });
      } catch (err) {
        const maybePrisma = err as { code?: string } | null;
        if (maybePrisma?.code === "P2002") {
          next(
            new AppError(
              409,
              "An account with this email already exists",
              "EMAIL_EXISTS",
            ),
          );
          return;
        }
        next(err);
      }
    },
  );

  router.post(
    "/api/auth/login",
    loginIpLimiter,
    validateBody(loginRequestSchema),
    async (req, res, next) => {
      const { email, password } = req.body as LoginRequest;
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      const failKey = `rl:auth:login:fail:${ip}:${email}`;

      try {
        const failCheck = await checkRateLimitCount(
          deps.redis,
          failKey,
          loginFailLimit,
        );
        if (!failCheck.allowed) {
          res.setHeader("Retry-After", String(failCheck.retryAfterSeconds));
          res.status(429).json({
            error: "Too many failed login attempts. Please try again later.",
          });
          return;
        }

        const record = await deps.prisma.user.findUnique({
          where: { email },
          select: {
            ...PUBLIC_USER_SELECT,
            passwordHash: true,
          },
        });

        if (!record) {
          await verifyDummyPassword(password);
          const failure = await consumeRateLimit(
            deps.redis,
            failKey,
            loginFailLimit,
            windowSeconds,
          );
          if (!failure.allowed) {
            res.setHeader("Retry-After", String(failure.retryAfterSeconds));
          }
          next(
            new AppError(401, "Invalid email or password", "INVALID_CREDENTIALS"),
          );
          return;
        }

        const passwordValid = await verifyPassword(record.passwordHash, password);
        if (!passwordValid) {
          const failure = await consumeRateLimit(
            deps.redis,
            failKey,
            loginFailLimit,
            windowSeconds,
          );
          if (!failure.allowed) {
            res.setHeader("Retry-After", String(failure.retryAfterSeconds));
          }
          next(
            new AppError(401, "Invalid email or password", "INVALID_CREDENTIALS"),
          );
          return;
        }

        // Clear failed-attempt counter on successful login (no permanent lockouts).
        await clearRateLimitKey(deps.redis, failKey);

        const user = toAuthUser(record);
        const token = deps.jwt.signAccessToken({
          sub: user.id,
          role: user.role,
        });

        res.status(200).json({ token, user });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
