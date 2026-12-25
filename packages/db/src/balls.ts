import {
  dbToMatchStatus,
  DEFAULT_BALLS_PAGE_SIZE,
  deriveMatchState,
  finalizeAndValidateDelivery,
  generateSimulatedDelivery,
  getBallEventKey,
  getWicketPushEventKey,
  MAX_BALLS_PAGE_SIZE,
  OUTBOX_EVENT_TYPES,
  type BallEvent,
  type DeliveryDraft,
  type DerivedMatchState,
  type Innings,
  type InningsScore,
  type MatchSummary,
} from "@krikbuzz/shared";
import {
  MatchStatus,
  OutboxStatus,
  type Ball,
  type DismissalType,
  type Match,
  type Prisma,
  type PrismaClient,
} from "./generated/prisma/client.js";
import { advanceAndUpdateMatch, lockMatchRow } from "./matchLock.js";
import { settleOverPredictionsInTx } from "./predictions.js";

export function toBallEvent(ball: Ball): BallEvent {
  return {
    id: ball.id,
    matchId: ball.matchId,
    seq: ball.seq,
    cycle: ball.cycle,
    innings: ball.innings as Innings,
    over: ball.over,
    ball: ball.ball,
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: ball.runs,
    wideRuns: ball.wideRuns,
    noBallRuns: ball.noBallRuns,
    byeRuns: ball.byeRuns,
    legByeRuns: ball.legByeRuns,
    penaltyRuns: ball.penaltyRuns,
    extras: ball.extras,
    totalRuns: ball.totalRuns,
    wicket: ball.wicket,
    dismissalType: ball.dismissalType ?? null,
    dismissedBatter: ball.dismissedBatter ?? null,
    legalBall: ball.legalBall,
    commentary: ball.commentary ?? null,
    commentaryAt: ball.commentaryAt ? ball.commentaryAt.toISOString() : null,
    timestamp: ball.timestamp.toISOString(),
  };
}

export interface MatchScoreboardView extends MatchSummary {
  competition: string | null;
  startTime: string | null;
  currentInnings: Innings;
  target: number | null;
  innings1: InningsScore;
  innings2: InningsScore;
  battingTeam: string;
  bowlingTeam: string;
  striker: string;
  nonStriker: string;
  bowler: string;
  lastSeq: number;
}

function toMatchScoreboardView(
  match: Pick<
    Match,
    | "id"
    | "name"
    | "status"
    | "teamA"
    | "teamB"
    | "oversLimit"
    | "cycle"
    | "nextSeq"
    | "competition"
    | "startTime"
  >,
  state: DerivedMatchState,
): MatchScoreboardView {
  return {
    id: match.id,
    name: match.name,
    status: dbToMatchStatus(match.status),
    teamA: match.teamA,
    teamB: match.teamB,
    oversLimit: match.oversLimit,
    cycle: match.cycle,
    nextSeq: match.nextSeq,
    competition: match.competition ?? null,
    startTime: match.startTime ? match.startTime.toISOString() : null,
    currentInnings: state.innings,
    target: state.target,
    innings1: state.innings1,
    innings2: state.innings2,
    battingTeam: state.battingTeam,
    bowlingTeam: state.bowlingTeam,
    striker: state.striker,
    nonStriker: state.nonStriker,
    bowler: state.bowler,
    lastSeq: Math.max(0, match.nextSeq - 1),
  };
}

export async function listMatchesWithScores(
  prisma: PrismaClient,
): Promise<MatchScoreboardView[]> {
  const matches = await prisma.match.findMany({
    orderBy: [{ status: "asc" }, { createdAt: "asc" }],
  });

  if (matches.length === 0) {
    return [];
  }

  const eligibleMatches = matches.filter((match) => match.nextSeq > 1);
  const ballsByMatchCycle = new Map<string, BallEvent[]>();

  if (eligibleMatches.length > 0) {
    const ballRows = await prisma.ball.findMany({
      where: {
        OR: eligibleMatches.map((match) => ({
          matchId: match.id,
          cycle: match.cycle,
        })),
      },
      orderBy: [{ matchId: "asc" }, { seq: "asc" }],
    });

    for (const row of ballRows) {
      const key = `${row.matchId}:${row.cycle}`;
      const existing = ballsByMatchCycle.get(key);
      const event = toBallEvent(row);
      if (existing) {
        existing.push(event);
      } else {
        ballsByMatchCycle.set(key, [event]);
      }
    }
  }

  return matches.map((match) => {
    const ballsInCycle =
      ballsByMatchCycle.get(`${match.id}:${match.cycle}`) ?? [];
    const state = deriveMatchState({
      cycle: match.cycle,
      oversLimit: match.oversLimit,
      teamA: match.teamA,
      teamB: match.teamB,
      status: dbToMatchStatus(match.status),
      ballsInCycle,
      autoLoop: false,
    });
    return toMatchScoreboardView(match, state);
  });
}

