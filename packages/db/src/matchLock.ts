import type { MatchStatus, Prisma } from "./generated/prisma/client.js";

export interface LockedMatchRow {
  id: string;
  cycle: number;
  oversLimit: number;
  nextSeq: number;
  status: MatchStatus;
}

/**
 * Acquires an exclusive PostgreSQL row-level lock (`FOR UPDATE`) on the Match row.
 * Both Phase 2 ball insertion and Phase 4 prediction submission must call this
 * inside a `prisma.$transaction(...)` so prediction over-locking and ball insertion
 * serialize deterministically on the exact same lock under READ COMMITTED.
 */
export async function lockMatchRow(
  tx: Prisma.TransactionClient,
  matchId: string,
): Promise<LockedMatchRow> {
  const rows = await tx.$queryRaw<LockedMatchRow[]>`
    SELECT "id", "cycle", "oversLimit", "nextSeq", "status"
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
