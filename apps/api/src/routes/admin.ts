import { Router, type Router as ExpressRouter } from "express";
import { listFailedOutboxEvents, type PrismaClient } from "@krikbuzz/db";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";

const failedOutboxQuerySchema = z.object({
  matchId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export function createAdminRouter(deps: {
  prisma: PrismaClient;
  jwt: JwtHelpers;
}): ExpressRouter {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware({
    jwt: deps.jwt,
    prisma: deps.prisma,
  });

  // Admin-only read-only inspection of permanently FAILED outbox events.
  router.get(
    "/api/admin/outbox/failed",
    requireAuth,
    requireRole("admin"),
    async (req, res, next) => {
      try {
        const parsed = failedOutboxQuerySchema.safeParse({
          matchId: req.query["matchId"],
          limit: req.query["limit"],
        });
        if (!parsed.success) {
          const details = parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          }));
          next(
            new AppError(400, "Invalid query parameters", "VALIDATION_ERROR", details),
          );
          return;
        }

        const events = await listFailedOutboxEvents(deps.prisma, parsed.data);
        res.status(200).json({ events });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