export async function getMatchWithScore(
  prisma: PrismaClient,
  matchId: string,
): Promise<MatchScoreboardView | null> {
  const match = await prisma.match.findUnique({ where: { id: matchId } });
  if (!match) return null;

  const balls = await prisma.ball.findMany({
    where: { matchId: match.id, cycle: match.cycle },
    orderBy: { seq: "asc" },
  });
  const state = deriveMatchState({
    cycle: match.cycle,
    oversLimit: match.oversLimit,
    teamA: match.teamA,
    teamB: match.teamB,
    status: dbToMatchStatus(match.status),
    ballsInCycle: balls.map(toBallEvent),
    autoLoop: false,
  });
  return toMatchScoreboardView(match, state);
}

export interface ListBallsOptions {
  /** Page size capped to MAX_BALLS_PAGE_SIZE (defaults to DEFAULT_BALLS_PAGE_SIZE). */
  limit?: number;
  /** Optional cycle filter so initial match loads avoid fetching all historical demo cycles. */
  cycle?: number;
  /**
   * Skips the match-existence lookup when the caller already verified the match
   * (e.g., pages 2+ within a single bounded WebSocket replay pass).
   */
  skipMatchCheck?: boolean;
}

export interface ListBallsResult {
  exists: boolean;
  balls: BallEvent[];
  hasMore: boolean;
  nextSince: number;
}

export async function listBallsSince(
  prisma: PrismaClient,
  matchId: string,
  sinceSeq: number,
  options: ListBallsOptions = {},
): Promise<ListBallsResult> {
  const safeSince = Math.max(0, Math.floor(sinceSeq));
  const safeLimit = Math.min(
    MAX_BALLS_PAGE_SIZE,
    Math.max(1, Math.floor(options.limit ?? DEFAULT_BALLS_PAGE_SIZE)),
  );

  if (!options.skipMatchCheck) {
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      select: { id: true },
    });
    if (!match) {
      return { exists: false, balls: [], hasMore: false, nextSince: safeSince };
    }
  }

  const rows = await prisma.ball.findMany({
    where: {
      matchId,
      seq: { gt: safeSince },
      ...(options.cycle !== undefined ? { cycle: options.cycle } : {}),
    },
    orderBy: { seq: "asc" },
    take: safeLimit + 1,
  });

  const hasMore = rows.length > safeLimit;
  const page = hasMore ? rows.slice(0, safeLimit) : rows;
  const lastRow = page.length > 0 ? page[page.length - 1] : undefined;
  const nextSince = lastRow ? lastRow.seq : safeSince;

  return {
    exists: true,
    balls: page.map(toBallEvent),
    hasMore,
    nextSince,
  };
}

export class MatchNotFoundError extends Error {
  constructor(matchId: string) {
    super(`Match not found: ${matchId}`);
    this.name = "MatchNotFoundError";
  }
}

export class MatchCompletedError extends Error {
  constructor(matchId: string) {
    super(`Match is already completed: ${matchId}`);
    this.name = "MatchCompletedError";
  }
}

export interface AppendDeliveryOptions {
  matchId: string;
  autoLoop: boolean;
  /** Enqueues a non-ball WICKET_PUSH outbox event on genuine wickets only when true (default: false). */
  wicketPushEnabled?: boolean;
  /** Optional explicit draft (validated via shared cricket rules); otherwise generated. */
  draft?: DeliveryDraft;
  rng?: () => number;
}

export interface AppendDeliveryResult {
  ball: BallEvent;
  outboxEventId: string;
  scoreboard: MatchScoreboardView;
}

/**
 * Atomically locks the Match row, derives state strictly from persisted balls,
 * validates the delivery, inserts Ball + OutboxEvent (BALL_COMMITTED), and
 * advances Match.nextSeq (and Match.cycle / status if applicable) in ONE transaction.
 * Any failure rolls back everything so no sequence number is ever consumed.
 */
