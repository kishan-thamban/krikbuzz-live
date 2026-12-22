import type { PrismaClient } from "./generated/prisma/client.js";

export interface ClaimedOutboxEvent {
  id: string;
  matchId: string;
  eventType: string;
  aggregateId: string;
  seq: number | null;
  payload: unknown;
  status: "PROCESSING";
  attempts: number;
  leaseOwner: string;
  leaseExpiresAt: Date;
  createdAt: Date;
}

export interface ClaimOutboxOptions {
  workerId: string;
  leaseSeconds: number;
  limit: number;
}

/**
 * Concurrency-safe head-of-line claim for ordered ball events (seq IS NOT NULL).
 * - Uses FOR UPDATE OF o SKIP LOCKED strictly on the base table (no DISTINCT ON).
 * - Excludes any event whose match has an earlier unpublished (PENDING, PROCESSING,
 *   or FAILED) seq event, guaranteeing strict per-match sequence ordering.
 * - Reclaims expired PROCESSING leases after worker crashes.
 */
export async function claimBallOutboxEvents(
  prisma: PrismaClient,
  options: ClaimOutboxOptions,
): Promise<ClaimedOutboxEvent[]> {
  return prisma.$queryRaw<ClaimedOutboxEvent[]>`
    WITH candidate AS (
      SELECT o."id"
      FROM "OutboxEvent" o
      WHERE o."seq" IS NOT NULL
        AND (
          (o."status" = 'PENDING' AND o."availableAt" <= NOW())
          OR (o."status" = 'PROCESSING' AND o."leaseExpiresAt" < NOW())
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "OutboxEvent" prev
          WHERE prev."matchId" = o."matchId"
            AND prev."seq" IS NOT NULL
            AND prev."seq" < o."seq"
            AND prev."status" <> 'PUBLISHED'
        )
      ORDER BY o."availableAt" ASC, o."seq" ASC
      LIMIT ${options.limit}
      FOR UPDATE OF o SKIP LOCKED
    )
    UPDATE "OutboxEvent" o
    SET
      "status" = 'PROCESSING',
      "leaseOwner" = ${options.workerId},
      "leaseExpiresAt" = NOW() + make_interval(secs => ${options.leaseSeconds}),
      "attempts" = o."attempts" + 1
    FROM candidate
    WHERE o."id" = candidate."id"
    RETURNING
      o."id",
      o."matchId",
      o."eventType",
      o."aggregateId",
      o."seq",
      o."payload",
      o."status",
      o."attempts",
      o."leaseOwner",
      o."leaseExpiresAt",
      o."createdAt"
  `;
}

/**
 * Concurrency-safe claim for independent non-ball events (seq IS NULL).
 * Claimed in FIFO order without blocking or being blocked by ball sequences.
 */
export async function claimNonBallOutboxEvents(
  prisma: PrismaClient,
  options: ClaimOutboxOptions,
): Promise<ClaimedOutboxEvent[]> {
  return prisma.$queryRaw<ClaimedOutboxEvent[]>`
    WITH candidate AS (
      SELECT o."id"
      FROM "OutboxEvent" o
      WHERE o."seq" IS NULL
        AND (
          (o."status" = 'PENDING' AND o."availableAt" <= NOW())
          OR (o."status" = 'PROCESSING' AND o."leaseExpiresAt" < NOW())
        )
      ORDER BY o."createdAt" ASC, o."id" ASC
      LIMIT ${options.limit}
      FOR UPDATE OF o SKIP LOCKED
    )
    UPDATE "OutboxEvent" o
    SET
      "status" = 'PROCESSING',
      "leaseOwner" = ${options.workerId},
      "leaseExpiresAt" = NOW() + make_interval(secs => ${options.leaseSeconds}),
      "attempts" = o."attempts" + 1
    FROM candidate
    WHERE o."id" = candidate."id"
    RETURNING
      o."id",
      o."matchId",
      o."eventType",
      o."aggregateId",
      o."seq",
      o."payload",
      o."status",
      o."attempts",
      o."leaseOwner",
      o."leaseExpiresAt",
      o."createdAt"
  `;
}

export interface OutboxFence {
  id: string;
  leaseOwner: string;
  attempts: number;
}

/**
 * Fenced completion: returns true only if this worker still holds the exact lease.
 * A stale worker waking up after lease expiry updates 0 rows and returns false.
 */
