import {
  computeRunRate,
  deriveMatchState,
  formatOvers,
  type BallEvent,
  type BallStreamEvent,
  type ChatStreamEvent,
  type CommentaryStreamEvent,
  type DerivedMatchState,
  type LeaderboardStreamEvent,
} from "@krikbuzz/shared";
import type { ChatMessageRecord, MatchScoreboardView } from "./api.ts";

export type MatchWsStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

const MAX_PENDING_COMMENTARY_KEYS = 200;

export interface MatchStreamState {
  ballsBySeq: Map<number, BallEvent>;
  orderedBalls: BallEvent[];
  pendingCommentaryBySeq: Map<number, { commentary: string; commentaryAt: string }>;
  lastBallSeq: number;
  chatMessages: ChatMessageRecord[];
  seenChatIds: Set<string>;
  leaderboardVersion: number;
  seenLeaderboardKeys: Set<string>;
  wsError: string | null;
}

export function createEmptyMatchStreamState(): MatchStreamState {
  return {
    ballsBySeq: new Map<number, BallEvent>(),
    orderedBalls: [],
    pendingCommentaryBySeq: new Map<number, { commentary: string; commentaryAt: string }>(),
    lastBallSeq: 0,
    chatMessages: [],
    seenChatIds: new Set<string>(),
    leaderboardVersion: 0,
    seenLeaderboardKeys: new Set<string>(),
    wsError: null,
  };
}

function toSortedBalls(map: Map<number, BallEvent>): BallEvent[] {
  return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
}

/**
 * Merges an authoritative ball snapshot (from API) without duplicating or
 * moving the ball replay cursor backwards.
 */
export function mergeBallsSnapshot(
  prev: MatchStreamState,
  incoming: readonly BallEvent[],
): MatchStreamState {
  if (incoming.length === 0) return prev;
  const nextMap = new Map(prev.ballsBySeq);
  let nextPending = prev.pendingCommentaryBySeq;
  let lastSeq = prev.lastBallSeq;
  let changed = false;

  for (const ball of incoming) {
    const existing = nextMap.get(ball.seq);
    const pending = nextPending.get(ball.seq);
    if (!existing) {
      const hydrated =
        !ball.commentary && pending
          ? {
              ...ball,
              commentary: pending.commentary,
              commentaryAt: pending.commentaryAt,
            }
          : ball;
      nextMap.set(ball.seq, hydrated);
      if (pending) {
        if (nextPending === prev.pendingCommentaryBySeq) {
          nextPending = new Map(prev.pendingCommentaryBySeq);
        }
        nextPending.delete(ball.seq);
      }
      changed = true;
    } else if (!existing.commentary && (ball.commentary || pending)) {
      // Preserve/hydrate newly persisted commentary without duplicating the ball.
      nextMap.set(ball.seq, {
        ...existing,
        commentary: ball.commentary ?? pending!.commentary,
        commentaryAt: ball.commentaryAt ?? pending?.commentaryAt ?? existing.commentaryAt,
      });
      if (pending) {
        if (nextPending === prev.pendingCommentaryBySeq) {
          nextPending = new Map(prev.pendingCommentaryBySeq);
        }
        nextPending.delete(ball.seq);
      }
      changed = true;
    }
    if (ball.seq > lastSeq) {
      lastSeq = ball.seq;
    }
  }

  if (!changed && lastSeq === prev.lastBallSeq) {
    return prev;
  }

  return {
    ...prev,
    ballsBySeq: nextMap,
    orderedBalls: toSortedBalls(nextMap),
    pendingCommentaryBySeq: nextPending,
    lastBallSeq: lastSeq,
    wsError: null,
  };
}

/**
 * Applies a single live/replayed `type: "ball"` event with strict deduplication.
 */