export async function appendNextBall(
  prisma: PrismaClient,
  options: AppendDeliveryOptions,
): Promise<AppendDeliveryResult> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockMatchRow(tx, options.matchId).catch(() => {
      throw new MatchNotFoundError(options.matchId);
    });

    const ballsInCycle = await tx.ball.findMany({
      where: { matchId: options.matchId, cycle: locked.cycle },
      orderBy: { seq: "asc" },
    });

    const preState = deriveMatchState({
      cycle: locked.cycle,
      oversLimit: locked.oversLimit,
      teamA: locked.teamA,
      teamB: locked.teamB,
      status: dbToMatchStatus(locked.status),
      ballsInCycle: ballsInCycle.map(toBallEvent),
      autoLoop: options.autoLoop,
    });

    if (preState.isCycleComplete && !options.autoLoop) {
      throw new MatchCompletedError(options.matchId);
    }

    const seq = locked.nextSeq;
    const draft =
      options.draft ?? generateSimulatedDelivery(preState, options.rng);

    const { extras, totalRuns, legalBall } = finalizeAndValidateDelivery({
      seq,
      state: preState,
      draft,
    });

    const createdBall = await tx.ball.create({
      data: {
        matchId: options.matchId,
        seq,
        cycle: preState.cycle,
        innings: preState.innings,
        over: preState.over,
        ball: preState.nextBallPosition,
        battingTeam: preState.battingTeam,
        bowlingTeam: preState.bowlingTeam,
        batter: preState.striker,
        bowler: preState.bowler,
        runs: draft.runs,
        wideRuns: draft.wideRuns,
        noBallRuns: draft.noBallRuns,
        byeRuns: draft.byeRuns,
        legByeRuns: draft.legByeRuns,
        penaltyRuns: draft.penaltyRuns,
        extras,
        totalRuns,
        wicket: draft.wicket,
        dismissalType: (draft.dismissalType as DismissalType | null) ?? null,
        dismissedBatter: draft.dismissedBatter ?? null,
        legalBall,
      },
    });

    const ballEvent = toBallEvent(createdBall);

    // Insert OutboxEvent atomically in the exact same transaction as Ball.
    const outboxEvent = await tx.outboxEvent.create({
      data: {
        matchId: options.matchId,
        eventType: OUTBOX_EVENT_TYPES.BALL_COMMITTED,
        aggregateId: createdBall.id,
        seq,
        payload: {
          type: "ball",
          eventId: getBallEventKey(options.matchId, seq),
          ...ballEvent,
        } as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
      select: { id: true },
    });

    const updatedCycleBalls = preState.shouldStartNewCycle
      ? [ballEvent]
      : [...ballsInCycle.map(toBallEvent), ballEvent];

    const postState = deriveMatchState({
      cycle: preState.cycle,
      oversLimit: locked.oversLimit,
      teamA: locked.teamA,
      teamB: locked.teamB,
      status: dbToMatchStatus(locked.status),
      ballsInCycle: updatedCycleBalls,
      autoLoop: false,
    });

    const nextDbStatus =
      postState.isCycleComplete && !options.autoLoop
        ? MatchStatus.COMPLETED
        : MatchStatus.LIVE;

    const updatedMatch = await advanceAndUpdateMatch(tx, {
      matchId: options.matchId,
      expectedNextSeq: seq,
      cycle: preState.cycle,
      status: nextDbStatus,
    });

    // Atomically queue a non-ball WICKET_PUSH outbox event for genuine wickets
    // ONLY when Web Push is explicitly enabled. Using seq=null ensures push
    // delivery never blocks BALL_COMMITTED ordering or adds Redis pub/sub traffic.
    if (ballEvent.wicket && options.wicketPushEnabled) {
      const scoreObj =
        preState.innings === 1 ? postState.innings1 : postState.innings2;
      await tx.outboxEvent.create({
        data: {
          matchId: options.matchId,
          eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH,
          aggregateId: createdBall.id,
          seq: null,
          payload: {
            type: "wicket_push",
            eventId: getWicketPushEventKey(options.matchId, seq),
            matchId: options.matchId,
            matchName: updatedMatch.name,
            seq,
            innings: ballEvent.innings,
            over: ballEvent.over,
            ball: ballEvent.ball,
            battingTeam: ballEvent.battingTeam,
            bowlingTeam: ballEvent.bowlingTeam,
            batter: ballEvent.batter,
            bowler: ballEvent.bowler,
            dismissalType: ballEvent.dismissalType ?? null,
            dismissedBatter: ballEvent.dismissedBatter ?? null,
            score: `${scoreObj.runs}/${scoreObj.wickets} (${scoreObj.overs})`,
          } as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
          attempts: 0,
        },
      });
    }

    // Automatically settle predictions when an over completes (6 legal balls)
    // or the innings/cycle ends early (all-out / target chased).
    const currentOverBalls = updatedCycleBalls.filter(
      (b) => b.innings === preState.innings && b.over === preState.over,
    );
    const legalBallsInOver = currentOverBalls.filter((b) => b.legalBall).length;
    const innings1JustFinished = preState.innings === 1 && postState.innings === 2;
    const cycleJustCompleted = postState.isCycleComplete;

    if (legalBallsInOver >= 6 || innings1JustFinished || cycleJustCompleted) {
      const precomputedActualRuns = currentOverBalls.reduce(
        (sum, b) => sum + b.totalRuns,
        0,
      );
      await settleOverPredictionsInTx(tx, {
        matchId: options.matchId,
        cycle: preState.cycle,
        innings: preState.innings,
        over: preState.over,
        precomputedActualRuns,
      });
    }

    return {
      ball: ballEvent,
      outboxEventId: outboxEvent.id,
      scoreboard: toMatchScoreboardView(updatedMatch, postState),
    };
  });
}

