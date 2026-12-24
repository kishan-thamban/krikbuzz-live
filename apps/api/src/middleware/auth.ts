import type { NextFunction, Request, Response } from "express";
import type { PrismaClient } from "@krikbuzz/db";
import { dbToRole, type AuthUser, type UserRole } from "@krikbuzz/shared";
import { AppError } from "../lib/errors.js";
import type { JwtHelpers } from "../lib/jwt.js";

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      authTokenVersion?: number;
    }
  }
}

export const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  createdAt: true,
} as const;

export const AUTH_USER_SELECT = {
  ...PUBLIC_USER_SELECT,
  tokenVersion: true,
} as const;

export function toAuthUser(user: {
  id: string;
  email: string;
  name: string;
  role: "FAN" | "ADMIN";
  createdAt: Date;
}): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: dbToRole(user.role),
    createdAt: user.createdAt.toISOString(),
  };
}

export function createAuthMiddleware(deps: {
  jwt: JwtHelpers;
  prisma: PrismaClient;
}) {
  async function requireAuth(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
      return;
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (token.length === 0) {
      next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
      return;
    }

    let claims;
    try {
      claims = deps.jwt.verifyAccessToken(token);
    } catch {
      next(new AppError(401, "Invalid or expired token", "UNAUTHORIZED"));
      return;
    }

    // Load authoritative user record so deleted, demoted, or logged-out users lose access immediately.
    const user = await deps.prisma.user.findUnique({
      where: { id: claims.sub },
      select: AUTH_USER_SELECT,
    });

    if (!user) {
      next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
      return;
    }

    if (claims.tokenVersion !== user.tokenVersion) {
      next(new AppError(401, "Invalid or expired token", "UNAUTHORIZED"));
      return;
    }

    req.user = toAuthUser(user);
    req.authTokenVersion = user.tokenVersion;
    next();
  }

  function requireRole(...allowedRoles: UserRole[]) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) {
        next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
        return;
      }
      if (!allowedRoles.includes(req.user.role)) {
        next(new AppError(403, "Forbidden", "FORBIDDEN"));
        return;
      }
      next();
    };
  }

  return { requireAuth, requireRole };
}
