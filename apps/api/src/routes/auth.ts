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
import {
  AUTH_USER_SELECT,
  createAuthMiddleware,
  toAuthUser,
} from "../middleware/auth.js";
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
  const { requireAuth } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });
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
          select: AUTH_USER_SELECT,
        });

        const user = toAuthUser(created);
        const token = deps.jwt.signAccessToken({
          sub: user.id,
          role: user.role,
          tokenVersion: created.tokenVersion,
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
            ...AUTH_USER_SELECT,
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
          tokenVersion: record.tokenVersion,
        });

        res.status(200).json({ token, user });
      } catch (err) {
        next(err);
      }
    },
  );

  // Authoritative session verification endpoint returning ONLY the public user object.
  router.get("/api/auth/me", requireAuth, (req, res, next) => {
    if (!req.user) {
      next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
      return;
    }
    res.status(200).json({ user: req.user });
  });

  // Token revocation via conditional tokenVersion increment.
  // Design note: incrementing tokenVersion invalidates ALL active sessions/JWTs for this user.
  // Filtering on the verified tokenVersion ensures concurrent duplicate logouts are idempotent.
  router.post("/api/auth/logout", requireAuth, async (req, res, next) => {
    try {
      const userId = req.user?.id;
      const expectedVersion = req.authTokenVersion;
      if (!userId || expectedVersion === undefined) {
        next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
        return;
      }

      await deps.prisma.user.updateMany({
        where: { id: userId, tokenVersion: expectedVersion },
        data: { tokenVersion: { increment: 1 } },
      });

      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
