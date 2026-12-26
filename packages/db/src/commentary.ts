import {
  dbToMatchStatus,
  deriveMatchState,
  formatOvers,
  getCommentaryEventKey,
  OUTBOX_EVENT_TYPES,
  type BallEvent,
  type CommentaryStreamEvent,
} from "@krikbuzz/shared";
import {
  OutboxStatus,
  type Prisma,
  type PrismaClient,
} from "./generated/prisma/client.js";
import { toBallEvent } from "./balls.js";

const NON_BOWLER_DISMISSALS = new Set([
  "RUN_OUT",
  "RETIRED_OUT",
  "OBSTRUCTING_THE_FIELD",
]);

export interface CommentaryScoreAfterDelivery {
  runs: number;
  wickets: number;
  overs: string;
}

export interface CommentaryBowlerFigures {
  overs: string;
  runsConceded: number;
  wickets: number;
}

export interface CommentaryRecentOutcome {
  seq: number;
  overNumber: number;
  ballNumber: number;
  batter: string;
  bowler: string;
  deliveryOutcome: string;
  runsOnThisBall: number;
  totalRunsOnThisBall: number;
  wicket: boolean;
  scoreAfterDelivery: CommentaryScoreAfterDelivery;
}

export interface CommentaryBallFacts {
  scoreAfterDelivery: CommentaryScoreAfterDelivery;
  wicketsAfterDelivery: number;
  batterTotalRuns: number;
  bowlerFigures: CommentaryBowlerFigures;
}

export interface CommentaryMatchSummary {
  matchId: string;
  matchName: string;
  teamA: string;
  teamB: string;
  cycle: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  score: CommentaryScoreAfterDelivery;
  overNumber: number;
  ballNumber: number;
  striker: string;
  bowler: string;
  strikerTotalRuns: number | null;
  bowlerFigures: CommentaryBowlerFigures | null;
  recentOutcomes: CommentaryRecentOutcome[];
}

export interface CommentaryMatchContext {
  summary: CommentaryMatchSummary;
  ballFacts: Map<string, CommentaryBallFacts>;
}

function classifyDeliveryOutcome(ball: BallEvent): string {
  if (ball.wicket) return "WICKET";
  if (ball.wideRuns > 0) return "WIDE";
  if (ball.noBallRuns > 0) return "NO_BALL";
  if (ball.penaltyRuns > 0) return "PENALTY";
  if (ball.byeRuns > 0) return "BYE";
  if (ball.legByeRuns > 0) return "LEG_BYE";
  if (ball.runs === 6) return "SIX";
  if (ball.runs === 4) return "FOUR";
  if (ball.runs === 3) return "TRIPLE";
  if (ball.runs === 2) return "DOUBLE";
  if (ball.runs === 1) return "SINGLE";
  return "DOT_BALL";
}

/**
 * Computes authoritative, grounded per-ball commentary facts and a compact
 * match-state summary strictly from PostgreSQL for a match's active cycle.
 * Running totals are accumulated sequentially so concurrent commentary
 * generations always receive the exact state immediately after their own ball.
 */
