import {
  computeExtrasTotal,
  computeNextBallPosition,
  isLegalDelivery,
  isOverComplete,
  summarizeInningsScore,
  validateBallDelivery,
  type ScoreableBall,
} from "./cricket.js";
import type {
  BallExtras,
  DismissalType,
  Innings,
  InningsScore,
  MatchStatus,
} from "./types.js";

export interface TeamRoster {
  teamName: string;
  batters: readonly string[];
  bowlers: readonly string[];
}

export const DEMO_TEAM_A: TeamRoster = {
  teamName: "India",
  batters: [
    "Rohit Sharma",
    "Yashasvi Jaiswal",
    "Virat Kohli",
    "Suryakumar Yadav",
    "Rishabh Pant",
    "Hardik Pandya",
    "Ravindra Jadeja",
    "Axar Patel",
    "Kuldeep Yadav",
    "Jasprit Bumrah",
    "Arshdeep Singh",
  ],
  bowlers: [
    "Jasprit Bumrah",
    "Arshdeep Singh",
    "Hardik Pandya",
    "Kuldeep Yadav",
    "Ravindra Jadeja",
  ],
};

export const DEMO_TEAM_B: TeamRoster = {
  teamName: "Australia",
  batters: [
    "Travis Head",
    "David Warner",
    "Mitchell Marsh",
    "Glenn Maxwell",
    "Marcus Stoinis",
    "Tim David",
    "Matthew Wade",
    "Pat Cummins",
    "Mitchell Starc",
    "Adam Zampa",
    "Josh Hazlewood",
  ],
  bowlers: [
    "Mitchell Starc",
    "Josh Hazlewood",
    "Pat Cummins",
    "Adam Zampa",
    "Glenn Maxwell",
  ],
};

export function getRosterForTeam(teamName: string, fallback: TeamRoster): TeamRoster {
  if (teamName.toLowerCase() === DEMO_TEAM_A.teamName.toLowerCase()) {
    return DEMO_TEAM_A;
  }
  if (teamName.toLowerCase() === DEMO_TEAM_B.teamName.toLowerCase()) {
    return DEMO_TEAM_B;
  }
  return { ...fallback, teamName };
}

export interface PersistedBallSnapshot extends ScoreableBall {
  over: number;
  ball: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  bowler: string;
  runs: number;
  dismissedBatter?: string | null;
}

export interface DerivedMatchState {
  cycle: number;
  status: MatchStatus;
  innings: Innings;
  over: number;
  nextBallPosition: number;
  legalBallsInOver: number;
  battingTeam: string;
  bowlingTeam: string;
  striker: string;
  nonStriker: string;
  bowler: string;
  target: number | null;
  innings1: InningsScore;
  innings2: InningsScore;
  isCycleComplete: boolean;
  shouldStartNewCycle: boolean;
}

export interface DeliveryDraft extends BallExtras {
  runs: number;
  wicket: boolean;
  dismissalType: DismissalType | null;
  dismissedBatter: string | null;
}

/**
 * Reconstructs exact live match state purely from persisted deliveries
 * for the current cycle — zero process-memory-only simulator state.
 */
