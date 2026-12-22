import type {
  BallEvent,
  BallExtras,
  DismissalType,
  Innings,
  InningsScore,
} from "./types.js";

export const DISMISSAL_TYPES: readonly DismissalType[] = [
  "BOWLED",
  "CAUGHT",
  "LBW",
  "RUN_OUT",
  "STUMPED",
  "HIT_WICKET",
  "OBSTRUCTING_THE_FIELD",
  "HIT_BALL_TWICE",
  "RETIRED_OUT",
] as const;

export const LEGAL_ONLY_DISMISSALS = new Set<DismissalType>([
  "BOWLED",
  "CAUGHT",
  "LBW",
  "HIT_WICKET",
]);

export interface BallValidationInput extends BallExtras {
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  ball: number;
  runs: number;
  extras: number;
  totalRuns: number;
  legalBall: boolean;
  wicket: boolean;
  dismissalType?: DismissalType | null;
  dismissedBatter?: string | null;
}

export type ValidationResult =
  | { valid: true }
  | { valid: false; errors: string[] };

/**
 * Sum of all batting-innings extra categories.
 * Note: penaltyRuns represents ONLY batting-side penalty runs credited to the
 * current delivery's innings. Fielding-side penalties, retired hurt, timed-out,
 * concussion replacements, Super Overs, and DLS are outside this model.
 */
export function computeExtrasTotal(extras: BallExtras): number {
  return (
    extras.wideRuns +
    extras.noBallRuns +
    extras.byeRuns +
    extras.legByeRuns +
    extras.penaltyRuns
  );
}

/**
 * A delivery is legal strictly when neither wideRuns nor noBallRuns is > 0.
 * Byes, leg-byes, and batting-side penaltyRuns do not make a fair delivery illegal.
 */
export function isLegalDelivery(
  extras: Pick<BallExtras, "wideRuns" | "noBallRuns">,
): boolean {
  return extras.wideRuns === 0 && extras.noBallRuns === 0;
}

function isNonNegativeInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Validates all delivery, numbering, extras, legality, and wicket invariants
 * matching the PostgreSQL CHECK constraints plus dismissal-vs-extra cricket rules.
 */
