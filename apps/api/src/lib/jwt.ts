import jwt, { type SignOptions } from "jsonwebtoken";
import type { UserRole } from "@krikbuzz/shared";
import type { AppEnv } from "./env.js";

export const JWT_ISSUER = "krikbuzz-live";
export const JWT_AUDIENCE = "krikbuzz-live-client";

export interface AccessTokenClaims {
  sub: string;
  role: UserRole;
  tokenVersion: number;
}

export interface JwtHelpers {
  signAccessToken(claims: AccessTokenClaims): string;
  verifyAccessToken(token: string): AccessTokenClaims;
}

export function createJwtHelpers(
  env: Pick<AppEnv, "jwtSecret" | "jwtExpiresIn">,
): JwtHelpers {
  return {
    signAccessToken(claims: AccessTokenClaims): string {
      const options: SignOptions = {
        algorithm: "HS256",
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: env.jwtExpiresIn as SignOptions["expiresIn"],
      };
      return jwt.sign(
        { sub: claims.sub, role: claims.role, tokenVersion: claims.tokenVersion },
        env.jwtSecret,
        options,
      );
    },

    verifyAccessToken(token: string): AccessTokenClaims {
      const decoded = jwt.verify(token, env.jwtSecret, {
        algorithms: ["HS256"],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });

      if (
        typeof decoded !== "object" ||
        decoded === null ||
        typeof decoded.sub !== "string" ||
        decoded.sub.length === 0 ||
        (decoded.role !== "fan" && decoded.role !== "admin") ||
        typeof decoded.tokenVersion !== "number" ||
        !Number.isInteger(decoded.tokenVersion) ||
        decoded.tokenVersion < 0
      ) {
        throw new Error("Invalid access token claims");
      }

      return {
        sub: decoded.sub,
        role: decoded.role,
        tokenVersion: decoded.tokenVersion,
      };
    },
  };
}
