import { Router, type Router as ExpressRouter } from "express";
import {
  createApprovedChatMessage,
  listApprovedChatMessages,
  markOutboxPublishedIfPending,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  chatHistoryQuerySchema,
  chatRequestSchema,
  getMatchEventsChannel,
  matchIdParamSchema,
  type ChatRequest,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import type { AppEnv } from "../lib/env.js";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { consumeSharedLlmQuota } from "../middleware/llmQuota.js";
import { consumeRateLimit } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";
import {
  preCheckChatMessage,
  runModerationSafely,
  type ModerationProvider,
} from "../services/moderation.js";

const CHAT_RATE_LIMIT = 5;
const CHAT_RATE_WINDOW_SECONDS = 10;

function getSafeErrorInfo(err: unknown): { errorName: string; errorCode?: string } {
  if (err instanceof Error) {
    const rawCode = (err as { code?: unknown }).code;
    const errorCode =
      typeof rawCode === "string" && /^[A-Z0-9_]{1,40}$/i.test(rawCode)
        ? rawCode
        : undefined;
    const errorName = /^[A-Za-z0-9_]{1,64}$/.test(err.name) ? err.name : "Error";
    return errorCode ? { errorName, errorCode } : { errorName };
  }
  return { errorName: "UnknownError" };
}

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createChatRouter(deps: {
  prisma: PrismaClient;
  redis: Redis;
  jwt: JwtHelpers;
  moderationProvider: ModerationProvider;
  moderationTimeoutMs: number;
  llmRateLimit?: Pick<AppEnv["llmRateLimit"], "rpmLimit" | "dailyLimit">;
}): ExpressRouter {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });

  router.get("/api/matches/:id/chat", async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const queryParsed = chatHistoryQuerySchema.safeParse(req.query);
      if (!queryParsed.success) {
        next(
          new AppError(400, "Invalid chat history query parameters", "VALIDATION_ERROR"),
        );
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

      const messages = await listApprovedChatMessages(
        deps.prisma,
        matchId,
        queryParsed.data.limit,
      );
      res.status(200).json({ messages });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/api/matches/:id/chat",
    requireAuth,
    requireRole("fan"),
    validateBody(chatRequestSchema),
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const body = req.body as ChatRequest;
        const user = req.user;
        if (!user) {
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

        // Cross-instance rate limit via Redis atomic Lua script: 5 msgs / 10s / user.
        const rateLimit = await consumeRateLimit(
          deps.redis,
          `rl:chat:user:${user.id}`,
          CHAT_RATE_LIMIT,
          CHAT_RATE_WINDOW_SECONDS,
        );
        if (!rateLimit.allowed) {
          res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
          res.status(429).json({
            error: "Rate limit exceeded. Maximum 5 chat messages per 10 seconds.",
          });
          return;
        }

        // Deterministic pre-check and unconfigured check BEFORE consuming shared LLM quota.
        const preCheck = preCheckChatMessage(body.text);
        if (preCheck && preCheck.status === "blocked") {
          next(
            new AppError(
              422,
              "Message blocked by moderation policy",
              "MODERATION_BLOCKED",
              { reason: preCheck.reason },
            ),
          );
          return;
        }

        if (deps.moderationProvider.name === "unconfigured") {
          next(
            new AppError(
              503,
              "Chat moderation is temporarily unavailable. Please try again later.",
              "MODERATION_UNAVAILABLE",
            ),
          );
          return;
        }

        // Shared atomic API-side LLM RPM + daily budget check (fails closed on Redis outage or exhaustion).
        if (deps.llmRateLimit) {
          const llmQuota = await consumeSharedLlmQuota(deps.redis, {
            rpmLimit: deps.llmRateLimit.rpmLimit,
            dailyLimit: deps.llmRateLimit.dailyLimit,
          });
          if (!llmQuota.allowed) {
            res.setHeader("Retry-After", String(llmQuota.retryAfterSeconds));
            res.status(503).json({
              error: "Chat moderation is temporarily unavailable. Please try again later.",
            });
            return;
          }
        }

        // Moderate BEFORE persisting or broadcasting. Fail closed on error/outage.
        const decision = await runModerationSafely(
          deps.moderationProvider,
          body.text,
          deps.moderationTimeoutMs,
        );

        if (decision.status === "blocked") {
          next(
            new AppError(
              422,
              "Message blocked by moderation policy",
              "MODERATION_BLOCKED",
              { reason: decision.reason },
            ),
          );
          return;
        }

        if (decision.status === "unavailable") {
          if (
            typeof decision.retryAfterSeconds === "number" &&
            Number.isFinite(decision.retryAfterSeconds) &&
            decision.retryAfterSeconds > 0
          ) {
            res.setHeader(
              "Retry-After",
              String(Math.ceil(decision.retryAfterSeconds)),
            );
          }
          next(
            new AppError(
              503,
              "Chat moderation is temporarily unavailable. Please try again later.",
              "MODERATION_UNAVAILABLE",
            ),
          );
          return;
        }

        // Persist message + non-ball OutboxEvent atomically before publishing.
        const created = await createApprovedChatMessage(deps.prisma, {
          matchId,
          userId: user.id,
          userName: user.name,
          text: body.text,
        });

        // Fast-path Redis broadcast; if publish fails, the PENDING OutboxEvent
        // ensures the worker relay delivers it reliably.
        try {
          await deps.redis.publish(
            getMatchEventsChannel(matchId),
            JSON.stringify(created.streamEvent),
          );
          await markOutboxPublishedIfPending(deps.prisma, created.outboxEventId);
        } catch (err) {
          console.error(
            JSON.stringify({
              level: "warn",
              event: "chat_fast_publish_failed",
              matchId,
              messageId: created.message.id,
              outboxId: created.outboxEventId,
              ...getSafeErrorInfo(err),
            }),
          );
        }

        res.status(201).json({ message: created.message });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
