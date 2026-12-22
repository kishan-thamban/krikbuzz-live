import { describe, expect, it } from "vitest";
import {
  deriveMatchState,
  finalizeAndValidateDelivery,
  generateSimulatedDelivery,
  type PersistedBallSnapshot,
} from "./simulator.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("simulator state derivation and delivery generator", () => {
  it("generates 1,000 consecutive rule-compliant deliveries across overs, innings, and cycles", () => {
    const rng = mulberry32(42);
    const balls: PersistedBallSnapshot[] = [];
    let cycle = 1;
    let sawWide = false;
    let sawNoBall = false;
    let sawByeOrLegBye = false;
    let sawPenalty = false;
    let sawIllegalWicket = false;
    let sawCycleRollover = false;

    for (let seq = 1; seq <= 1000; seq++) {
      const state = deriveMatchState({
        cycle,
        oversLimit: 2,
        teamA: "India",
        teamB: "Australia",
        status: "live",
        ballsInCycle: balls.filter((b) => b.cycle === cycle),
        autoLoop: true,
      });

      if (state.shouldStartNewCycle) {
        sawCycleRollover = true;
        cycle = state.cycle;
      }

      const draft = generateSimulatedDelivery(state, rng);
      const { extras, totalRuns, legalBall } = finalizeAndValidateDelivery({
        seq,
        state,
        draft,
      });

      if (draft.wideRuns > 0) sawWide = true;
      if (draft.noBallRuns > 0) sawNoBall = true;
      if (draft.byeRuns > 0 || draft.legByeRuns > 0) sawByeOrLegBye = true;
      if (draft.penaltyRuns > 0) sawPenalty = true;
      if (draft.wicket && !legalBall) sawIllegalWicket = true;

      balls.push({
        seq,
        cycle: state.cycle,
        innings: state.innings,
        over: state.over,
        ball: state.nextBallPosition,
        battingTeam: state.battingTeam,
        bowlingTeam: state.bowlingTeam,
        batter: state.striker,
        bowler: state.bowler,
        runs: draft.runs,
        wideRuns: draft.wideRuns,
        noBallRuns: draft.noBallRuns,
        byeRuns: draft.byeRuns,
        legByeRuns: draft.legByeRuns,
        penaltyRuns: draft.penaltyRuns,
        totalRuns,
        wicket: draft.wicket,
        dismissedBatter: draft.dismissedBatter,
        legalBall,
      });
      expect(totalRuns).toBe(draft.runs + extras);
    }

    expect(sawWide).toBe(true);
    expect(sawNoBall).toBe(true);
    expect(sawByeOrLegBye).toBe(true);
    expect(sawPenalty).toBe(true);
    expect(sawIllegalWicket).toBe(true);
    expect(sawCycleRollover).toBe(true);
    expect(cycle).toBeGreaterThan(1);
  });

  it("rotates batters correctly on non-striker run-out and preserves striker on strike", () => {
    const baseBalls: PersistedBallSnapshot[] = [
      {
        seq: 1,
        cycle: 1,
        innings: 1,
        over: 0,
        ball: 1,
        battingTeam: "India",
        bowlingTeam: "Australia",
        batter: "Rohit Sharma",
        bowler: "Mitchell Starc",
        runs: 0,
        wideRuns: 1,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        totalRuns: 1,
        wicket: true,
        dismissedBatter: "Yashasvi Jaiswal", // Non-striker run-out on wide
        legalBall: false,
      },
    ];

    const state = deriveMatchState({
      cycle: 1,
      oversLimit: 20,
      teamA: "India",
      teamB: "Australia",
      status: "live",
      ballsInCycle: baseBalls,
      autoLoop: true,
    });

    expect(state.striker).toBe("Rohit Sharma");
    expect(state.nonStriker).toBe("Virat Kohli");
    expect(state.legalBallsInOver).toBe(0);
    expect(state.nextBallPosition).toBe(1);
    expect(state.innings1.wickets).toBe(1);
    expect(state.innings1.overs).toBe("0.0");
  });

  it("transitions from innings 1 to innings 2 with target and completes chase", () => {
    // 1-over match: 6 legal balls scoring 1 run each -> 6/0 (target 7)
    const inn1Balls: PersistedBallSnapshot[] = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ball: i + 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      batter: "Rohit Sharma",
      bowler: "Mitchell Starc",
      runs: 1,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      totalRuns: 1,
      wicket: false,
      dismissedBatter: null,
      legalBall: true,
    }));

    const inn2Start = deriveMatchState({
      cycle: 1,
      oversLimit: 1,
      teamA: "India",
      teamB: "Australia",
      status: "live",
      ballsInCycle: inn1Balls,
      autoLoop: false,
    });

    expect(inn2Start.innings).toBe(2);
    expect(inn2Start.battingTeam).toBe("Australia");
    expect(inn2Start.target).toBe(7);
    expect(inn2Start.over).toBe(0);
    expect(inn2Start.nextBallPosition).toBe(1);

    // Australia hits 6 then 1 -> target chased in 2 balls
    const withChase: PersistedBallSnapshot[] = [
      ...inn1Balls,
      {
        ...inn1Balls[0]!,
        seq: 7,
        innings: 2,
        ball: 1,
        battingTeam: "Australia",
        bowlingTeam: "India",
        runs: 6,
        totalRuns: 6,
      },
      {
        ...inn1Balls[0]!,
        seq: 8,
        innings: 2,
        ball: 2,
        battingTeam: "Australia",
        bowlingTeam: "India",
        runs: 1,
        totalRuns: 1,
      },
    ];

    const completed = deriveMatchState({
      cycle: 1,
      oversLimit: 1,
      teamA: "India",
      teamB: "Australia",
      status: "live",
      ballsInCycle: withChase,
      autoLoop: false,
    });
    expect(completed.isCycleComplete).toBe(true);
    expect(completed.status).toBe("completed");
    expect(completed.shouldStartNewCycle).toBe(false);

    const looped = deriveMatchState({
      cycle: 1,
      oversLimit: 1,
      teamA: "India",
      teamB: "Australia",
      status: "live",
      ballsInCycle: withChase,
      autoLoop: true,
    });
    expect(looped.shouldStartNewCycle).toBe(true);
    expect(looped.cycle).toBe(2);
    expect(looped.innings).toBe(1);
    expect(looped.battingTeam).toBe("India");
  });
});