export function applyBallEvent(
  prev: MatchStreamState,
  event: BallStreamEvent,
): MatchStreamState {
  const existing = prev.ballsBySeq.get(event.seq);
  if (existing) {
    if (!existing.commentary && event.commentary) {
      const nextMap = new Map(prev.ballsBySeq);
      nextMap.set(event.seq, {
        ...existing,
        commentary: event.commentary,
        commentaryAt: event.commentaryAt ?? existing.commentaryAt,
      });
      return {
        ...prev,
        ballsBySeq: nextMap,
        orderedBalls: toSortedBalls(nextMap),
      };
    }
    return prev;
  }

  const nextMap = new Map(prev.ballsBySeq);
  const { type: _type, eventId: _eventId, ...rawBall } = event;
  const pending = prev.pendingCommentaryBySeq.get(rawBall.seq);
  let nextPending = prev.pendingCommentaryBySeq;
  const ball =
    !rawBall.commentary && pending
      ? {
          ...rawBall,
          commentary: pending.commentary,
          commentaryAt: pending.commentaryAt,
        }
      : rawBall;
  if (pending) {
    nextPending = new Map(prev.pendingCommentaryBySeq);
    nextPending.delete(rawBall.seq);
  }
  nextMap.set(ball.seq, ball);

  return {
    ...prev,
    ballsBySeq: nextMap,
    orderedBalls: toSortedBalls(nextMap),
    pendingCommentaryBySeq: nextPending,
    lastBallSeq: Math.max(prev.lastBallSeq, ball.seq),
    wsError: null,
  };
}

/**
 * Attaches AI commentary to an existing persisted ball WITHOUT modifying
 * `lastBallSeq` or inserting a duplicate delivery.
 */
export function applyCommentaryEvent(
  prev: MatchStreamState,
  event: CommentaryStreamEvent,
): MatchStreamState {
  const existing = prev.ballsBySeq.get(event.seq);
  if (!existing) {
    // Buffer commentary briefly in case it arrives ahead of its ball event.
    const curPending = prev.pendingCommentaryBySeq.get(event.seq);
    if (curPending?.commentary === event.commentary) {
      return prev;
    }
    const nextPending = new Map(prev.pendingCommentaryBySeq);
    nextPending.set(event.seq, {
      commentary: event.commentary,
      commentaryAt: event.commentaryAt,
    });
    if (nextPending.size > MAX_PENDING_COMMENTARY_KEYS) {
      const oldest = nextPending.keys().next().value;
      if (oldest !== undefined) {
        nextPending.delete(oldest);
      }
    }
    return {
      ...prev,
      pendingCommentaryBySeq: nextPending,
    };
  }
  if (existing.commentary === event.commentary) {
    return prev;
  }

  const nextMap = new Map(prev.ballsBySeq);
  nextMap.set(event.seq, {
    ...existing,
    commentary: event.commentary,
    commentaryAt: event.commentaryAt,
  });

  return {
    ...prev,
    ballsBySeq: nextMap,
    orderedBalls: toSortedBalls(nextMap),
  };
}

/**
 * Appends an approved chat event with deduplication by message ID.
 * NEVER touches `lastBallSeq` or ball lists.
 */
export function applyChatEvent(
  prev: MatchStreamState,
  event: ChatStreamEvent | ChatMessageRecord,
): MatchStreamState {
  if (prev.seenChatIds.has(event.id)) {
    return prev;
  }
  const nextSeen = new Set(prev.seenChatIds);
  nextSeen.add(event.id);

  const msg: ChatMessageRecord = {
    id: event.id,
    matchId: event.matchId,
    userId: event.userId,
    userName: event.userName,
    text: event.text,
    createdAt: event.createdAt,
  };

  return {
    ...prev,
    seenChatIds: nextSeen,
    chatMessages: [...prev.chatMessages, msg],
  };
}

/**
 * Marks leaderboard dirty when settlement arrives.
 * NEVER touches `lastBallSeq` or ball lists.
 */
export function applyLeaderboardEvent(
  prev: MatchStreamState,
  event: LeaderboardStreamEvent,
): MatchStreamState {
  const key =
    event.eventId ??
    `leaderboard:${event.matchId}:${event.cycle ?? 0}:${event.innings ?? 0}:${event.over ?? 0}`;
  if (prev.seenLeaderboardKeys.has(key)) {
    return prev;
  }
  const nextKeys = new Set(prev.seenLeaderboardKeys);
  nextKeys.add(key);

  return {
    ...prev,
    seenLeaderboardKeys: nextKeys,
    leaderboardVersion: prev.leaderboardVersion + 1,
  };
}

/**
 * Derives the live scoreboard from the authoritative match metadata and the
 * latest replayed/live balls using shared `@krikbuzz/shared` cricket logic.
 */
