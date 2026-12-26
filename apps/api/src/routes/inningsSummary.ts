import { Router, type Router as ExpressRouter } from "express";
import {
  inningsHistoryQuerySchema,
  inningsSummaryQuerySchema,
  matchIdParamSchema,
} from "@krikbuzz/shared";
import { AppError } from "../lib/errors.js";
import type { InningsSummaryService } from "../services/inningsSummary.js";

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createInningsSummaryRouter(deps: {
  inningsSummaryService: InningsSummaryService;
}): ExpressRouter {
  const router = Router();

  router.get("/api/matches/:id/innings-history", async (req, res, next) => {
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

  router.get("/api/matches/:id/innings-summary", async (req, res, next) => {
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
