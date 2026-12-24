import {
  bucketToDb,
  dbToBucket,
  dbToMatchStatus,
  deriveMatchState,
  OUTBOX_EVENT_TYPES,
  runsToBucket,
  scorePrediction,
  type Innings,
  type PredictionBucket,
} from "@krikbuzz/shared";
import {
  OutboxStatus,
  type Prediction,
  type Prisma,
  type PrismaClient,
} from "./generated/prisma/client.js";
import { MatchNotFoundError, toBallEvent } from "./balls.js";
import { lockMatchRow } from "./matchLock.js";

export interface PredictionView {
  id: string;
  userId: string;
  matchId: string;
  cycle: number;
  innings: Innings;
  over: number;
  bucket: PredictionBucket;
  points: number;
  settledAt: string | null;
  actualRuns: number | null;
  actualBucket: PredictionBucket | null;
  createdAt: string;
}

export function toPredictionView(row: Prediction): PredictionView {
  return {
    id: row.id,
    userId: row.userId,
    matchId: row.matchId,
    cycle: row.cycle,
    innings: row.innings as Innings,
    over: row.over,
    bucket: dbToBucket(row.bucket),
    points: row.points,
    settledAt: row.settledAt ? row.settledAt.toISOString() : null,
    actualRuns: row.actualRuns,
    actualBucket: row.actualBucket ? dbToBucket(row.actualBucket) : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PredictionLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PredictionLockedError";
  }
}

export class PredictionNotEligibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PredictionNotEligibleError";
  }
}

export class DuplicatePredictionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicatePredictionError";
  }
}

export class InvalidPredictionOverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPredictionOverError";
  }
}

export interface SubmitPredictionInput {
  userId: string;
  matchId: string;
  innings: Innings;
  over: number;
  bucket: PredictionBucket;
}

/**
 * Submits a fan prediction for an upcoming over inside the SAME PostgreSQL
 * Match-row lock (`FOR UPDATE`) used by ball insertion.
 * This guarantees predictions cannot be accepted once the first delivery of
 * that over begins, and uniqueness is enforced at the database level via
 * `@@unique([userId, matchId, cycle, innings, over])`.
 */
export async function submitPrediction(
  prisma: PrismaClient,
  input: SubmitPredictionInput,
): Promise<PredictionView> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockMatchRow(tx, input.matchId).catch(() => {
      throw new MatchNotFoundError(input.matchId);
    });

    const matchMeta = await tx.match.findUnique({
      where: { id: input.matchId },
      select: { teamA: true, teamB: true },
    });
    if (!matchMeta) {
      throw new MatchNotFoundError(input.matchId);
    }

    if (input.over < 0 || input.over >= locked.oversLimit) {
      throw new InvalidPredictionOverError(
        `Over ${input.over} is out of range for match overs limit ${locked.oversLimit}`,
      );
    }

    const ballsInCycle = await tx.ball.findMany({
      where: { matchId: input.matchId, cycle: locked.cycle },
      orderBy: { seq: "asc" },
    });

    const state = deriveMatchState({
      cycle: locked.cycle,
      oversLimit: locked.oversLimit,
      teamA: matchMeta.teamA,
      teamB: matchMeta.teamB,
      status: dbToMatchStatus(locked.status),
      ballsInCycle: ballsInCycle.map(toBallEvent),
      autoLoop: false,
    });

    if (state.isCycleComplete) {
      throw new PredictionLockedError(
        "Match cycle is already completed; predictions are locked",
      );
    }

    // Determine the single next eligible, unstarted over for the current innings.
    const hasCurrentOverStarted = ballsInCycle.some(
      (b) => b.innings === state.innings && b.over === state.over,
    );
    const expectedOver = hasCurrentOverStarted ? state.over + 1 : state.over;

    if (expectedOver >= locked.oversLimit) {
      throw new PredictionLockedError(
        `No unstarted over remains in innings ${state.innings}; predictions are locked`,
      );
    }

    if (input.innings < state.innings) {
      throw new PredictionLockedError(
        `Innings ${input.innings} has already finished; predictions are locked`,
      );
    }

    if (input.innings > state.innings) {
      throw new PredictionNotEligibleError(
        `Only the current innings (${state.innings}) is eligible for predictions`,
      );
    }

    // Lock the moment the FIRST delivery (legal OR illegal) of that over exists.
    if (input.over < expectedOver) {
      throw new PredictionLockedError(
        `Predictions are locked because innings ${input.innings}, over ${input.over} has already started`,
      );
    }

    if (input.over > expectedOver) {
      throw new PredictionNotEligibleError(
        `Only the next unstarted over (innings ${state.innings}, over ${expectedOver}) is eligible for predictions`,
      );
    }

    try {
      const created = await tx.prediction.create({
        data: {
          userId: input.userId,
          matchId: input.matchId,
          cycle: locked.cycle,
          innings: input.innings,
          over: input.over,
          bucket: bucketToDb(input.bucket),
          points: 0,
        },
      });
      return toPredictionView(created);
    } catch (err) {
      const maybePrisma = err as { code?: string } | null;
      if (maybePrisma?.code === "P2002") {
        throw new DuplicatePredictionError(
          `You have already submitted a prediction for innings ${input.innings}, over ${input.over}`,
        );
      }
      throw err;
    }
  });
}

