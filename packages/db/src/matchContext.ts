import {
  computeRunRate,
  dbToMatchStatus,
  deriveMatchState,
  formatOvers,
  type BallEvent,
  type InningsScore,
  type InningsSummaryHighlights,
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

function computeBattingAndBowling(balls: readonly BallEvent[]): {
  battingFigures: BatterFigures[];
  bowlingFigures: BowlerFigures[];
} {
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

  return { battingFigures, bowlingFigures };
}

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

  const { battingFigures, bowlingFigures } = computeBattingAndBowling(balls);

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

export interface InningsPartnership {
  wicketNumber: number;
  runs: number;
  legalBalls: number;
  overs: string;
  battersInvolved: string[];
  broken: boolean;
  dismissedBatter: string | null;
  brokenAtOver: string | null;
  bowler: string | null;
}

export interface InningsPhaseSummary {
  phase: "powerplay" | "middle" | "death";
  overRange: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
}

export interface InningsTurningPoint {
  type: "wicket" | "big_over";
  over: string;
  description: string;
  scoreAfter: string;
}

export interface InningsSummaryFacts {
  matchId: string;
  matchName: string;
  oversLimit: number;
  cycle: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  completed: boolean;
  deliveriesCount: number;
  target: number | null;
  chaseOutcome: string | null;
  score: InningsScore;
  dotBalls: number;
  fours: number;
  sixes: number;
  battingFigures: BatterFigures[];
  bowlingFigures: BowlerFigures[];
  topPartnerships: InningsPartnership[];
  phases: InningsPhaseSummary[];
  turningPoints: InningsTurningPoint[];
  highlights: InningsSummaryHighlights;
}

export interface BuildInningsSummaryContextOptions {
  innings: 1 | 2;
  cycle?: number;
}

/**
 * Builds authoritative, strictly derived single-innings summary facts from
 * PostgreSQL ball history without inventing partnerships, stats, or events.
 */
export async function buildInningsSummaryContext(
  prisma: PrismaClient,
  matchId: string,
  options: BuildInningsSummaryContextOptions,
): Promise<InningsSummaryFacts | null> {
  const match = await prisma.match.findUnique({ where: { id: matchId } });
  if (!match) return null;

  const targetCycle = options.cycle ?? match.cycle;
  const ballRows = await prisma.ball.findMany({
    where: { matchId: match.id, cycle: targetCycle },
    orderBy: { seq: "asc" },
  });
  const cycleBalls = ballRows.map(toBallEvent);
  const inningsBalls = cycleBalls.filter((b) => b.innings === options.innings);

  const state = deriveMatchState({
    cycle: targetCycle,
    oversLimit: match.oversLimit,
    teamA: match.teamA,
    teamB: match.teamB,
    status:
      targetCycle < match.cycle
        ? "completed"
        : dbToMatchStatus(match.status),
    ballsInCycle: cycleBalls,
    autoLoop: false,
  });

  const score = options.innings === 1 ? state.innings1 : state.innings2;
  const battingTeam = inningsBalls[0]?.battingTeam ?? (options.innings === 1 ? match.teamA : match.teamB);
  const bowlingTeam = inningsBalls[0]?.bowlingTeam ?? (options.innings === 1 ? match.teamB : match.teamA);

  const maxLegalBalls = match.oversLimit * 6;
  const inningsExhausted =
    score.wickets >= 10 ||
    score.legalBalls >= maxLegalBalls ||
    (options.innings === 2 && state.target !== null && score.runs >= state.target);

  const completed =
    inningsBalls.length > 0 &&
    (targetCycle < match.cycle ||
      (options.innings === 1
        ? state.innings === 2 || state.isCycleComplete || inningsExhausted
        : state.isCycleComplete || inningsExhausted));

  const { battingFigures, bowlingFigures } = computeBattingAndBowling(inningsBalls);
  const dotBalls = inningsBalls.filter((b) => b.legalBall && b.totalRuns === 0 && !b.wicket).length;
  const fours = inningsBalls.filter((b) => b.runs === 4).length;
  const sixes = inningsBalls.filter((b) => b.runs === 6).length;

  const topBat = battingFigures[0] ?? null;
  const bestBowl =
    bowlingFigures.length > 0 &&
    (bowlingFigures[0]!.wickets > 0 || bowlingFigures[0]!.legalBalls > 0)
      ? bowlingFigures[0]!
      : null;

  const highlights: InningsSummaryHighlights = {
    topScorer: topBat
      ? { batter: topBat.batter, runs: topBat.runs, balls: topBat.ballsFaced }
      : null,
    bestBowler: bestBowl
      ? {
          bowler: bestBowl.bowler,
          wickets: bestBowl.wickets,
          runs: bestBowl.runsConceded,
          overs: bestBowl.overs,
        }
      : null,
    totalBoundaries: fours + sixes,
    totalFours: fours,
    totalSixes: sixes,
  };

  // Compute exact consecutive wicket-interval partnerships strictly from ball order.
  const partnerships: InningsPartnership[] = [];
  let pRuns = 0;
  let pLegal = 0;
  let pWicket = 1;
  let pBatters = new Set<string>();
  let runningRuns = 0;
  let runningWickets = 0;
  const wicketPoints: InningsTurningPoint[] = [];
  const overTotals = new Map<number, { runs: number; wickets: number; endScore: string }>();
  const phaseBuckets = {
    powerplay: { overRange: "1-6", runs: 0, wickets: 0, legalBalls: 0 },
    middle: { overRange: "7-15", runs: 0, wickets: 0, legalBalls: 0 },
    death: { overRange: "16-20", runs: 0, wickets: 0, legalBalls: 0 },
  };

  for (const b of inningsBalls) {
    runningRuns += b.totalRuns;
    pRuns += b.totalRuns;
    pBatters.add(b.batter);
    if (b.legalBall) pLegal += 1;

    const phaseKey: keyof typeof phaseBuckets =
      b.over < 6 ? "powerplay" : b.over < 15 ? "middle" : "death";
    phaseBuckets[phaseKey].runs += b.totalRuns;
    if (b.legalBall) phaseBuckets[phaseKey].legalBalls += 1;

    const ov = overTotals.get(b.over) ?? { runs: 0, wickets: 0, endScore: "" };
    ov.runs += b.totalRuns;

    if (b.wicket) {
      runningWickets += 1;
      phaseBuckets[phaseKey].wickets += 1;
      ov.wickets += 1;
      const dismissedName = b.dismissedBatter ?? b.batter;
      pBatters.add(dismissedName);
      const scoreAfter = `${runningRuns}/${runningWickets}`;
      const overLabel = `${b.over}.${b.ball}`;
      partnerships.push({
        wicketNumber: pWicket,
        runs: pRuns,
        legalBalls: pLegal,
        overs: formatOvers(pLegal),
        battersInvolved: Array.from(pBatters),
        broken: true,
        dismissedBatter: dismissedName,
        brokenAtOver: overLabel,
        bowler: b.bowler,
      });
      wicketPoints.push({
        type: "wicket",
        over: overLabel,
        description: `${dismissedName} dismissed${b.dismissalType ? ` (${b.dismissalType.replace(/_/g, " ").toLowerCase()})` : ""} by ${b.bowler}`,
        scoreAfter,
      });
      pWicket += 1;
      pRuns = 0;
      pLegal = 0;
      pBatters = new Set<string>();
    }

    ov.endScore = `${runningRuns}/${runningWickets}`;
    overTotals.set(b.over, ov);
  }

  if (pRuns > 0 || pLegal > 0 || pBatters.size > 0) {
    partnerships.push({
      wicketNumber: pWicket,
      runs: pRuns,
      legalBalls: pLegal,
      overs: formatOvers(pLegal),
      battersInvolved: Array.from(pBatters),
      broken: false,
      dismissedBatter: null,
      brokenAtOver: null,
      bowler: null,
    });
  }

  const topPartnerships = [...partnerships]
    .filter((p) => p.runs >= 10 || p.legalBalls >= 6)
    .sort((a, b) => b.runs - a.runs || a.wicketNumber - b.wicketNumber)
    .slice(0, 3);

  const phases: InningsPhaseSummary[] = (["powerplay", "middle", "death"] as const)
    .filter((key) => phaseBuckets[key].legalBalls > 0 || phaseBuckets[key].runs > 0)
    .map((key) => ({
      phase: key,
      overRange: phaseBuckets[key].overRange,
      runs: phaseBuckets[key].runs,
      wickets: phaseBuckets[key].wickets,
      legalBalls: phaseBuckets[key].legalBalls,
      overs: formatOvers(phaseBuckets[key].legalBalls),
      runRate: computeRunRate(phaseBuckets[key].runs, phaseBuckets[key].legalBalls),
    }));

  const bigOvers: InningsTurningPoint[] = Array.from(overTotals.entries())
    .filter(([, stats]) => stats.runs >= 12)
    .sort((a, b) => b[1].runs - a[1].runs || a[0] - b[0])
    .slice(0, 2)
    .map(([overIdx, stats]) => ({
      type: "big_over",
      over: `Over ${overIdx + 1}`,
      description: `${stats.runs} runs conceded${stats.wickets > 0 ? ` (${stats.wickets} wkt)` : ""}`,
      scoreAfter: stats.endScore,
    }));

  const turningPoints = [...bigOvers, ...wicketPoints.slice(0, 4)];

  const target = options.innings === 2 ? state.target : null;
  let chaseOutcome: string | null = null;
  if (completed && options.innings === 2 && target !== null) {
    if (score.runs >= target) {
      const wicketsLeft = Math.max(0, 10 - score.wickets);
      chaseOutcome = `${battingTeam} chased down ${target} with ${wicketsLeft} wicket${wicketsLeft === 1 ? "" : "s"} remaining.`;
    } else {
      const margin = target - 1 - score.runs;
      chaseOutcome =
        margin === 0
          ? "Scores finished level (tie)."
          : `${bowlingTeam} defended ${target - 1} to win by ${margin} run${margin === 1 ? "" : "s"}.`;
    }
  }

  return {
    matchId: match.id,
    matchName: match.name,
    oversLimit: match.oversLimit,
    cycle: targetCycle,
    innings: options.innings,
    battingTeam,
    bowlingTeam,
    completed,
    deliveriesCount: inningsBalls.length,
    target,
    chaseOutcome,
    score,
    dotBalls,
    fours,
    sixes,
    battingFigures: battingFigures.slice(0, 6),
    bowlingFigures: bowlingFigures.slice(0, 5),
    topPartnerships,
    phases,
    turningPoints,
    highlights,
  };
}
