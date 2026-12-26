import { describe, expect, it } from "vitest";
import type { BallEvent, BallStreamEvent } from "@krikbuzz/shared";
import type { MatchScoreboardView } from "../lib/api.ts";
import {
  applyBallEvent,
  applyChatEvent,
  applyCommentaryEvent,
  applyLeaderboardEvent,
  computeInningsFigures,
  createEmptyMatchStreamState,
  deriveLiveMatchView,
  mergeBallsSnapshot,
} from "../lib/matchState.ts";

function makeBall(overrides: Partial<BallEvent> = {}): BallEvent {
  const runs = overrides.runs ?? 1;
  const wideRuns = overrides.wideRuns ?? 0;
  const noBallRuns = overrides.noBallRuns ?? 0;
  const byeRuns = overrides.byeRuns ?? 0;
  const legByeRuns = overrides.legByeRuns ?? 0;
  const penaltyRuns = overrides.penaltyRuns ?? 0;
  const extras = wideRuns + noBallRuns + byeRuns + legByeRuns + penaltyRuns;
  const seq = overrides.seq ?? 1;
  return {
    id: `ball-${seq}`,
    matchId: "demo",
    seq,
    cycle: 1,
    innings: 1,
    over: 0,
    ball: 1,
    battingTeam: "Mumbai Strikers",
    bowlingTeam: "Delhi Royals",
    batter: "A. Sharma",
    bowler: "K. Singh",
    runs,
    wideRuns,
    noBallRuns,
    byeRuns,
    legByeRuns,
    penaltyRuns,
    extras,
    totalRuns: runs + extras,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    legalBall: wideRuns === 0 && noBallRuns === 0,
    commentary: null,
    commentaryAt: null,
    timestamp: "2026-12-23T05:00:00.000Z",
    ...overrides,
  };
}

function makeMatch(overrides: Partial<MatchScoreboardView> = {}): MatchScoreboardView {
  return {
    id: "demo",
    name: "Mumbai Strikers vs Delhi Royals",
    teamA: "Mumbai Strikers",
    teamB: "Delhi Royals",
    status: "live",
    oversLimit: 5,
    cycle: 1,
    nextSeq: 1,
    competition: "Krikbuzz T5",
    startTime: "2026-12-23T04:00:00.000Z",
    currentInnings: 1,
    target: null,
    innings1: { cycle: 1, innings: 1, runs: 0, extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 }, wickets: 0, legalBalls: 0, overs: "0.0", runRate: 0, lastSeq: 0, totalDeliveries: 0 },
    innings2: { cycle: 1, innings: 2, runs: 0, extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 }, wickets: 0, legalBalls: 0, overs: "0.0", runRate: 0, lastSeq: 0, totalDeliveries: 0 },
    battingTeam: "Mumbai Strikers",
    bowlingTeam: "Delhi Royals",
    striker: "A. Sharma",
    nonStriker: "R. Verma",
    bowler: "K. Singh",
    lastSeq: 0,
    ...overrides,
  };
}