export function validateBallDelivery(input: BallValidationInput): ValidationResult {
  const errors: string[] = [];

  if (!Number.isInteger(input.seq) || input.seq < 1) {
    errors.push("seq must be an integer >= 1");
  }
  if (!Number.isInteger(input.cycle) || input.cycle < 1) {
    errors.push("cycle must be an integer >= 1");
  }
  if (input.innings !== 1 && input.innings !== 2) {
    errors.push("innings must be 1 or 2");
  }
  if (!Number.isInteger(input.over) || input.over < 0) {
    errors.push("over must be an integer >= 0");
  }
  if (!Number.isInteger(input.ball) || input.ball < 1) {
    errors.push("ball must be an integer >= 1");
  }

  const runFields: Array<[string, number]> = [
    ["runs", input.runs],
    ["wideRuns", input.wideRuns],
    ["noBallRuns", input.noBallRuns],
    ["byeRuns", input.byeRuns],
    ["legByeRuns", input.legByeRuns],
    ["penaltyRuns", input.penaltyRuns],
    ["extras", input.extras],
    ["totalRuns", input.totalRuns],
  ];

  for (const [name, value] of runFields) {
    if (!isNonNegativeInt(value)) {
      errors.push(`${name} must be a non-negative integer`);
    }
  }

  const expectedExtras = computeExtrasTotal(input);
  if (input.extras !== expectedExtras) {
    errors.push(`extras (${input.extras}) must equal sum of extra categories (${expectedExtras})`);
  }

  const expectedTotal = input.runs + input.extras;
  if (input.totalRuns !== expectedTotal) {
    errors.push(`totalRuns (${input.totalRuns}) must equal runs + extras (${expectedTotal})`);
  }

  if (input.wideRuns > 0 && input.noBallRuns > 0) {
    errors.push("wideRuns and noBallRuns cannot both be > 0 on the same delivery");
  }

  if (
    input.wideRuns > 0 &&
    (input.runs > 0 || input.byeRuns > 0 || input.legByeRuns > 0)
  ) {
    errors.push("wideRuns cannot be combined with batter runs, byeRuns, or legByeRuns");
  }

  if (input.byeRuns > 0 && input.legByeRuns > 0) {
    errors.push("byeRuns and legByeRuns cannot both be > 0 on the same delivery");
  }

  if (input.runs > 0 && (input.byeRuns > 0 || input.legByeRuns > 0)) {
    errors.push("batter runs cannot be combined with byeRuns or legByeRuns");
  }

  const expectedLegal = isLegalDelivery(input);
  if (input.legalBall !== expectedLegal) {
    errors.push(`legalBall (${input.legalBall}) must equal ${expectedLegal} based on wideRuns/noBallRuns`);
  }

  if (!input.wicket) {
    if (
      (input.dismissalType !== null && input.dismissalType !== undefined) ||
      (input.dismissedBatter !== null && input.dismissedBatter !== undefined)
    ) {
      errors.push("dismissalType and dismissedBatter must be null when wicket is false");
    }
  } else {
    if (input.dismissalType === null || input.dismissalType === undefined) {
      errors.push("dismissalType is required when wicket is true");
    } else if (!DISMISSAL_TYPES.includes(input.dismissalType)) {
      errors.push(`Unsupported dismissalType: ${String(input.dismissalType)}`);
    }

    if (
      typeof input.dismissedBatter !== "string" ||
      input.dismissedBatter.trim().length === 0
    ) {
      errors.push("dismissedBatter must be a non-empty string when wicket is true");
    }

    if (input.dismissalType !== null && input.dismissalType !== undefined) {
      if (LEGAL_ONLY_DISMISSALS.has(input.dismissalType) && !input.legalBall) {
        errors.push(`${input.dismissalType} is only valid on a legal delivery`);
      }
      if (input.dismissalType === "STUMPED" && input.noBallRuns > 0) {
        errors.push("STUMPED is not valid on a no-ball");
      }
    }
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

/**
 * Formats compact cricket extras tags for UI/commentary display (e.g., ["nb", "4b"]).
 */
export function deriveExtrasSummary(extras: BallExtras): string[] {
  const tags: string[] = [];
  if (extras.wideRuns > 0) {
    tags.push(extras.wideRuns === 1 ? "wd" : `${extras.wideRuns}wd`);
  }
  if (extras.noBallRuns > 0) {
    tags.push(extras.noBallRuns === 1 ? "nb" : `${extras.noBallRuns}nb`);
  }
  if (extras.byeRuns > 0) {
    tags.push(`${extras.byeRuns}b`);
  }
  if (extras.legByeRuns > 0) {
    tags.push(`${extras.legByeRuns}lb`);
  }
  if (extras.penaltyRuns > 0) {
    tags.push(`${extras.penaltyRuns}pen`);
  }
  return tags;
}

/**
 * Formats completed overs and legal balls in standard cricket notation (e.g., 5 -> "0.5", 6 -> "1.0").
 */
export function formatOvers(legalBalls: number): string {
  if (!Number.isInteger(legalBalls) || legalBalls < 0) {
    throw new RangeError("legalBalls must be a non-negative integer");
  }
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInOver = legalBalls % 6;
  return `${completedOvers}.${ballsInOver}`;
}

/**
 * Run rate per 6-ball over rounded to 2 decimal places; 0 when no legal balls bowled.
 */
export function computeRunRate(totalRuns: number, legalBalls: number): number {
  if (!Number.isInteger(legalBalls) || legalBalls < 0) {
    throw new RangeError("legalBalls must be a non-negative integer");
  }
  if (legalBalls === 0) {
    return 0;
  }
  return Math.round((totalRuns / (legalBalls / 6)) * 100) / 100;
}

export function isOverComplete(legalBallsInOver: number): boolean {
  return legalBallsInOver >= 6;
}

/**
 * Returns the 1-based legal-ball position for the next delivery in an over.
 * Illegal deliveries reuse this same ball number without advancing legalBallsInOver.
 */
export function computeNextBallPosition(legalBallsInOverBefore: number): number {
  if (!Number.isInteger(legalBallsInOverBefore) || legalBallsInOverBefore < 0) {
    throw new RangeError("legalBallsInOverBefore must be a non-negative integer");
  }
  return legalBallsInOverBefore + 1;
}

export type ScoreableBall = Pick<
  BallEvent,
  | "seq"
  | "cycle"
  | "innings"
  | "totalRuns"
  | "wideRuns"
  | "noBallRuns"
  | "byeRuns"
  | "legByeRuns"
  | "penaltyRuns"
  | "wicket"
  | "legalBall"
>;

/**
 * Reduces stored deliveries for a single (cycle, innings) into scoreboard totals.
 * Deliveries are always ordered by `seq` ascending.
 * Wickets are counted exclusively from `wicket === true` dismissal events.
 */
export function summarizeInningsScore(
  balls: readonly ScoreableBall[],
  scope: { cycle: number; innings: Innings },
): InningsScore {
  const ordered = balls
    .filter((b) => b.cycle === scope.cycle && b.innings === scope.innings)
    .slice()
    .sort((a, b) => a.seq - b.seq);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let wideRuns = 0;
  let noBallRuns = 0;
  let byeRuns = 0;
  let legByeRuns = 0;
  let penaltyRuns = 0;
  let lastSeq = 0;

  for (const ball of ordered) {
    runs += ball.totalRuns;
    if (ball.wicket) {
      wickets += 1;
    }
    if (ball.legalBall) {
      legalBalls += 1;
    }
    wideRuns += ball.wideRuns;
    noBallRuns += ball.noBallRuns;
    byeRuns += ball.byeRuns;
    legByeRuns += ball.legByeRuns;
    penaltyRuns += ball.penaltyRuns;
    lastSeq = ball.seq;
  }

  const totalExtras = wideRuns + noBallRuns + byeRuns + legByeRuns + penaltyRuns;

  return {
    cycle: scope.cycle,
    innings: scope.innings,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: computeRunRate(runs, legalBalls),
    extras: {
      wideRuns,
      noBallRuns,
      byeRuns,
      legByeRuns,
      penaltyRuns,
      total: totalExtras,
    },
    lastSeq,
    totalDeliveries: ordered.length,
  };
}
