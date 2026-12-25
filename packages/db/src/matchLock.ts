import type { MatchStatus, Prisma } from "./generated/prisma/client.js";

export interface LockedMatchRow {
  id: string;
  name: string;
  status: MatchStatus;
  teamA: string;
  teamB: string;
  oversLimit: number;
  cycle: number;
  nextSeq: number;
  competition: string | null;
  externalId: string | null;
  startTime: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Acquires an exclusive PostgreSQL row-level lock (`FOR UPDATE`) on the Match row.
 * Both Phase 2 ball insertion and Phase 4 prediction submission must call this
 * inside a `prisma.$transaction(...)` so prediction over-locking and ball insertion
 * serialize deterministically on the exact same lock under READ COMMITTED.
 *
 * Selects the Match columns needed by callers so they do not need a redundant
 * follow-up `match.findUnique` round-trip inside the same transaction.
 */
export async function lockMatchRow(
  tx: Prisma.TransactionClient,
  matchId: string,
): Promise<LockedMatchRow> {
  const rows = await tx.$queryRaw<LockedMatchRow[]>`
    SELECT "id", "name", "status", "teamA", "teamB", "oversLimit", "cycle", "nextSeq",
           "competition", "externalId", "startTime", "createdAt", "updatedAt"
    FROM "Match"
    WHERE "id" = ${matchId}
    FOR UPDATE
  `;

  const match = rows[0];
  if (!match) {
    throw new Error(`Match not found: ${matchId}`);
  }
  return match;
}

/**
 * Advances `Match.nextSeq` by 1 and updates `cycle` and `status` in ONE atomic
 * conditional `UPDATE ... RETURNING` inside a transaction that already holds
 * the Match row lock. Any error before commit rolls back `nextSeq` atomically
 * so failed deliveries never consume sequence numbers.
 */
export async function advanceAndUpdateMatch(
  tx: Prisma.TransactionClient,
  params: {
    matchId: string;
    expectedNextSeq: number;
    cycle: number;
    status: MatchStatus;
  },
): Promise<LockedMatchRow> {
  const rows = await tx.$queryRaw<LockedMatchRow[]>`
    UPDATE "Match"
    SET
      "nextSeq" = ${params.expectedNextSeq + 1},
      "cycle" = ${params.cycle},
      "status" = ${params.status}::"MatchStatus",
      "updatedAt" = NOW()
    WHERE "id" = ${params.matchId} AND "nextSeq" = ${params.expectedNextSeq}
    RETURNING "id", "name", "status", "teamA", "teamB", "oversLimit", "cycle", "nextSeq",
              "competition", "externalId", "startTime", "createdAt", "updatedAt"
  `;

  const updated = rows[0];
  if (!updated) {
    throw new Error(
      `Failed to advance nextSeq for match ${params.matchId} (expected ${params.expectedNextSeq})`,
    );
  }
  return updated;
}

/**
 * Advances `Match.nextSeq` by 1 inside an active transaction that already holds
 * the Match row lock. Any error before commit rolls back `nextSeq` atomically
 * so failed deliveries never consume sequence numbers.
 */
export async function advanceMatchNextSeq(
  tx: Prisma.TransactionClient,
  matchId: string,
  expectedNextSeq: number,
): Promise<void> {
  const updated = await tx.$executeRaw`
    UPDATE "Match"
    SET "nextSeq" = ${expectedNextSeq + 1}, "updatedAt" = NOW()
    WHERE "id" = ${matchId} AND "nextSeq" = ${expectedNextSeq}
  `;

  if (updated !== 1) {
    throw new Error(
      `Failed to advance nextSeq for match ${matchId} (expected ${expectedNextSeq})`,
    );
  }
}
