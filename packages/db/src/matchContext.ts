import {
  computeRunRate,
  dbToMatchStatus,
  deriveMatchState,
  formatOvers,
  type InningsScore,
} from "@krikbuzz/shared";
import type { PrismaClient } from "./generated/prisma/client.js";
import { toBallEvent } from "./balls.js";

const NON_BOWLER_DISMISSALS = new Set([
  "RUN_OUT",
  "RETIRED_OUT",
  "OBSTRUCTING_THE_FIELD",
]);

export interface BatterFigures {
  batter: string;
  team: string;
  innings: 1 | 2;
  runs: number;
  ballsFaced: number;
  fours: number;
  sixes: number;
  dismissed: boolean;
  dismissalType: string | null;
}

export interface BowlerFigures {
  bowler: string;
  team: string;
  innings: 1 | 2;
  overs: string;
  legalBalls: number;
  runsConceded: number;
  wickets: number;
  wides: number;
  noBalls: number;
  economy: number;
}

export interface RecentDeliverySummary {
  seq: number;
  innings: 1 | 2;
  over: number;
  ball: number;
  batter: string;
  bowler: string;
  runs: number;
  extras: number;
  totalRuns: number;
  legalBall: boolean;
  wicket: boolean;
  dismissalType: string | null;
  dismissedBatter: string | null;
  commentary: string | null;
}

export interface AskMatchContext {
  match: {
    id: string;
    name: string;
    teamA: string;
    teamB: string;
    status: string;
    oversLimit: number;
    cycle: number;
    currentInnings: 1 | 2;
    target: number | null;
    requiredRuns: number | null;
    legalBallsRemaining: number | null;
    totalDeliveriesInCycle: number;
  };
  innings1: InningsScore;
  innings2: InningsScore;
  topScorer: { batter: string; team: string; runs: number; ballsFaced: number } | null;
  highestWicketTaker: { bowler: string; team: string; wickets: number; overs: string } | null;
  battingFigures: BatterFigures[];
  bowlingFigures: BowlerFigures[];
  recentDeliveries: RecentDeliverySummary[];
  unavailableData: readonly string[];
}

const UNAVAILABLE_DATA = [
  "venue and pitch conditions",
  "weather forecast",
  "toss result",
  "player career or historical statistics",
  "head-to-head team history",
  "bowling speeds or ball-tracking/DRS data",
  "injuries, umpires, or commentary outside stored deliveries",
  "future outcomes or win probability",
] as const;

/**
 * Builds a compact, authoritative, pre-calculated match context straight from
 * PostgreSQL for Ask the Match. The LLM receives ONLY calculated facts and
 * at most the last 10 deliveries — never the full ball history unnecessarily.
 */
