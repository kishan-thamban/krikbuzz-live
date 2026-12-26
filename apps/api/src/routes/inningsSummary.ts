import { Router, type Router as ExpressRouter } from "express";
import {
  inningsHistoryQuerySchema,
  inningsSummaryQuerySchema,
  matchIdParamSchema,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { AppError } from "../lib/errors.js";
import { createIpRateLimitMiddleware } from "../middleware/rateLimit.js";
import type { InningsSummaryService } from "../services/inningsSummary.js";

const SUMMARY_IP_RATE_LIMIT = 60;
const SUMMARY_IP_RATE_WINDOW_SECONDS = 60;

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createInningsSummaryRouter(deps: {
  inningsSummaryService: InningsSummaryService;
  redis?: Redis;
}): ExpressRouter {
  const router = Router();
  const summaryLimiter = deps.redis
    ? createIpRateLimitMiddleware({
        redis: deps.redis,
        prefix: "rl:summary:ip",
        limit: SUMMARY_IP_RATE_LIMIT,
        windowSeconds: SUMMARY_IP_RATE_WINDOW_SECONDS,
      })
    : undefined;
  const middlewares = summaryLimiter ? [summaryLimiter] : [];

  router.get("/api/matches/:id/innings-history", ...middlewares, async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const parsedQuery = inningsHistoryQuerySchema.safeParse({
        ...(req.query["limit"] !== undefined ? { limit: req.query["limit"] } : {}),
      });
      if (!parsedQuery.success) {
        const details = parsedQuery.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        }));
        next(
          new AppError(
            400,
            "Invalid query parameters for innings history",
            "VALIDATION_ERROR",
            details,
          ),
        );
        return;
      }

      const history = await deps.inningsSummaryService.listHistory(
        matchId,
        parsedQuery.data.limit,
      );
      if (!history) {
        next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
        return;
      }

      res.status(200).json(history);
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/matches/:id/innings-summary", ...middlewares, async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const parsedQuery = inningsSummaryQuerySchema.safeParse({
        innings: req.query["innings"],
        ...(req.query["cycle"] !== undefined ? { cycle: req.query["cycle"] } : {}),
      });
      if (!parsedQuery.success) {
        const details = parsedQuery.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        }));
        next(
          new AppError(
            400,
            "Invalid query parameters for innings summary",
            "VALIDATION_ERROR",
            details,
          ),
        );
        return;
      }

      const result = await deps.inningsSummaryService.getSummary(matchId, {
        innings: parsedQuery.data.innings,
        cycle: parsedQuery.data.cycle,
      });
      if (!result) {
        next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
        return;
      }

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