export async function buildCommentaryMatchContext(
  prisma: PrismaClient,
  matchId: string,
): Promise<CommentaryMatchContext | null> {
  const match = await prisma.match.findUnique({ where: { id: matchId } });
  if (!match) return null;

  const ballRows = await prisma.ball.findMany({
    where: { matchId: match.id, cycle: match.cycle },
    orderBy: { seq: "asc" },
  });
  const balls = ballRows.map(toBallEvent);

  const inningsScore = new Map<1 | 2, { runs: number; wickets: number; legalBalls: number }>([
    [1, { runs: 0, wickets: 0, legalBalls: 0 }],
    [2, { runs: 0, wickets: 0, legalBalls: 0 }],
  ]);
  const batterRunsMap = new Map<string, number>();
  const bowlerMap = new Map<string, { legalBalls: number; runsConceded: number; wickets: number }>();

  const ballFacts = new Map<string, CommentaryBallFacts>();
  const allOutcomes: CommentaryRecentOutcome[] = [];

  for (const b of balls) {
    const score = inningsScore.get(b.innings)!;
    score.runs += b.totalRuns;
    if (b.wicket) score.wickets += 1;
    if (b.legalBall) score.legalBalls += 1;

    const batKey = `${b.innings}:${b.battingTeam}:${b.batter}`;
    const nextBatterRuns = (batterRunsMap.get(batKey) ?? 0) + b.runs;
    batterRunsMap.set(batKey, nextBatterRuns);

    const bowlKey = `${b.innings}:${b.bowlingTeam}:${b.bowler}`;
    const bowl = bowlerMap.get(bowlKey) ?? {
      legalBalls: 0,
      runsConceded: 0,
      wickets: 0,
    };
    if (b.legalBall) bowl.legalBalls += 1;
    bowl.runsConceded += b.runs + b.wideRuns + b.noBallRuns;
    if (b.wicket && (!b.dismissalType || !NON_BOWLER_DISMISSALS.has(b.dismissalType))) {
      bowl.wickets += 1;
    }
    bowlerMap.set(bowlKey, bowl);

    const scoreAfterDelivery: CommentaryScoreAfterDelivery = {
      runs: score.runs,
      wickets: score.wickets,
      overs: formatOvers(score.legalBalls),
    };
    const bowlerFigures: CommentaryBowlerFigures = {
      overs: formatOvers(bowl.legalBalls),
      runsConceded: bowl.runsConceded,
      wickets: bowl.wickets,
    };

    ballFacts.set(b.id, {
      scoreAfterDelivery,
      wicketsAfterDelivery: score.wickets,
      batterTotalRuns: nextBatterRuns,
      bowlerFigures,
    });

    allOutcomes.push({
      seq: b.seq,
      overNumber: b.over,
      ballNumber: b.ball,
      batter: b.batter,
      bowler: b.bowler,
      deliveryOutcome: classifyDeliveryOutcome(b),
      runsOnThisBall: b.runs,
      totalRunsOnThisBall: b.totalRuns,
      wicket: b.wicket,
      scoreAfterDelivery,
    });
  }

  const state = deriveMatchState({
    cycle: match.cycle,
    oversLimit: match.oversLimit,
    teamA: match.teamA,
    teamB: match.teamB,
    status: dbToMatchStatus(match.status),
    ballsInCycle: balls,
    autoLoop: false,
  });

  const lastBall = balls.length > 0 ? balls[balls.length - 1] : undefined;
  const activeScore = state.innings === 1 ? state.innings1 : state.innings2;
  const strikerKey = `${state.innings}:${state.battingTeam}:${state.striker}`;
  const bowlerKey = `${state.innings}:${state.bowlingTeam}:${state.bowler}`;
  const currentBowl = bowlerMap.get(bowlerKey);

  return {
    summary: {
      matchId: match.id,
      matchName: match.name,
      teamA: match.teamA,
      teamB: match.teamB,
      cycle: match.cycle,
      innings: state.innings,
      battingTeam: state.battingTeam,
      bowlingTeam: state.bowlingTeam,
      score: {
        runs: activeScore.runs,
        wickets: activeScore.wickets,
        overs: activeScore.overs,
      },
      overNumber: lastBall ? lastBall.over : 0,
      ballNumber: lastBall ? lastBall.ball : 0,
      striker: state.striker,
      bowler: state.bowler,
      strikerTotalRuns: batterRunsMap.has(strikerKey) ? (batterRunsMap.get(strikerKey) ?? 0) : null,
      bowlerFigures: currentBowl
        ? {
            overs: formatOvers(currentBowl.legalBalls),
            runsConceded: currentBowl.runsConceded,
            wickets: currentBowl.wickets,
          }
        : null,
      recentOutcomes: allOutcomes.slice(-3),
    },
    ballFacts,
  };
}