export function deriveLiveMatchView(
  match: MatchScoreboardView,
  orderedBalls: readonly BallEvent[],
): { state: DerivedMatchState; activeCycle: number; expectedPredictionOver: { innings: 1 | 2; over: number } | null } {
  const latestCycle = orderedBalls.reduce(
    (max, b) => (b.cycle > max ? b.cycle : max),
    match.cycle,
  );
  const ballsInCycle = orderedBalls.filter((b) => b.cycle === latestCycle);

  const state = deriveMatchState({
    cycle: latestCycle,
    oversLimit: match.oversLimit,
    teamA: match.teamA,
    teamB: match.teamB,
    status: match.status,
    ballsInCycle,
    autoLoop: false,
  });

  let expectedPredictionOver: { innings: 1 | 2; over: number } | null = null;
  if (!state.isCycleComplete) {
    const hasCurrentOverStarted = ballsInCycle.some(
      (b) => b.innings === state.innings && b.over === state.over,
    );
    const expectedOver = hasCurrentOverStarted ? state.over + 1 : state.over;
    if (expectedOver < match.oversLimit) {
      expectedPredictionOver = { innings: state.innings, over: expectedOver };
    }
  }

  return { state, activeCycle: latestCycle, expectedPredictionOver };
}

export interface UiBatterRow {
  batter: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  dismissed: boolean;
  dismissalType: string | null;
}

export interface UiBowlerRow {
  bowler: string;
  overs: string;
  runs: number;
  wickets: number;
  economy: number;
}

const NON_BOWLER_DISMISSALS = new Set([
  "RUN_OUT",
  "RETIRED_OUT",
  "OBSTRUCTING_THE_FIELD",
]);

export function computeInningsFigures(
  balls: readonly BallEvent[],
  cycle: number,
  innings: 1 | 2,
): { batters: UiBatterRow[]; bowlers: UiBowlerRow[] } {
  const scoped = balls.filter((b) => b.cycle === cycle && b.innings === innings);
  const batMap = new Map<string, UiBatterRow>();
  const bowlMap = new Map<
    string,
    { bowler: string; legalBalls: number; runs: number; wickets: number }
  >();

  for (const b of scoped) {
    let bat = batMap.get(b.batter);
    if (!bat) {
      bat = {
        batter: b.batter,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        dismissed: false,
        dismissalType: null,
      };
      batMap.set(b.batter, bat);
    }
    bat.runs += b.runs;
    if (b.wideRuns === 0) bat.balls += 1;
    if (b.runs === 4) bat.fours += 1;
    if (b.runs === 6) bat.sixes += 1;

    if (b.wicket && b.dismissedBatter) {
      let dismissed = batMap.get(b.dismissedBatter);
      if (!dismissed) {
        dismissed = {
          batter: b.dismissedBatter,
          runs: 0,
          balls: 0,
          fours: 0,
          sixes: 0,
          strikeRate: 0,
          dismissed: false,
          dismissalType: null,
        };
        batMap.set(b.dismissedBatter, dismissed);
      }
      dismissed.dismissed = true;
      dismissed.dismissalType = b.dismissalType ?? null;
    }

    let bowl = bowlMap.get(b.bowler);
    if (!bowl) {
      bowl = { bowler: b.bowler, legalBalls: 0, runs: 0, wickets: 0 };
      bowlMap.set(b.bowler, bowl);
    }
    if (b.legalBall) bowl.legalBalls += 1;
    bowl.runs += b.runs + b.wideRuns + b.noBallRuns;
    if (b.wicket && (!b.dismissalType || !NON_BOWLER_DISMISSALS.has(b.dismissalType))) {
      bowl.wickets += 1;
    }
  }

  const batters = Array.from(batMap.values())
    .map((row) => ({
      ...row,
      strikeRate: row.balls === 0 ? 0 : Math.round((row.runs / row.balls) * 1000) / 10,
    }))
    .sort((a, b) => b.runs - a.runs);

  const bowlers: UiBowlerRow[] = Array.from(bowlMap.values())
    .map((row) => ({
      bowler: row.bowler,
      overs: formatOvers(row.legalBalls),
      runs: row.runs,
      wickets: row.wickets,
      economy: computeRunRate(row.runs, row.legalBalls),
    }))
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);

  return { batters, bowlers };
}
