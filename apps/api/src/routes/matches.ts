import { Router, type Router as ExpressRouter } from "express";
import {
  appendNextBall,
  getMatchWithScore,
  listBallsSince,
  listMatchesWithScores,
  MatchCompletedError,
  MatchNotFoundError,
  type PrismaClient,
} from "@krikbuzz/db";
import {
  ballsQuerySchema,
  matchIdParamSchema,
  simulateRequestSchema,
  type DeliveryDraft,
  type SimulateRequest,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { consumeRateLimit } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";

const SIMULATE_RATE_LIMIT = 60;
const SIMULATE_RATE_WINDOW_SECONDS = 60;

function parseMatchId(raw: unknown): string {
  const parsed = matchIdParamSchema.safeParse({ id: raw });
  if (!parsed.success) {
    throw new AppError(400, "Invalid match ID", "INVALID_MATCH_ID");
  }
  return parsed.data.id;
}

function hasExplicitDraft(body: SimulateRequest): boolean {
  if (!body) return false;
  return (
    body.runs !== undefined ||
    body.wideRuns !== undefined ||
    body.noBallRuns !== undefined ||
    body.byeRuns !== undefined ||
    body.legByeRuns !== undefined ||
    body.penaltyRuns !== undefined ||
    body.wicket !== undefined ||
    body.dismissalType !== undefined ||
    body.dismissedBatter !== undefined
  );
}

export function createMatchesRouter(deps: {
  prisma: PrismaClient;
  jwt: JwtHelpers;
  redis?: Redis;
  webPushEnabled?: boolean;
}): ExpressRouter {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });

  router.get("/api/matches", async (_req, res, next) => {
    try {
      const matches = await listMatchesWithScores(deps.prisma);
      res.status(200).json({ matches });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/matches/:id", async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const match = await getMatchWithScore(deps.prisma, matchId);
      if (!match) {
        next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
        return;
      }
      res.status(200).json({ match });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/matches/:id/balls", async (req, res, next) => {
    try {
      const matchId = parseMatchId(req.params["id"]);
      const parsedQuery = ballsQuerySchema.safeParse({
        ...(req.query["since"] !== undefined ? { since: req.query["since"] } : {}),
        ...(req.query["limit"] !== undefined ? { limit: req.query["limit"] } : {}),
        ...(req.query["cycle"] !== undefined ? { cycle: req.query["cycle"] } : {}),
      });

      if (!parsedQuery.success) {
        const details = parsedQuery.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        }));
        next(
          new AppError(400, "Invalid query parameters for balls", "VALIDATION_ERROR", details),
        );
        return;
      }

      const result = await listBallsSince(
        deps.prisma,
        matchId,
        parsedQuery.data.since,
        {
          limit: parsedQuery.data.limit,
          cycle: parsedQuery.data.cycle,
        },
      );
      if (!result.exists) {
        next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
        return;
      }

      res.status(200).json({
        balls: result.balls,
        hasMore: result.hasMore,
        nextSince: result.nextSince,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/api/matches/:id/simulate",
    requireAuth,
    requireRole("admin"),
    validateBody(simulateRequestSchema),
    async (req, res, next) => {
      try {
        if (deps.redis) {
          const adminId = req.user?.id ?? "unknown";
          const rateLimit = await consumeRateLimit(
            deps.redis,
            `rl:simulate:user:${adminId}`,
            SIMULATE_RATE_LIMIT,
            SIMULATE_RATE_WINDOW_SECONDS,
          );
          if (!rateLimit.allowed) {
            res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
            res.status(429).json({
              error: "Simulation rate limit exceeded. Please try again shortly.",
            });
            return;
          }
        }

        const matchId = parseMatchId(req.params["id"]);
        const body = req.body as SimulateRequest;
        const autoLoop = body?.autoLoop ?? matchId === "demo";

        const draft: DeliveryDraft | undefined = hasExplicitDraft(body)
          ? {
              runs: body?.runs ?? 0,
              wideRuns: body?.wideRuns ?? 0,
              noBallRuns: body?.noBallRuns ?? 0,
              byeRuns: body?.byeRuns ?? 0,
              legByeRuns: body?.legByeRuns ?? 0,
              penaltyRuns: body?.penaltyRuns ?? 0,
              wicket: body?.wicket ?? false,
              dismissalType: body?.dismissalType ?? null,
              dismissedBatter: body?.dismissedBatter ?? null,
            }
          : undefined;

        const result = await appendNextBall(deps.prisma, {
          matchId,
          autoLoop,
          wicketPushEnabled: deps.webPushEnabled ?? false,
          draft,
        });

        res.status(201).json({
          ball: result.ball,
          scoreboard: result.scoreboard,
        });
      } catch (err) {
        if (err instanceof MatchNotFoundError) {
          next(new AppError(404, "Match not found", "MATCH_NOT_FOUND"));
          return;
        }
        if (err instanceof MatchCompletedError) {
          next(
            new AppError(409, "Match is already completed", "MATCH_COMPLETED"),
          );
          return;
        }
        if (err instanceof Error && err.message.startsWith("Invalid simulated delivery:")) {
          next(new AppError(400, err.message, "INVALID_DELIVERY"));
          return;
        }
        next(err);
      }
    },
  );

  return router;
}