export function deriveMatchState(params: {
  cycle: number;
  oversLimit: number;
  teamA: string;
  teamB: string;
  status: MatchStatus;
  ballsInCycle: readonly PersistedBallSnapshot[];
  autoLoop: boolean;
}): DerivedMatchState {
  const ordered = params.ballsInCycle
    .filter((b) => b.cycle === params.cycle)
    .slice()
    .sort((a, b) => a.seq - b.seq);

  const innings1 = summarizeInningsScore(ordered, {
    cycle: params.cycle,
    innings: 1,
  });
  const innings2 = summarizeInningsScore(ordered, {
    cycle: params.cycle,
    innings: 2,
  });

  const maxLegalBalls = params.oversLimit * 6;
  const innings1Done =
    innings1.wickets >= 10 || innings1.legalBalls >= maxLegalBalls;
  const target = innings1Done ? innings1.runs + 1 : null;
  const innings2Done =
    innings1Done &&
    (innings2.wickets >= 10 ||
      innings2.legalBalls >= maxLegalBalls ||
      (target !== null && innings2.runs >= target));

  const isCycleComplete = innings1Done && innings2Done;
  const shouldStartNewCycle = isCycleComplete && params.autoLoop;

  const activeInnings: Innings =
    shouldStartNewCycle || !innings1Done ? 1 : 2;
  const effectiveCycle = shouldStartNewCycle ? params.cycle + 1 : params.cycle;

  const battingTeam = activeInnings === 1 ? params.teamA : params.teamB;
  const bowlingTeam = activeInnings === 1 ? params.teamB : params.teamA;

  const battingRoster = getRosterForTeam(battingTeam, DEMO_TEAM_A);
  const bowlingRoster = getRosterForTeam(bowlingTeam, DEMO_TEAM_B);

  const activeBalls = shouldStartNewCycle
    ? []
    : ordered.filter((b) => b.innings === activeInnings);

  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextBatterIdx = 2;
  let currentOver = 0;
  let legalInOver = 0;

  for (const ball of activeBalls) {
    if (ball.wicket) {
      const dismissedName = ball.dismissedBatter ?? ball.batter;
      const strikerName = battingRoster.batters[strikerIdx] ?? `Batter ${strikerIdx + 1}`;
      const nonStrikerName =
        battingRoster.batters[nonStrikerIdx] ?? `Batter ${nonStrikerIdx + 1}`;

      if (dismissedName === nonStrikerName) {
        nonStrikerIdx = Math.min(nextBatterIdx, battingRoster.batters.length - 1);
      } else {
        strikerIdx = Math.min(nextBatterIdx, battingRoster.batters.length - 1);
      }
      if (strikerName && nextBatterIdx < battingRoster.batters.length) {
        nextBatterIdx += 1;
      }
    }

    // Rotate strike on odd running runs (batter runs + byes + leg-byes)
    const runningRuns = ball.runs + ball.byeRuns + ball.legByeRuns;
    if (runningRuns % 2 === 1) {
      const tmp = strikerIdx;
      strikerIdx = nonStrikerIdx;
      nonStrikerIdx = tmp;
    }

    if (ball.legalBall) {
      legalInOver += 1;
      if (isOverComplete(legalInOver)) {
        currentOver += 1;
        legalInOver = 0;
        // Swap strike at end of over
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
      }
    }
  }

  const striker = battingRoster.batters[strikerIdx] ?? `Batter ${strikerIdx + 1}`;
  const nonStriker =
    battingRoster.batters[nonStrikerIdx] ?? `Batter ${nonStrikerIdx + 1}`;
  const bowler =
    bowlingRoster.bowlers[currentOver % bowlingRoster.bowlers.length] ??
    `Bowler ${(currentOver % 5) + 1}`;

  const nextStatus: MatchStatus =
    isCycleComplete && !params.autoLoop ? "completed" : "live";

  return {
    cycle: effectiveCycle,
    status: nextStatus,
    innings: activeInnings,
    over: currentOver,
    legalBallsInOver: legalInOver,
    nextBallPosition: computeNextBallPosition(legalInOver),
    battingTeam,
    bowlingTeam,
    striker,
    nonStriker,
    bowler,
    target: shouldStartNewCycle ? null : target,
    innings1: shouldStartNewCycle
      ? summarizeInningsScore([], { cycle: effectiveCycle, innings: 1 })
      : innings1,
    innings2: shouldStartNewCycle
      ? summarizeInningsScore([], { cycle: effectiveCycle, innings: 2 })
      : innings2,
    isCycleComplete,
    shouldStartNewCycle,
  };
}

/**
 * Generates a realistic, rule-compliant cricket delivery including wides,
 * no-balls (with batter runs, byes, or leg-byes), byes, leg-byes, occasional
 * batting-side penalty runs, and legal/illegal dismissals (incl. non-striker run-out).
 */