export interface SettlementResult {
  settledCount: number;
  actualRuns: number;
  actualBucket: PredictionBucket;
}

/**
 * Settles all unsettled predictions for a completed over inside an active
 * transaction that already holds the Match row lock.
 *
 * Actual runs rule: sum of `Ball.totalRuns` across ALL deliveries (legal AND
 * illegal) in `(matchId, cycle, innings, over)` — batter runs + wides +
 * no-balls + byes + leg-byes + batting-side penalty runs.
 *
 * Each prediction is updated conditionally with `AND "settledAt" IS NULL`,
 * guaranteeing exactly-once settlement across concurrent attempts and restarts.
 */
export async function settleOverPredictionsInTx(
  tx: Prisma.TransactionClient,
  params: {
    matchId: string;
    cycle: number;
    innings: Innings;
    over: number;
  },
): Promise<SettlementResult> {
  const overBalls = await tx.ball.findMany({
    where: {
      matchId: params.matchId,
      cycle: params.cycle,
      innings: params.innings,
      over: params.over,
    },
    select: {
      totalRuns: true,
    },
  });

  const actualRuns = overBalls.reduce((sum, b) => sum + b.totalRuns, 0);
  const actualBucket = runsToBucket(actualRuns);
  const actualBucketDb = bucketToDb(actualBucket);

  const unsettled = await tx.prediction.findMany({
    where: {
      matchId: params.matchId,
      cycle: params.cycle,
      innings: params.innings,
      over: params.over,
      settledAt: null,
    },
  });

  if (unsettled.length === 0) {
    return { settledCount: 0, actualRuns, actualBucket };
  }

  let settledCount = 0;
  for (const pred of unsettled) {
    const points = scorePrediction(dbToBucket(pred.bucket), actualRuns);
    const updated = await tx.$executeRaw`
      UPDATE "Prediction"
      SET
        "points" = ${points},
        "actualRuns" = ${actualRuns},
        "actualBucket" = ${actualBucketDb}::"PredictionBucket",
        "settledAt" = NOW()
      WHERE "id" = ${pred.id} AND "settledAt" IS NULL
    `;
    settledCount += updated;
  }

  if (settledCount > 0) {
    const aggregateId = `${params.matchId}:${params.cycle}:${params.innings}:${params.over}`;
    await tx.outboxEvent.create({
      data: {
        matchId: params.matchId,
        eventType: OUTBOX_EVENT_TYPES.PREDICTIONS_SETTLED,
        aggregateId,
        seq: null,
        payload: {
          type: "leaderboard",
          eventId: `leaderboard:${aggregateId}`,
          matchId: params.matchId,
          cycle: params.cycle,
          innings: params.innings,
          over: params.over,
          settledCount,
        } as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
    });
  }

  return { settledCount, actualRuns, actualBucket };
}

/**
 * Concurrency-safe, restart-safe settlement sweep for any completed overs that
 * still have unsettled predictions (`settledAt IS NULL`).
 * Uses legal-ball count (`>= 6` legal deliveries) or innings completion to
 * determine eligibility — never settles incomplete overs prematurely.
 */
export async function reconcileUnsettledOvers(
  prisma: PrismaClient,
  matchId?: string,
  options: { onError?: (error: unknown, group: { matchId: string; cycle: number; innings: number; over: number }) => void } = {},
): Promise<{ oversSettled: number; predictionsSettled: number; failedGroups: number }> {
  const pendingGroups = await prisma.prediction.findMany({
    where: {
      settledAt: null,
      ...(matchId ? { matchId } : {}),
    },
    distinct: ["matchId", "cycle", "innings", "over"],
    select: {
      matchId: true,
      cycle: true,
      innings: true,
      over: true,
    },
    orderBy: [
      { matchId: "asc" },
      { cycle: "asc" },
      { innings: "asc" },
      { over: "asc" },
    ],
  });

  let oversSettled = 0;
  let predictionsSettled = 0;
  let failedGroups = 0;

  for (const group of pendingGroups) {
    try {
      const settled = await prisma.$transaction(async (tx) => {
        const locked = await lockMatchRow(tx, group.matchId);
        const matchMeta = await tx.match.findUnique({
          where: { id: group.matchId },
          select: { teamA: true, teamB: true },
        });
        if (!matchMeta) return 0;

        const cycleBalls = await tx.ball.findMany({
          where: { matchId: group.matchId, cycle: group.cycle },
          orderBy: { seq: "asc" },
        });

        const overBalls = cycleBalls.filter(
          (b) => b.innings === group.innings && b.over === group.over,
        );
        if (overBalls.length === 0) {
          return 0;
        }

        const legalBallsInOver = overBalls.filter((b) => b.legalBall).length;
        const state = deriveMatchState({
          cycle: group.cycle,
          oversLimit: locked.oversLimit,
          teamA: matchMeta.teamA,
          teamB: matchMeta.teamB,
          status: dbToMatchStatus(locked.status),
          ballsInCycle: cycleBalls.map(toBallEvent),
          autoLoop: false,
        });

        const inningsFinished =
          group.cycle < locked.cycle ||
          state.isCycleComplete ||
          (group.innings === 1 && state.innings === 2);

        if (legalBallsInOver < 6 && !inningsFinished) {
          return 0;
        }

        const result = await settleOverPredictionsInTx(tx, {
          matchId: group.matchId,
          cycle: group.cycle,
          innings: group.innings as Innings,
          over: group.over,
        });
        return result.settledCount;
      });

      if (settled > 0) {
        oversSettled += 1;
        predictionsSettled += settled;
      }
    } catch (error) {
      failedGroups += 1;
      options.onError?.(error, group);
    }
  }

  return { oversSettled, predictionsSettled, failedGroups };
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictionsCount: number;
  exactHits: number;
}

/**
 * Returns the match leaderboard aggregated across settled predictions.
 * Accumulates across all cycles by default; optional `cycle` filters to one cycle.
 * Uses deterministic tie ordering: points DESC, exactHits DESC, name ASC, userId ASC.
 * Tied players on points share the same competition rank (1, 1, 3, ...).
 */
export async function getMatchLeaderboard(
  prisma: PrismaClient,
  matchId: string,
  options: { cycle?: number } = {},
): Promise<{ exists: boolean; cycle: number | null; entries: LeaderboardEntry[] }> {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: { id: true },
  });
  if (!match) {
    return { exists: false, cycle: options.cycle ?? null, entries: [] };
  }

  const settledRows = await prisma.prediction.findMany({
    where: {
      matchId,
      settledAt: { not: null },
      ...(options.cycle !== undefined ? { cycle: options.cycle } : {}),
    },
    select: {
      userId: true,
      points: true,
      user: {
        select: { name: true },
      },
    },
  });

  const byUser = new Map<
    string,
    { userId: string; name: string; points: number; predictionsCount: number; exactHits: number }
  >();

  for (const row of settledRows) {
    const existing = byUser.get(row.userId);
    if (existing) {
      existing.points += row.points;
      existing.predictionsCount += 1;
      if (row.points === 10) existing.exactHits += 1;
    } else {
      byUser.set(row.userId, {
        userId: row.userId,
        name: row.user.name,
        points: row.points,
        predictionsCount: 1,
        exactHits: row.points === 10 ? 1 : 0,
      });
    }
  }

  const sorted = Array.from(byUser.values()).sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    if (b.exactHits !== a.exactHits) return b.exactHits - a.exactHits;
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.userId.localeCompare(b.userId);
  });

  let prevPoints: number | null = null;
  let currentRank = 0;
  const entries: LeaderboardEntry[] = sorted.map((entry, idx) => {
    if (prevPoints === null || entry.points !== prevPoints) {
      currentRank = idx + 1;
      prevPoints = entry.points;
    }
    return {
      rank: currentRank,
      ...entry,
    };
  });

  return {
    exists: true,
    cycle: options.cycle ?? null,
    entries,
  };
}

/**
 * Returns the authenticated user's own persisted predictions for a match and cycle
 * (defaults to the match's current active cycle when `cycle` is omitted).
 * Scoped strictly by `userId` so no user can ever read another user's predictions.
 */
export async function listUserMatchPredictions(
  prisma: PrismaClient,
  params: { matchId: string; userId: string; cycle?: number },
): Promise<{ exists: boolean; cycle: number; predictions: PredictionView[] }> {
  const match = await prisma.match.findUnique({
    where: { id: params.matchId },
    select: { id: true, cycle: true },
  });
  if (!match) {
    return { exists: false, cycle: params.cycle ?? 0, predictions: [] };
  }

  const targetCycle = params.cycle ?? match.cycle;
  const rows = await prisma.prediction.findMany({
    where: {
      matchId: params.matchId,
      userId: params.userId,
      cycle: targetCycle,
    },
    orderBy: [{ innings: "asc" }, { over: "asc" }],
  });

  return {
    exists: true,
    cycle: targetCycle,
    predictions: rows.map(toPredictionView),
  };
}
