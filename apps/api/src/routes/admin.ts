import { Router, type Router as ExpressRouter } from "express";
import {
  getOutboxEventById,
  listFailedOutboxEvents,
  requeueFailedOutboxEvent,
  type PrismaClient,
} from "@krikbuzz/db";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";
import { createAuthMiddleware } from "../middleware/auth.js";

const failedOutboxQuerySchema = z.object({
  matchId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const outboxIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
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

  // Inspect a single outbox event before deciding to recover/retry it.
  router.get(
    "/api/admin/outbox/failed/:id",
    requireAuth,
    requireRole("admin"),
    async (req, res, next) => {
      try {
        const parsed = outboxIdParamSchema.safeParse({ id: req.params["id"] });
        if (!parsed.success) {
          next(new AppError(400, "Invalid outbox event ID", "INVALID_EVENT_ID"));
          return;
        }

        const event = await getOutboxEventById(deps.prisma, parsed.data.id);
        if (!event) {
          next(new AppError(404, "Outbox event not found", "OUTBOX_NOT_FOUND"));
          return;
        }

        res.status(200).json({ event });
      } catch (err) {
        next(err);
      }
    },
  );

  // Safely requeue a permanently FAILED outbox event without altering seq/eventId/Ball.
  router.post(
    "/api/admin/outbox/:id/retry",
    requireAuth,
    requireRole("admin"),
    async (req, res, next) => {
      try {
        const parsed = outboxIdParamSchema.safeParse({ id: req.params["id"] });
        if (!parsed.success) {
          next(new AppError(400, "Invalid outbox event ID", "INVALID_EVENT_ID"));
          return;
        }

        const result = await requeueFailedOutboxEvent(deps.prisma, {
          eventId: parsed.data.id,
          requestedBy: req.user?.id ?? "unknown-admin",
        });

        if (result.outcome === "not_found") {
          next(new AppError(404, "Outbox event not found", "OUTBOX_NOT_FOUND"));
          return;
        }

        if (result.outcome === "active_lease") {
          next(
            new AppError(
              409,
              "Outbox event currently holds an active processing lease",
              "OUTBOX_ACTIVE_LEASE",
            ),
          );
          return;
        }

        if (result.outcome === "invalid_state") {
          next(
            new AppError(
              409,
              "Outbox event is in a non-recoverable state (let relay reclaim expired leases)",
              "OUTBOX_INVALID_STATE",
            ),
          );
          return;
        }

        console.info(
          JSON.stringify({
            level: "info",
            event: "outbox_recovery_requested",
            outboxId: result.event.id,
            matchId: result.event.matchId,
            seq: result.event.seq,
            outcome: result.outcome,
            previousAttempts:
              result.outcome === "requeued" ? result.previousAttempts : result.event.attempts,
            requestedBy: req.user?.id ?? "unknown-admin",
          }),
        );

        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
