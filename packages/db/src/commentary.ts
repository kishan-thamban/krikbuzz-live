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

/**
 * Persists a contiguous ordered batch of commentary rows atomically in ONE
 * PostgreSQL transaction, eliminating per-ball transaction round-trip latency
 * while preserving `WHERE commentary IS NULL` deduplication and strict
 * ascending `seq` outbox ordering.
 */
export async function saveBallCommentaries(
  prisma: PrismaClient,
  inputs: Array<{ ballId: string; commentary: string }>,
): Promise<SaveCommentaryResult[]> {
  if (inputs.length === 0) return [];
  if (inputs.length === 1) {
    const single = await saveBallCommentary(prisma, inputs[0]!);
    return single ? [single] : [];
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  const texts: string[] = [];
  for (const item of inputs) {
    const cleaned = item.commentary.trim();
    if (cleaned.length === 0) {
      throw new Error("Commentary text must be non-empty");
    }
    if (seen.has(item.ballId)) continue;
    seen.add(item.ballId);
    ids.push(item.ballId);
    texts.push(cleaned);
  }

  if (ids.length === 0) return [];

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
      UPDATE "Ball" AS b
      SET "commentary" = v."commentary", "commentaryAt" = NOW()
      FROM (
        SELECT unnest(${ids}::text[]) AS "id",
               unnest(${texts}::text[]) AS "commentary"
      ) AS v
      WHERE b."id" = v."id" AND b."commentary" IS NULL
      RETURNING b."id", b."matchId", b."seq", b."commentary", b."commentaryAt"
    `;

    if (updatedRows.length === 0) {
      return [];
    }

    updatedRows.sort((a, b) =>
      a.matchId === b.matchId ? a.seq - b.seq : a.matchId.localeCompare(b.matchId),
    );

    const baseMs = Date.now();
    const outboxRows = updatedRows.map((row, idx) => {
      const commentaryAtIso = row.commentaryAt.toISOString();
      const streamEvent: CommentaryStreamEvent = {
        type: "commentary",
        eventId: getCommentaryEventKey(row.matchId, row.seq),
        matchId: row.matchId,
        seq: row.seq,
        commentary: row.commentary,
        commentaryAt: commentaryAtIso,
      };
      return {
        row,
        commentaryAtIso,
        streamEvent,
        data: {
          matchId: row.matchId,
          eventType: OUTBOX_EVENT_TYPES.COMMENTARY_UPDATED,
          aggregateId: row.id,
          seq: null,
          payload: streamEvent as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
          attempts: 0,
          createdAt: new Date(baseMs + idx),
        },
      };
    });

    const created = await tx.outboxEvent.createManyAndReturn({
      data: outboxRows.map((item) => item.data),
      select: { id: true, aggregateId: true },
    });
    const outboxIdByBallId = new Map(
      created.map((row) => [row.aggregateId, row.id]),
    );

    return outboxRows.map((item) => ({
      matchId: item.row.matchId,
      seq: item.row.seq,
      commentary: item.row.commentary,
      commentaryAt: item.commentaryAtIso,
      outboxEventId: outboxIdByBallId.get(item.row.id) ?? "",
      streamEvent: item.streamEvent,
    }));
  });
}

export interface CommentaryBacklogSnapshot {
  queueDepth: number;
  oldestPendingSeq: number | null;
  oldestPendingAtMs: number | null;
  newestSimulatorSeq: number | null;
  newestCommentarySeq: number | null;
}

/**
 * Computes active-cycle commentary backlog depth, oldest pending delivery, and
 * newest simulator vs commentary sequence numbers in one lightweight query.
 */
export async function getCommentaryBacklogSnapshot(
  prisma: PrismaClient,
  matchId?: string,
): Promise<CommentaryBacklogSnapshot> {
  const filterMatchId = matchId ?? null;
  const rows = await prisma.$queryRaw<
    Array<{
      queueDepth: number | bigint;
      oldestPendingSeq: number | null;
      oldestPendingAt: Date | null;
      newestSimulatorSeq: number | null;
      newestCommentarySeq: number | null;
    }>
  >`
    SELECT
      COUNT(*) FILTER (WHERE b."commentary" IS NULL)::int AS "queueDepth",
      MIN(b."seq") FILTER (WHERE b."commentary" IS NULL) AS "oldestPendingSeq",
      MIN(b."timestamp") FILTER (WHERE b."commentary" IS NULL) AS "oldestPendingAt",
      MAX(b."seq") AS "newestSimulatorSeq",
      MAX(b."seq") FILTER (WHERE b."commentary" IS NOT NULL) AS "newestCommentarySeq"
    FROM "Ball" b
    INNER JOIN "Match" m ON m."id" = b."matchId"
    WHERE b."cycle" = m."cycle"
      AND (CAST(${filterMatchId} AS text) IS NULL OR b."matchId" = ${filterMatchId})
  `;
  const row = rows[0];
  return {
    queueDepth: Number(row?.queueDepth ?? 0),
    oldestPendingSeq: row?.oldestPendingSeq ?? null,
    oldestPendingAtMs: row?.oldestPendingAt ? row.oldestPendingAt.getTime() : null,
    newestSimulatorSeq: row?.newestSimulatorSeq ?? null,
    newestCommentarySeq: row?.newestCommentarySeq ?? null,
  };
}
