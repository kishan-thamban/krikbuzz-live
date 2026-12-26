import { Router, type Router as ExpressRouter } from "express";
import {
  askRequestSchema,
  matchIdParamSchema,
  type AskRequest,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import type { AppEnv } from "../lib/env.js";
import { AppError } from "../lib/errors.js";
import { createIpRateLimitMiddleware } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";
import type { AskMatchService } from "../services/ask.js";

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createAskRouter(deps: {
  askService: AskMatchService;
  redis: Redis;
  env: Pick<AppEnv, "askRateLimit">;
}): ExpressRouter {
  const router = Router();

  const askLimiter = createIpRateLimitMiddleware({
    redis: deps.redis,
    prefix: "rl:ask:ip",
    limit: deps.env.askRateLimit.limit,
    windowSeconds: deps.env.askRateLimit.windowSeconds,
  });

  router.post(
    "/api/matches/:id/ask",
    askLimiter,
    validateBody(askRequestSchema),
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const body = req.body as AskRequest;
        const result = await deps.askService.ask(matchId, body.question);

        if (result.outcome === "match_not_found") {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }

        if (result.outcome === "rate_limited") {
          res.setHeader("Retry-After", String(result.retryAfterSeconds ?? 10));
          const message =
            result.limitScope === "ask_daily"
              ? "Daily Ask the Match quota reached. Please try again tomorrow."
              : result.limitScope === "daily"
                ? "Daily AI quota reached. Please try again tomorrow."
                : "AI rate limit reached. Please try again shortly.";
          res.status(429).json({ error: message });
          return;
        }

        if (result.outcome === "unavailable" || !result.answer) {
          if (
            typeof result.retryAfterSeconds === "number" &&
            Number.isFinite(result.retryAfterSeconds) &&
            result.retryAfterSeconds > 0
          ) {
            res.setHeader(
              "Retry-After",
              String(Math.ceil(result.retryAfterSeconds)),
            );
          }
          next(
            new AppError(
              503,
              "Ask the Match is temporarily unavailable. Please try again later.",
              "ASK_UNAVAILABLE",
            ),
          );
          return;
        }

        res.status(200).json({ answer: result.answer });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