/**
 * Lists persisted deliveries that still lack generated commentary (`commentary IS NULL`).
 * By default scopes strictly to each match's active cycle (`b.cycle = m.cycle`) so
 * old uncommented demo cycles never waste LLM quota or delay live deliveries.
 * Ordered per match by ascending `seq`.
 */
export async function listBallsNeedingCommentary(
  prisma: PrismaClient,
  options: { matchId?: string; limit?: number; activeCycleOnly?: boolean } = {},
): Promise<BallEvent[]> {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
  const activeCycleOnly = options.activeCycleOnly ?? true;
  const matchId = options.matchId ?? null;

  if (activeCycleOnly) {
    const ids = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT b."id"
      FROM "Ball" b
      INNER JOIN "Match" m ON m."id" = b."matchId"
      WHERE b."commentary" IS NULL
        AND b."cycle" = m."cycle"
        AND (CAST(${matchId} AS text) IS NULL OR b."matchId" = ${matchId})
      ORDER BY b."matchId" ASC, b."seq" ASC
      LIMIT ${limit}
    `;
    if (ids.length === 0) return [];
    const rows = await prisma.ball.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: [{ matchId: "asc" }, { seq: "asc" }],
    });
    return rows.map(toBallEvent);
  }

  const rows = await prisma.ball.findMany({
    where: {
      commentary: null,
      ...(options.matchId ? { matchId: options.matchId } : {}),
    },
    orderBy: [{ matchId: "asc" }, { seq: "asc" }],
    take: limit,
  });
  return rows.map(toBallEvent);
}

export interface SaveCommentaryResult {
  matchId: string;
  seq: number;
  commentary: string;
  commentaryAt: string;
  outboxEventId: string;
  streamEvent: CommentaryStreamEvent;
}

/**
 * Persists commentary atomically ONLY if the ball exists and does not already
 * have commentary (`WHERE id = ? AND commentary IS NULL`), preventing duplicate
 * commentary writes and rejecting unpersisted balls.
 * Emits a non-ball OutboxEvent (`COMMENTARY_UPDATED`, `seq: null`) in the same
 * transaction so commentary never interferes with ball sequence numbers or replay.
 */
export async function saveBallCommentary(
  prisma: PrismaClient,
  input: { ballId: string; commentary: string },
): Promise<SaveCommentaryResult | null> {
  const cleaned = input.commentary.trim();
  if (cleaned.length === 0) {
    throw new Error("Commentary text must be non-empty");
  }

  return prisma.$transaction(async (tx) => {
    const updatedRows = await tx.$queryRaw<
      Array<{
        id: string;
        matchId: string;
        seq: number;
        commentary: string;
        commentaryAt: Date;
      }>
    >`
      UPDATE "Ball"
      SET "commentary" = ${cleaned}, "commentaryAt" = NOW()
      WHERE "id" = ${input.ballId} AND "commentary" IS NULL
      RETURNING "id", "matchId", "seq", "commentary", "commentaryAt"
    `;

    const row = updatedRows[0];
    if (!row) {
      return null;
    }

    const commentaryAtIso = row.commentaryAt.toISOString();
    const streamEvent: CommentaryStreamEvent = {
      type: "commentary",
      eventId: getCommentaryEventKey(row.matchId, row.seq),
      matchId: row.matchId,
      seq: row.seq,
      commentary: row.commentary,
      commentaryAt: commentaryAtIso,
    };

    const outbox = await tx.outboxEvent.create({
      data: {
        matchId: row.matchId,
        eventType: OUTBOX_EVENT_TYPES.COMMENTARY_UPDATED,
        aggregateId: row.id,
        seq: null,
        payload: streamEvent as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
      select: { id: true },
    });

    return {
      matchId: row.matchId,
      seq: row.seq,
      commentary: row.commentary,
      commentaryAt: commentaryAtIso,
      outboxEventId: outbox.id,
      streamEvent,
    };
  });
}
