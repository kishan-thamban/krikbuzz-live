import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

/**
 * Conservative PostgreSQL pool settings sized for a single Render Free instance
 * running API + embedded worker against Neon pooled connections.
 */
export const DEFAULT_PG_POOL_OPTIONS = {
  max: 5,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
} as const;

export function createPrismaClient(databaseUrl: string): PrismaClient {
  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error("createPrismaClient requires a non-empty databaseUrl");
  }
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    ...DEFAULT_PG_POOL_OPTIONS,
  });
  return new PrismaClient({ adapter });
}
