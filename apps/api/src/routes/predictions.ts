import { Router, type Router as ExpressRouter } from "express";
import {
  DuplicatePredictionError,
  getMatchLeaderboard,
  InvalidPredictionOverError,
  listUserMatchPredictions,
  MatchNotFoundError,
  PredictionLockedError,
  PredictionNotEligibleError,
  submitPrediction,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  leaderboardQuerySchema,
  matchIdParamSchema,
  predictionRequestSchema,
  type PredictionRequest,
} from "@krikbuzz/shared";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

export function createPredictionsRouter(deps: {
  prisma: PrismaClient;
  jwt: JwtHelpers;
}): ExpressRouter {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });

  // Require authenticated FAN users to submit predictions.
  router.post(
    "/api/matches/:id/predictions",
    requireAuth,
    requireRole("fan"),
    validateBody(predictionRequestSchema),
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const body = req.body as PredictionRequest;
        const userId = req.user?.id;
        if (!userId) {
          next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
          return;
        }

        const prediction = await submitPrediction(deps.prisma, {
          userId,
          matchId,
          innings: body.innings,
          over: body.over,
          bucket: body.bucket,
        });

        res.status(201).json({ prediction });
      } catch (err) {
        if (err instanceof MatchNotFoundError) {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }
        if (err instanceof InvalidPredictionOverError) {
          next(new AppError(400, err.message, "INVALID_OVER"));
          return;
        }
        if (err instanceof PredictionLockedError) {
          next(new AppError(409, err.message, "PREDICTION_LOCKED"));
          return;
        }
        if (err instanceof PredictionNotEligibleError) {
          next(new AppError(409, err.message, "PREDICTION_NOT_ELIGIBLE"));
          return;
        }
        if (err instanceof DuplicatePredictionError) {
          next(new AppError(409, err.message, "DUPLICATE_PREDICTION"));
          return;
        }
        next(err);
      }
    },
  );

  // Authenticated endpoint returning only the current user's own persisted
  // predictions for a match/cycle (defaults to the active cycle).
  router.get(
    "/api/matches/:id/predictions/me",
    requireAuth,
    async (req, res, next) => {
      try {
        const matchId = parseMatchId(req.params["id"]);
        const userId = req.user?.id;
        if (!userId) {
          next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
          return;
        }

        const rawCycle = req.query["cycle"];
        const parsedQuery = leaderboardQuerySchema.safeParse(
          rawCycle === undefined ? {} : { cycle: rawCycle },
        );
        if (!parsedQuery.success) {
          const details = parsedQuery.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          }));
          next(
            new AppError(400, "Invalid query parameter 'cycle'", "VALIDATION_ERROR", details),
          );
          return;
        }

        const result = await listUserMatchPredictions(deps.prisma, {
          matchId,
          userId,
          cycle: parsedQuery.data.cycle,
        });
        if (!result.exists) {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }

        res.status(200).json({
          matchId,
          cycle: result.cycle,
          predictions: result.predictions,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Public leaderboard aggregated across settled predictions (cumulative by default; optional ?cycle=).
  router.get("/api/matches/:id/leaderboard", async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const rawCycle = req.query["cycle"];
      const parsedQuery = leaderboardQuerySchema.safeParse(
        rawCycle === undefined ? {} : { cycle: rawCycle },
      );

      if (!parsedQuery.success) {
        const details = parsedQuery.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        }));
        next(
          new AppError(400, "Invalid query parameter 'cycle'", "VALIDATION_ERROR", details),
        );
        return;
      }

      const leaderboard = await getMatchLeaderboard(deps.prisma, matchId, {
        cycle: parsedQuery.data.cycle,
      });

      if (!leaderboard.exists) {
        next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
        return;
      }

      res.status(200).json({
        matchId,
        cycle: leaderboard.cycle,
        leaderboard: leaderboard.entries,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