export async function markOutboxPublished(
  prisma: PrismaClient,
  fence: OutboxFence,
): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET
      "status" = 'PUBLISHED',
      "publishedAt" = NOW(),
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "lastError" = NULL
    WHERE "id" = ${fence.id}
      AND "status" = 'PROCESSING'
      AND "leaseOwner" = ${fence.leaseOwner}
      AND "attempts" = ${fence.attempts}
  `;
  return updated === 1;
}

export interface MarkFailedOptions {
  errorMessage: string;
  maxAttempts: number;
  baseBackoffMs: number;
}

/**
 * Fenced failure handler: reschedules as PENDING with exponential backoff, or marks
 * FAILED once maxAttempts is reached (holding head-of-line order until resolved).
 * Returns false if this worker no longer holds the exact lease.
 */
export async function markOutboxFailed(
  prisma: PrismaClient,
  fence: OutboxFence,
  options: MarkFailedOptions,
): Promise<boolean> {
  const truncatedError = options.errorMessage.slice(0, 1000);
  const exhausted = fence.attempts >= options.maxAttempts;

  if (exhausted) {
    const updated = await prisma.$executeRaw`
      UPDATE "OutboxEvent"
      SET
        "status" = 'FAILED',
        "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "lastError" = ${truncatedError}
      WHERE "id" = ${fence.id}
        AND "status" = 'PROCESSING'
        AND "leaseOwner" = ${fence.leaseOwner}
        AND "attempts" = ${fence.attempts}
    `;
    return updated === 1;
  }

  const exponent = Math.max(0, fence.attempts - 1);
  const backoffSeconds = Math.min(
    300,
    (options.baseBackoffMs * Math.pow(2, exponent)) / 1000,
  );

  const updated = await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET
      "status" = 'PENDING',
      "availableAt" = NOW() + make_interval(secs => ${backoffSeconds}),
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "lastError" = ${truncatedError}
    WHERE "id" = ${fence.id}
      AND "status" = 'PROCESSING'
      AND "leaseOwner" = ${fence.leaseOwner}
      AND "attempts" = ${fence.attempts}
  `;
  return updated === 1;
}

export interface FailedOutboxEventView {
  id: string;
  matchId: string;
  eventType: string;
  seq: number | null;
  attempts: number;
  lastError: string | null;
  availableAt: string;
  createdAt: string;
}

/**
 * Non-destructive operational inspection of permanently FAILED outbox events.
 */
export async function listFailedOutboxEvents(
  prisma: PrismaClient,
  options: { matchId?: string; limit?: number } = {},
): Promise<FailedOutboxEventView[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const rows = await prisma.outboxEvent.findMany({
    where: {
      status: "FAILED",
      ...(options.matchId ? { matchId: options.matchId } : {}),
    },
    orderBy: [{ matchId: "asc" }, { seq: "asc" }, { createdAt: "asc" }],
    take: limit,
    select: {
      id: true,
      matchId: true,
      eventType: true,
      seq: true,
      attempts: true,
      lastError: true,
      availableAt: true,
      createdAt: true,
    },
  });

  return rows.map((row) => ({
    id: row.id,
    matchId: row.matchId,
    eventType: row.eventType,
    seq: row.seq,
    attempts: row.attempts,
    lastError: row.lastError,
    availableAt: row.availableAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  }));
}

/**
 * Safe batched retention cleanup.
 * Deletes ONLY published events past retention with no active lease.
 * NEVER deletes PENDING, PROCESSING, or FAILED events.
 */
export async function prunePublishedOutboxEvents(
  prisma: PrismaClient,
  options: { retentionDays?: number; batchSize?: number } = {},
): Promise<number> {
  const retentionDays = options.retentionDays ?? 7;
  const batchSize = options.batchSize ?? 1000;

  return prisma.$executeRaw`
    DELETE FROM "OutboxEvent"
    WHERE "id" IN (
      SELECT "id"
      FROM "OutboxEvent"
      WHERE "status" = 'PUBLISHED'
        AND "publishedAt" IS NOT NULL
        AND "publishedAt" < NOW() - make_interval(days => ${retentionDays})
        AND "leaseOwner" IS NULL
        AND "leaseExpiresAt" IS NULL
      ORDER BY "publishedAt" ASC
      LIMIT ${batchSize}
    )
  `;
}
