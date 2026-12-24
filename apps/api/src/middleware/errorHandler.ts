import type { NextFunction, Request, Response } from "express";
import type { AppEnv } from "../lib/env.js";
import { AppError } from "../lib/errors.js";

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: "Not found" });
}

interface HttpLikeError {
  status?: number;
  statusCode?: number;
  type?: string;
  code?: string;
  message?: string;
}

export function createErrorHandler(env: Pick<AppEnv, "nodeEnv">) {
  return (
    err: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction,
  ): void => {
    if (err instanceof AppError) {
      if (
        err.code === "RATE_LIMIT_UNAVAILABLE" &&
        "retryAfterSeconds" in err &&
        typeof (err as { retryAfterSeconds?: unknown }).retryAfterSeconds === "number"
      ) {
        res.setHeader(
          "Retry-After",
          String((err as { retryAfterSeconds: number }).retryAfterSeconds),
        );
      }
      const body: Record<string, unknown> = { error: err.message };
      if (err.details !== undefined) {
        body.details = err.details;
      }
      res.status(err.statusCode).json(body);
      return;
    }

    const maybeHttp =
      typeof err === "object" && err !== null ? (err as HttpLikeError) : null;

    if (maybeHttp?.type === "entity.too.large" || maybeHttp?.status === 413) {
      res.status(413).json({ error: "Request payload too large" });
      return;
    }

    if (err instanceof SyntaxError && maybeHttp?.status === 400) {
      res.status(400).json({ error: "Invalid JSON payload" });
      return;
    }

    if (maybeHttp?.code === "P2002") {
      res.status(409).json({ error: "Resource conflict" });
      return;
    }

    if (env.nodeEnv !== "test") {
      console.error("Unhandled API error:", err);
    }

    res.status(500).json({
      error: "Internal server error",
    });
  };
}
