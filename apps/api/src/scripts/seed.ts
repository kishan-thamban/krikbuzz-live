import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { MatchStatus, UserRole, type PrismaClient } from "@krikbuzz/db";
import { createPrismaClient } from "../lib/prisma.js";
import { hashPassword } from "../lib/password.js";

export interface SeedOptions {
  adminEmail?: string;
  adminPassword?: string;
  adminName?: string;
  fanEmail?: string;
  fanPassword?: string;
  fanName?: string;
}

export interface SeedResult {
  demoMatchId: string;
  adminAction: "skipped" | "created" | "preserved";
  fanAction: "skipped" | "created" | "preserved";
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export async function runSeed(
  prisma: PrismaClient,
  options: SeedOptions = {},
): Promise<SeedResult> {
  // Idempotent demo match seed: empty update ensures active nextSeq/cycle are NEVER reset.
  const demoMatch = await prisma.match.upsert({
    where: { id: "demo" },
    create: {
      id: "demo",
      name: "IND vs AUS — Live Demo",
      teamA: "India",
      teamB: "Australia",
      status: MatchStatus.LIVE,
      competition: "Krikbuzz Live Demo",
      externalId: "demo",
      oversLimit: 20,
      nextSeq: 1,
      cycle: 1,
    },
    update: {},
  });

  let adminAction: SeedResult["adminAction"] = "skipped";
  if (options.adminEmail || options.adminPassword) {
    if (!options.adminEmail || !options.adminPassword) {
      throw new Error(
        "Both SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be provided together",
      );
    }
    const email = normalizeEmail(options.adminEmail);
    const name = options.adminName?.trim() || "Match Admin";
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true, role: true },
    });

    if (existing) {
      if (existing.role !== UserRole.ADMIN) {
        // NEVER silently promote an existing FAN account to ADMIN on email collision.
        throw new Error(
          `Refusing to promote existing ${existing.role} account (${email}) to ADMIN during seed. Use an explicit promotion flow instead.`,
        );
      }
      // Preserve existing ADMIN credentials untouched on re-run.
      adminAction = "preserved";
    } else {
      const passwordHash = await hashPassword(options.adminPassword);
      await prisma.user.create({
        data: { email, name, passwordHash, role: UserRole.ADMIN },
        select: { id: true },
      });
      adminAction = "created";
    }
  }

  let fanAction: SeedResult["fanAction"] = "skipped";
  if (options.fanEmail || options.fanPassword) {
    if (!options.fanEmail || !options.fanPassword) {
      throw new Error(
        "Both SEED_FAN_EMAIL and SEED_FAN_PASSWORD must be provided together",
      );
    }
    const email = normalizeEmail(options.fanEmail);
    const name = options.fanName?.trim() || "Demo Fan";
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      fanAction = "preserved";
    } else {
      const passwordHash = await hashPassword(options.fanPassword);
      await prisma.user.create({
        data: { email, name, passwordHash, role: UserRole.FAN },
        select: { id: true },
      });
      fanAction = "created";
    }
  }

  return {
    demoMatchId: demoMatch.id,
    adminAction,
    fanAction,
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  loadDotenv({ override: false });
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run seed");
  }
  const prisma = createPrismaClient(databaseUrl);
  runSeed(prisma, {
    adminEmail: process.env["SEED_ADMIN_EMAIL"],
    adminPassword: process.env["SEED_ADMIN_PASSWORD"],
    adminName: process.env["SEED_ADMIN_NAME"],
    fanEmail: process.env["SEED_FAN_EMAIL"],
    fanPassword: process.env["SEED_FAN_PASSWORD"],
    fanName: process.env["SEED_FAN_NAME"],
  })
    .then((result) => {
      console.log("Seed completed:", result);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