export interface PruneOldCycleBallsOptions {
  /** Minimum age (days) based on Ball.timestamp before a historical cycle ball is eligible (default: 7). */
  retentionDays?: number;
  /** Number of completed cycles prior to Match.cycle to retain (default: 1, preserving active + previous). */
  keepCompletedCycles?: number;
  /** Maximum rows deleted per sweep (default: 500). */
  batchSize?: number;
  /** Optional match filter. */
  matchId?: string;
}

const BALL_RETENTION_LOCK_KEY = "krikbuzz:prune_old_cycle_balls";

/**
 * Safely prunes old, settled, published historical-cycle Ball rows in bounded batches.
 * - Never deletes active cycle or the last `keepCompletedCycles` completed cycles.
 * - Never deletes rows newer than `retentionDays` (based on `Ball.timestamp`).
 * - Never deletes a cycle that still has any unsettled Prediction (`settledAt IS NULL`).
 * - Never deletes a Ball referenced by any non-PUBLISHED OutboxEvent (PENDING, PROCESSING, FAILED),
 *   checked against both `aggregateId = Ball.id` (BALL_COMMITTED / COMMENTARY_UPDATED)
 *   and `(seq IS NOT NULL AND seq = Ball.seq)` for the same match.
 * - Never locks Match rows (`FOR UPDATE OF b SKIP LOCKED` locks only candidate Ball rows).
 * - Uses a non-blocking PostgreSQL transaction advisory lock so concurrent sweeps cannot
 *   run simultaneously or exceed `batchSize` globally.
 * - Never deletes Match, Prediction, ChatMessage, or OutboxEvent rows, and never modifies
 *   Match.cycle or Match.nextSeq.
 */
export async function pruneOldCycleBalls(
  prisma: PrismaClient,
  options: PruneOldCycleBallsOptions = {},
): Promise<number> {
  const retentionDays = Math.min(365, Math.max(1, Math.floor(options.retentionDays ?? 7)));
  const keepCompletedCycles = Math.min(
    50,
    Math.max(1, Math.floor(options.keepCompletedCycles ?? 1)),
  );
  const batchSize = Math.min(5000, Math.max(1, Math.floor(options.batchSize ?? 500)));
  const matchId = options.matchId ?? null;

  return prisma.$transaction(async (tx) => {
    const lockRows = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtext(${BALL_RETENTION_LOCK_KEY})) AS locked
    `;
    if (!lockRows[0]?.locked) {
      return 0;
    }

    const deleted = await tx.$executeRaw`
      WITH candidate AS (
        SELECT b."id"
        FROM "Ball" b
        INNER JOIN "Match" m ON m."id" = b."matchId"
        WHERE b."cycle" < (m."cycle" - ${keepCompletedCycles})
          AND b."timestamp" < NOW() - make_interval(days => ${retentionDays})
          AND (CAST(${matchId} AS text) IS NULL OR b."matchId" = ${matchId})
          AND NOT EXISTS (
            SELECT 1
            FROM "Prediction" p
            WHERE p."matchId" = b."matchId"
              AND p."cycle" = b."cycle"
              AND p."settledAt" IS NULL
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "OutboxEvent" o
            WHERE o."matchId" = b."matchId"
              AND o."status" <> 'PUBLISHED'
              AND (
                o."aggregateId" = b."id"
                OR (o."seq" IS NOT NULL AND o."seq" = b."seq")
              )
          )
        ORDER BY b."timestamp" ASC, b."seq" ASC
        LIMIT ${batchSize}
        FOR UPDATE OF b SKIP LOCKED
      )
      DELETE FROM "Ball" b
      USING candidate
      WHERE b."id" = candidate."id"
    `;
    return Number(deleted);
  });
}
