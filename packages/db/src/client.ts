import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

export function createPrismaClient(databaseUrl: string): PrismaClient {
  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error("createPrismaClient requires a non-empty databaseUrl");
  }
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
  });
  return new PrismaClient({ adapter });
}