export async function buildAskMatchContext(
  prisma: PrismaClient,
  matchId: string,
): Promise<AskMatchContext | null> {
  const match = await prisma.match.findUnique({ where: { id: matchId } });
  if (!match) return null;

  const ballRows = await prisma.ball.findMany({
    where: { matchId: match.id, cycle: match.cycle },
    orderBy: { seq: "asc" },
  });
  const balls = ballRows.map(toBallEvent);

  const state = deriveMatchState({
    cycle: match.cycle,
    oversLimit: match.oversLimit,
    teamA: match.teamA,
    teamB: match.teamB,
    status: dbToMatchStatus(match.status),
    ballsInCycle: balls,
    autoLoop: false,
  });

  const battingMap = new Map<string, BatterFigures>();
  const bowlingMap = new Map<string, BowlerFigures>();

  for (const b of balls) {
    const batKey = `${b.innings}:${b.battingTeam}:${b.batter}`;
    let bat = battingMap.get(batKey);
    if (!bat) {
      bat = {
        batter: b.batter,
        team: b.battingTeam,
        innings: b.innings,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      };
      battingMap.set(batKey, bat);
    }
    bat.runs += b.runs;
    // Wides do not count as balls faced by the batter; no-balls & fair balls do.
    if (b.wideRuns === 0) {
      bat.ballsFaced += 1;
    }
    if (b.runs === 4) bat.fours += 1;
    if (b.runs === 6) bat.sixes += 1;

    if (b.wicket && b.dismissedBatter) {
      const dismissedKey = `${b.innings}:${b.battingTeam}:${b.dismissedBatter}`;
      let dismissed = battingMap.get(dismissedKey);
      if (!dismissed) {
        dismissed = {
          batter: b.dismissedBatter,
          team: b.battingTeam,
          innings: b.innings,
          runs: 0,
          ballsFaced: 0,
          fours: 0,
          sixes: 0,
          dismissed: false,
          dismissalType: null,
        };
        battingMap.set(dismissedKey, dismissed);
      }
      dismissed.dismissed = true;
      dismissed.dismissalType = b.dismissalType ?? null;
    }

    const bowlKey = `${b.innings}:${b.bowlingTeam}:${b.bowler}`;
    let bowl = bowlingMap.get(bowlKey);
    if (!bowl) {
      bowl = {
        bowler: b.bowler,
        team: b.bowlingTeam,
        innings: b.innings,
        overs: "0.0",
        legalBalls: 0,
        runsConceded: 0,
        wickets: 0,
        wides: 0,
        noBalls: 0,
        economy: 0,
      };
      bowlingMap.set(bowlKey, bowl);
    }
    if (b.legalBall) {
      bowl.legalBalls += 1;
    }
    // Byes, leg-byes, and penalty runs are not charged against the bowler.
    bowl.runsConceded += b.runs + b.wideRuns + b.noBallRuns;
    if (b.wideRuns > 0) bowl.wides += 1;
    if (b.noBallRuns > 0) bowl.noBalls += 1;
    if (b.wicket && (!b.dismissalType || !NON_BOWLER_DISMISSALS.has(b.dismissalType))) {
      bowl.wickets += 1;
    }
  }

  const battingFigures = Array.from(battingMap.values()).sort((a, b) => {
    if (b.runs !== a.runs) return b.runs - a.runs;
    if (a.ballsFaced !== b.ballsFaced) return a.ballsFaced - b.ballsFaced;
    return a.batter.localeCompare(b.batter);
  });

  const bowlingFigures = Array.from(bowlingMap.values())
    .map((bowl) => ({
      ...bowl,
      overs: formatOvers(bowl.legalBalls),
      economy: computeRunRate(bowl.runsConceded, bowl.legalBalls),
    }))
    .sort((a, b) => {
      if (b.wickets !== a.wickets) return b.wickets - a.wickets;
      if (a.runsConceded !== b.runsConceded) return a.runsConceded - b.runsConceded;
      return a.bowler.localeCompare(b.bowler);
    });

  const topBat = battingFigures[0] ?? null;
  const topBowl =
    bowlingFigures.length > 0 && bowlingFigures[0]!.wickets > 0
      ? bowlingFigures[0]!
      : null;

  const requiredRuns =
    state.target !== null && !state.isCycleComplete
      ? Math.max(0, state.target - state.innings2.runs)
      : null;
  const legalBallsRemaining =
    state.target !== null && !state.isCycleComplete
      ? Math.max(0, match.oversLimit * 6 - state.innings2.legalBalls)
      : null;

  // Cap recent deliveries to last 10 balls (never send entire ball history).
  const recentDeliveries: RecentDeliverySummary[] = balls.slice(-10).map((b) => ({
    seq: b.seq,
    innings: b.innings,
    over: b.over,
    ball: b.ball,
    batter: b.batter,
    bowler: b.bowler,
    runs: b.runs,
    extras: b.extras,
    totalRuns: b.totalRuns,
    legalBall: b.legalBall,
    wicket: b.wicket,
    dismissalType: b.dismissalType ?? null,
    dismissedBatter: b.dismissedBatter ?? null,
    commentary: b.commentary ?? null,
  }));

  return {
    match: {
      id: match.id,
      name: match.name,
      teamA: match.teamA,
      teamB: match.teamB,
      status: dbToMatchStatus(match.status),
      oversLimit: match.oversLimit,
      cycle: match.cycle,
      currentInnings: state.innings,
      target: state.target,
      requiredRuns,
      legalBallsRemaining,
      totalDeliveriesInCycle: balls.length,
    },
    innings1: state.innings1,
    innings2: state.innings2,
    topScorer: topBat
      ? {
          batter: topBat.batter,
          team: topBat.team,
          runs: topBat.runs,
          ballsFaced: topBat.ballsFaced,
        }
      : null,
    highestWicketTaker: topBowl
      ? {
          bowler: topBowl.bowler,
          team: topBowl.team,
          wickets: topBowl.wickets,
          overs: topBowl.overs,
        }
      : null,
    battingFigures,
    bowlingFigures,
    recentDeliveries,
    unavailableData: UNAVAILABLE_DATA,
  };
}
