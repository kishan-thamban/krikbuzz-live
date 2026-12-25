import { Router, type Router as ExpressRouter } from "express";
import {
  deletePushSubscription,
  listUserMatchPushSubscriptions,
  PushSubscriptionLimitError,
  upsertPushSubscription,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  matchIdParamSchema,
  pushSubscriptionSchema,
  pushUnsubscribeSchema,
  type PushSubscriptionInput,
  type PushUnsubscribeInput,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import type { AppEnv } from "../lib/env.js";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { consumeRateLimit } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";

const PUSH_MUTATION_RATE_LIMIT = 10;
const PUSH_MUTATION_WINDOW_SECONDS = 60;

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createPushRouter(deps: {
  prisma: PrismaClient;
  redis: Redis;
  jwt: JwtHelpers;
  webPush: AppEnv["webPush"];
}): ExpressRouter {
  const router = Router();
  const { requireAuth } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });

  // Public, secret-free VAPID configuration (never exposes private key or subject).
  router.get("/api/push/config", (_req, res) => {
    res.status(200).json({
      enabled: deps.webPush.enabled,
      publicKey: deps.webPush.enabled ? deps.webPush.publicKey : null,
    });
  });

  router.get(
    "/api/matches/:id/push-subscriptions/me",
    requireAuth,
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const userId = req.user?.id;
        if (!userId) {
          next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
          return;
        }

        const match = await deps.prisma.match.findUnique({
          where: { id: matchId },
          select: { id: true },
        });
        if (!match) {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }

        const subs = await listUserMatchPushSubscriptions(deps.prisma, {
          userId,
          matchId,
        });
        res.status(200).json({
          subscribed: subs.length > 0,
          endpoints: subs.map((s) => s.endpoint),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    "/api/matches/:id/push-subscriptions",
    requireAuth,
    validateBody(pushSubscriptionSchema),
    async (req, res, next) => {
      try {
        if (!deps.webPush.enabled) {
          next(
            new AppError(
              503,
              "Wicket push notifications are not enabled on this server.",
              "PUSH_UNAVAILABLE",
            ),
          );
          return;
        }

        const matchId = parseMatchId(req.params["id"]);
        const userId = req.user?.id;
        if (!userId) {
          next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
          return;
        }

        // Per-user atomic Redis rate limit (fails closed with 503 if Redis is unavailable).
        const rateLimit = await consumeRateLimit(
          deps.redis,
          `rl:push:user:${userId}`,
          PUSH_MUTATION_RATE_LIMIT,
          PUSH_MUTATION_WINDOW_SECONDS,
        );
        if (!rateLimit.allowed) {
          res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
          res.status(429).json({
            error: "Too many push subscription updates. Please try again later.",
          });
          return;
        }

        const match = await deps.prisma.match.findUnique({
          where: { id: matchId },
          select: { id: true },
        });
        if (!match) {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }

        const body = req.body as PushSubscriptionInput;
        const { subscription, created } = await upsertPushSubscription(
          deps.prisma,
          {
            userId,
            matchId,
            endpoint: body.endpoint,
            p256dh: body.keys.p256dh,
            auth: body.keys.auth,
          },
        );

        res.status(created ? 201 : 200).json({
          subscription: {
            id: subscription.id,
            matchId: subscription.matchId,
            endpoint: subscription.endpoint,
          },
          duplicate: !created,
        });
      } catch (err) {
        if (err instanceof PushSubscriptionLimitError) {
          next(new AppError(429, err.message, "PUSH_SUBSCRIPTION_LIMIT"));
          return;
        }
        next(err);
      }
    },
  );

  router.delete(
    "/api/matches/:id/push-subscriptions",
    requireAuth,
    validateBody(pushUnsubscribeSchema),
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const userId = req.user?.id;
        if (!userId) {
          next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
          return;
        }

        // Per-user atomic Redis rate limit (fails closed with 503 if Redis is unavailable).
        const rateLimit = await consumeRateLimit(
          deps.redis,
          `rl:push:user:${userId}`,
          PUSH_MUTATION_RATE_LIMIT,
          PUSH_MUTATION_WINDOW_SECONDS,
        );
        if (!rateLimit.allowed) {
          res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
          res.status(429).json({
            error: "Too many push subscription updates. Please try again later.",
          });
          return;
        }

        const body = req.body as PushUnsubscribeInput;
        const removed = await deletePushSubscription(deps.prisma, {
          userId,
          matchId,
          endpoint: body.endpoint,
        });

        res.status(200).json({ removed });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