export function generateSimulatedDelivery(
  state: Pick<DerivedMatchState, "striker" | "nonStriker">,
  rng: () => number = Math.random,
): DeliveryDraft {
  const roll = rng();

  // Normal fair scoring deliveries (~76%)
  if (roll < 0.24) {
    return noExtras({ runs: 0 });
  }
  if (roll < 0.48) {
    return noExtras({ runs: 1 });
  }
  if (roll < 0.58) {
    return noExtras({ runs: 2 });
  }
  if (roll < 0.61) {
    return noExtras({ runs: 3 });
  }
  if (roll < 0.72) {
    return noExtras({ runs: 4 });
  }
  if (roll < 0.78) {
    return noExtras({ runs: 6 });
  }

  // Wickets (~7%)
  if (roll < 0.85) {
    const wRoll = rng();
    if (wRoll < 0.28) {
      return noExtras({
        runs: 0,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: state.striker,
      });
    }
    if (wRoll < 0.60) {
      return noExtras({
        runs: 0,
        wicket: true,
        dismissalType: "CAUGHT",
        dismissedBatter: state.striker,
      });
    }
    if (wRoll < 0.76) {
      return noExtras({
        runs: 0,
        wicket: true,
        dismissalType: "LBW",
        dismissedBatter: state.striker,
      });
    }
    if (wRoll < 0.84) {
      // Stumped off a wide (illegal delivery wicket)
      return {
        runs: 0,
        wideRuns: 1,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "STUMPED",
        dismissedBatter: state.striker,
      };
    }
    if (wRoll < 0.92) {
      // Non-striker run-out on a fair delivery
      return noExtras({
        runs: 0,
        wicket: true,
        dismissalType: "RUN_OUT",
        dismissedBatter: state.nonStriker,
      });
    }
    // Run-out on a no-ball (illegal delivery wicket)
    return {
      runs: 0,
      wideRuns: 0,
      noBallRuns: 1,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      wicket: true,
      dismissalType: "RUN_OUT",
      dismissedBatter: state.nonStriker,
    };
  }

  // Extras (~15%)
  if (roll < 0.91) {
    // Wide (1 or 2)
    return {
      runs: 0,
      wideRuns: rng() < 0.8 ? 1 : 2,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      wicket: false,
      dismissalType: null,
      dismissedBatter: null,
    };
  }
  if (roll < 0.95) {
    // No-ball combinations: bat runs, byes, or leg-byes
    const nbRoll = rng();
    if (nbRoll < 0.5) {
      const batRuns = nbRoll < 0.25 ? 0 : nbRoll < 0.4 ? 1 : 4;
      return {
        runs: batRuns,
        wideRuns: 0,
        noBallRuns: 1,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      };
    }
    if (nbRoll < 0.78) {
      return {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 1,
        byeRuns: rng() < 0.6 ? 1 : 4,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      };
    }
    return {
      runs: 0,
      wideRuns: 0,
      noBallRuns: 1,
      byeRuns: 0,
      legByeRuns: rng() < 0.7 ? 1 : 2,
      penaltyRuns: 0,
      wicket: false,
      dismissalType: null,
      dismissedBatter: null,
    };
  }
  if (roll < 0.975) {
    // Legal bye
    return {
      runs: 0,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: rng() < 0.75 ? 1 : 4,
      legByeRuns: 0,
      penaltyRuns: 0,
      wicket: false,
      dismissalType: null,
      dismissedBatter: null,
    };
  }
  if (roll < 0.992) {
    // Legal leg-bye
    return {
      runs: 0,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: rng() < 0.7 ? 1 : 2,
      penaltyRuns: 0,
      wicket: false,
      dismissalType: null,
      dismissedBatter: null,
    };
  }
  // Rare batting-side 5-run penalty on a fair delivery
  return {
    runs: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 5,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
  };
}

function noExtras(input: {
  runs: number;
  wicket?: boolean;
  dismissalType?: DismissalType | null;
  dismissedBatter?: string | null;
}): DeliveryDraft {
  return {
    runs: input.runs,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    wicket: input.wicket ?? false,
    dismissalType: input.dismissalType ?? null,
    dismissedBatter: input.dismissedBatter ?? null,
  };
}

/**
 * Expands and validates a DeliveryDraft against full cricket rules before DB insert.
 */
export function finalizeAndValidateDelivery(params: {
  seq: number;
  state: DerivedMatchState;
  draft: DeliveryDraft;
}) {
  const extras = computeExtrasTotal(params.draft);
  const totalRuns = params.draft.runs + extras;
  const legalBall = isLegalDelivery(params.draft);

  const check = validateBallDelivery({
    seq: params.seq,
    cycle: params.state.cycle,
    innings: params.state.innings,
    over: params.state.over,
    ball: params.state.nextBallPosition,
    runs: params.draft.runs,
    wideRuns: params.draft.wideRuns,
    noBallRuns: params.draft.noBallRuns,
    byeRuns: params.draft.byeRuns,
    legByeRuns: params.draft.legByeRuns,
    penaltyRuns: params.draft.penaltyRuns,
    extras,
    totalRuns,
    legalBall,
    wicket: params.draft.wicket,
    dismissalType: params.draft.dismissalType,
    dismissedBatter: params.draft.dismissedBatter,
  });

  if (!check.valid) {
    throw new Error(`Invalid simulated delivery: ${check.errors.join("; ")}`);
  }

  return {
    extras,
    totalRuns,
    legalBall,
  };
}