describe("matchState stream reducer", () => {
  it("merges API snapshot in ascending seq order and deduplicates live ball replays", () => {
    let state = createEmptyMatchStreamState();
    state = mergeBallsSnapshot(state, [makeBall({ seq: 3, ball: 3, runs: 4 }), makeBall({ seq: 1, ball: 1, runs: 1 })]);
    expect(state.orderedBalls.map((b) => b.seq)).toEqual([1, 3]);
    expect(state.lastBallSeq).toBe(3);

    const replayEvent: BallStreamEvent = {
      type: "ball",
      eventId: "ball:demo:2",
      ...makeBall({ seq: 2, ball: 2, runs: 6 }),
    };
    state = applyBallEvent(state, replayEvent);
    expect(state.orderedBalls.map((b) => b.seq)).toEqual([1, 2, 3]);
    expect(state.lastBallSeq).toBe(3);

    // Duplicate delivery for seq 2 does not duplicate or regress cursor
    const dup = applyBallEvent(state, replayEvent);
    expect(dup).toBe(state);

    // Live delivery for seq 4 advances cursor
    state = applyBallEvent(state, {
      type: "ball",
      eventId: "ball:demo:4",
      ...makeBall({ seq: 4, ball: 4, runs: 0 }),
    });
    expect(state.orderedBalls.map((b) => b.seq)).toEqual([1, 2, 3, 4]);
    expect(state.lastBallSeq).toBe(4);
  });

  it("attaches commentary, chat, and leaderboard events without altering lastBallSeq", () => {
    let state = mergeBallsSnapshot(createEmptyMatchStreamState(), [
      makeBall({ seq: 1, ball: 1, runs: 4 }),
    ]);
    expect(state.lastBallSeq).toBe(1);

    state = applyCommentaryEvent(state, {
      type: "commentary",
      eventId: "commentary:demo:1",
      matchId: "demo",
      seq: 1,
      commentary: "Cracked through cover for four!",
      commentaryAt: "2026-12-23T05:00:02.000Z",
    });
    expect(state.orderedBalls[0]?.commentary).toBe("Cracked through cover for four!");
    expect(state.lastBallSeq).toBe(1);

    // Commentary for unknown seq is buffered safely without creating ghost balls or changing lastBallSeq
    const buffered = applyCommentaryEvent(state, {
      type: "commentary",
      matchId: "demo",
      seq: 99,
      commentary: "Ghost ball",
      commentaryAt: "2026-12-23T05:00:03.000Z",
    });
    expect(buffered.orderedBalls.map((b) => b.seq)).toEqual([1]);
    expect(buffered.lastBallSeq).toBe(1);
    expect(buffered.pendingCommentaryBySeq.get(99)).toEqual({
      commentary: "Ghost ball",
      commentaryAt: "2026-12-23T05:00:03.000Z",
    });
    // Duplicate buffered commentary is a no-op
    expect(
      applyCommentaryEvent(buffered, {
        type: "commentary",
        matchId: "demo",
        seq: 99,
        commentary: "Ghost ball",
        commentaryAt: "2026-12-23T05:00:03.000Z",
      }),
    ).toBe(buffered);

    // Chat event dedupes by id and never modifies lastBallSeq
    state = applyChatEvent(state, {
      type: "chat",
      id: "msg-1",
      matchId: "demo",
      userId: "u-1",
      userName: "Priya",
      text: "What a shot!",
      createdAt: "2026-12-23T05:00:04.000Z",
    });
    const dupChat = applyChatEvent(state, {
      id: "msg-1",
      matchId: "demo",
      userId: "u-1",
      userName: "Priya",
      text: "What a shot!",
      createdAt: "2026-12-23T05:00:04.000Z",
    });
    expect(dupChat).toBe(state);
    expect(state.chatMessages).toHaveLength(1);
    expect(state.lastBallSeq).toBe(1);

    // Leaderboard event increments version and dedupes by eventId without modifying lastBallSeq
    state = applyLeaderboardEvent(state, {
      type: "leaderboard",
      eventId: "leaderboard:demo:1:1:0",
      matchId: "demo",
      cycle: 1,
      innings: 1,
      over: 0,
      settledCount: 2,
    });
    expect(state.leaderboardVersion).toBe(1);
    const dupLb = applyLeaderboardEvent(state, {
      type: "leaderboard",
      eventId: "leaderboard:demo:1:1:0",
      matchId: "demo",
      cycle: 1,
      innings: 1,
      over: 0,
      settledCount: 2,
    });
    expect(dupLb).toBe(state);
    expect(state.lastBallSeq).toBe(1);
  });

  it("derives expectedPredictionOver matching backend lock rules", () => {
    const match = makeMatch({ oversLimit: 2 });

    // Before first ball of innings 1 over 0 -> over 0 is eligible
    const beforeFirst = deriveLiveMatchView(match, []);
    expect(beforeFirst.expectedPredictionOver).toEqual({ innings: 1, over: 0 });

    // Once ball 1 of over 0 is bowled -> over 0 locks, over 1 is eligible
    const midOver0 = deriveLiveMatchView(match, [makeBall({ seq: 1, over: 0, ball: 1 })]);
    expect(midOver0.expectedPredictionOver).toEqual({ innings: 1, over: 1 });

    // Complete over 0 (6 legal balls) -> over 1 hasn't started, still eligible
    const over0Complete = deriveLiveMatchView(
      match,
      [1, 2, 3, 4, 5, 6].map((i) => makeBall({ seq: i, over: 0, ball: i })),
    );
    expect(over0Complete.expectedPredictionOver).toEqual({ innings: 1, over: 1 });

    // Once over 1 (the final over of innings 1) starts -> no next over in innings 1
    const midFinalOver = deriveLiveMatchView(match, [
      ...[1, 2, 3, 4, 5, 6].map((i) => makeBall({ seq: i, over: 0, ball: i })),
      makeBall({ seq: 7, over: 1, ball: 1 }),
    ]);
    expect(midFinalOver.expectedPredictionOver).toBeNull();
  });

  it("computes batting and bowling figures accurately including extras and run-outs", () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, batter: "A. Sharma", bowler: "K. Singh", runs: 4, ball: 1 }),
      makeBall({ seq: 2, batter: "A. Sharma", bowler: "K. Singh", runs: 0, wideRuns: 1, legalBall: false, ball: 2 }),
      makeBall({ seq: 3, batter: "A. Sharma", bowler: "K. Singh", runs: 6, ball: 2 }),
      makeBall({
        seq: 4,
        batter: "A. Sharma",
        bowler: "K. Singh",
        runs: 0,
        ball: 3,
        wicket: true,
        dismissalType: "RUN_OUT",
        dismissedBatter: "R. Verma",
      }),
      makeBall({
        seq: 5,
        batter: "A. Sharma",
        bowler: "K. Singh",
        runs: 0,
        ball: 4,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: "A. Sharma",
      }),
    ];

    const figures = computeInningsFigures(balls, 1, 1);
    const sharma = figures.batters.find((b) => b.batter === "A. Sharma");
    const verma = figures.batters.find((b) => b.batter === "R. Verma");
    const singh = figures.bowlers.find((b) => b.bowler === "K. Singh");

    expect(sharma).toMatchObject({ runs: 10, balls: 4, fours: 1, sixes: 1, dismissed: true, dismissalType: "BOWLED" });
    expect(verma).toMatchObject({ runs: 0, balls: 0, dismissed: true, dismissalType: "RUN_OUT" });
    // Run-out is NOT credited to bowler; wide counts against bowler runs but not legal balls
    expect(singh).toMatchObject({ overs: "0.4", runs: 11, wickets: 1 });
  });

  it("buffers out-of-order commentary, hydrates on ball/snapshot arrival, and bounds pending keys", () => {
    let state = createEmptyMatchStreamState();

    // Commentary arrives BEFORE its live ball event (seq 10) and BEFORE a snapshot (seq 11)
    state = applyCommentaryEvent(state, {
      type: "commentary",
      eventId: "commentary:demo:10",
      matchId: "demo",
      seq: 10,
      commentary: "FOUR — punched cleanly down the ground.",
      commentaryAt: "2026-12-23T05:01:00.000Z",
    });
    state = applyCommentaryEvent(state, {
      type: "commentary",
      eventId: "commentary:demo:11",
      matchId: "demo",
      seq: 11,
      commentary: "Solid dot ball back to the bowler.",
      commentaryAt: "2026-12-23T05:01:03.000Z",
    });
    expect(state.orderedBalls).toHaveLength(0);
    expect(state.lastBallSeq).toBe(0);
    expect(state.pendingCommentaryBySeq.size).toBe(2);

    // Live ball event for seq 10 arrives with commentary: null -> hydrates immediately and clears buffer
    state = applyBallEvent(state, {
      type: "ball",
      eventId: "ball:demo:10",
      ...makeBall({ seq: 10, runs: 4, commentary: null }),
    });
    expect(state.orderedBalls.map((b) => b.seq)).toEqual([10]);
    expect(state.orderedBalls[0]?.commentary).toBe("FOUR — punched cleanly down the ground.");
    expect(state.orderedBalls[0]?.commentaryAt).toBe("2026-12-23T05:01:00.000Z");
    expect(state.pendingCommentaryBySeq.has(10)).toBe(false);
    expect(state.lastBallSeq).toBe(10);

    // Snapshot arrives with seq 11 commentary: null -> hydrates immediately and clears buffer
    state = mergeBallsSnapshot(state, [makeBall({ seq: 11, runs: 0, commentary: null })]);
    expect(state.orderedBalls.map((b) => b.seq)).toEqual([10, 11]);
    expect(state.orderedBalls[1]?.commentary).toBe("Solid dot ball back to the bowler.");
    expect(state.pendingCommentaryBySeq.has(11)).toBe(false);
    expect(state.lastBallSeq).toBe(11);

    // Pending buffer is bounded at 200 entries (evicts oldest)
    for (let seq = 100; seq < 320; seq += 1) {
      state = applyCommentaryEvent(state, {
        type: "commentary",
        matchId: "demo",
        seq,
        commentary: `Ball ${seq} commentary`,
        commentaryAt: "2026-12-23T05:02:00.000Z",
      });
    }
    expect(state.pendingCommentaryBySeq.size).toBe(200);
    expect(state.pendingCommentaryBySeq.has(100)).toBe(false);
    expect(state.pendingCommentaryBySeq.has(319)).toBe(true);
  });
});
