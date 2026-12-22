import { describe, expect, it } from "vitest";
import {
  computeExtrasTotal,
  computeNextBallPosition,
  computeRunRate,
  deriveExtrasSummary,
  formatOvers,
  isLegalDelivery,
  isOverComplete,
  summarizeInningsScore,
  validateBallDelivery,
  type BallValidationInput,
  type ScoreableBall,
} from "./cricket.js";

function makeBall(overrides: Partial<BallValidationInput> = {}): BallValidationInput {
  return {
    seq: 1,
    cycle: 1,
    innings: 1,
    over: 0,
    ball: 1,
    runs: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    extras: 0,
    totalRuns: 0,
    legalBall: true,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    ...overrides,
  };
}

describe("cricket delivery validation", () => {
  it("accepts normal fair deliveries", () => {
    expect(validateBallDelivery(makeBall({ runs: 4, totalRuns: 4 }))).toEqual({
      valid: true,
    });
  });

  it("accepts wide deliveries with extra runs", () => {
    const wide = makeBall({
      wideRuns: 2,
      extras: 2,
      totalRuns: 2,
      legalBall: false,
    });
    expect(validateBallDelivery(wide)).toEqual({ valid: true });
    expect(deriveExtrasSummary(wide)).toEqual(["2wd"]);
  });

  it("accepts no-ball + batter runs", () => {
    const nbFour = makeBall({
      runs: 4,
      noBallRuns: 1,
      extras: 1,
      totalRuns: 5,
      legalBall: false,
    });
    expect(validateBallDelivery(nbFour)).toEqual({ valid: true });
    expect(deriveExtrasSummary(nbFour)).toEqual(["nb"]);
  });

  it("accepts no-ball + byes", () => {
    const nbByes = makeBall({
      noBallRuns: 1,
      byeRuns: 4,
      extras: 5,
      totalRuns: 5,
      legalBall: false,
    });
    expect(validateBallDelivery(nbByes)).toEqual({ valid: true });
    expect(deriveExtrasSummary(nbByes)).toEqual(["nb", "4b"]);
  });

  it("accepts no-ball + leg-byes", () => {
    const nbLegByes = makeBall({
      noBallRuns: 1,
      legByeRuns: 2,
      extras: 3,
      totalRuns: 3,
      legalBall: false,
    });
    expect(validateBallDelivery(nbLegByes)).toEqual({ valid: true });
    expect(deriveExtrasSummary(nbLegByes)).toEqual(["nb", "2lb"]);
  });

  it("treats batting-side penaltyRuns as extras without changing legality", () => {
    const fairPenalty = makeBall({
      penaltyRuns: 5,
      extras: 5,
      totalRuns: 5,
      legalBall: true,
    });
    expect(validateBallDelivery(fairPenalty)).toEqual({ valid: true });
    expect(isLegalDelivery(fairPenalty)).toBe(true);
    expect(deriveExtrasSummary(fairPenalty)).toEqual(["5pen"]);

    const nbPenalty = makeBall({
      runs: 1,
      noBallRuns: 1,
      penaltyRuns: 5,
      extras: 6,
      totalRuns: 7,
      legalBall: false,
    });
    expect(validateBallDelivery(nbPenalty)).toEqual({ valid: true });
    expect(isLegalDelivery(nbPenalty)).toBe(false);
    expect(deriveExtrasSummary(nbPenalty)).toEqual(["nb", "5pen"]);
  });

  it("accepts byes and leg-byes as legal deliveries", () => {
    expect(
      validateBallDelivery(
        makeBall({ byeRuns: 2, extras: 2, totalRuns: 2, legalBall: true }),
      ),
    ).toEqual({ valid: true });

    expect(
      validateBallDelivery(
        makeBall({ legByeRuns: 1, extras: 1, totalRuns: 1, legalBall: true }),
      ),
    ).toEqual({ valid: true });
  });

  it("rejects forbidden extra combinations and mismatched totals", () => {
    const wideAndNoBall = validateBallDelivery(
      makeBall({ wideRuns: 1, noBallRuns: 1, extras: 2, totalRuns: 2, legalBall: false }),
    );
    expect(wideAndNoBall.valid).toBe(false);

    const wideAndBat = validateBallDelivery(
      makeBall({ runs: 1, wideRuns: 1, extras: 1, totalRuns: 2, legalBall: false }),
    );
    expect(wideAndBat.valid).toBe(false);

    const byeAndLegBye = validateBallDelivery(
      makeBall({ byeRuns: 1, legByeRuns: 1, extras: 2, totalRuns: 2 }),
    );
    expect(byeAndLegBye.valid).toBe(false);

    const batAndBye = validateBallDelivery(
      makeBall({ runs: 1, byeRuns: 1, extras: 1, totalRuns: 2 }),
    );
    expect(batAndBye.valid).toBe(false);

    const badLegalFlag = validateBallDelivery(
      makeBall({ wideRuns: 1, extras: 1, totalRuns: 1, legalBall: true }),
    );
    expect(badLegalFlag.valid).toBe(false);

    const badExtrasSum = validateBallDelivery(
      makeBall({ byeRuns: 2, extras: 1, totalRuns: 1 }),
    );
    expect(badExtrasSum.valid).toBe(false);

    const badTotal = validateBallDelivery(
      makeBall({ runs: 4, totalRuns: 5 }),
    );
    expect(badTotal.valid).toBe(false);

    const zeroBall = validateBallDelivery(makeBall({ ball: 0 }));
    expect(zeroBall.valid).toBe(false);
  });

  it("validates wicket and dismissal consistency", () => {
    expect(
      validateBallDelivery(
        makeBall({
          wicket: true,
          dismissalType: "BOWLED",
          dismissedBatter: "Virat Kohli",
        }),
      ),
    ).toEqual({ valid: true });

    // Non-striker run-out on a wide is valid
    expect(
      validateBallDelivery(
        makeBall({
          wideRuns: 1,
          extras: 1,
          totalRuns: 1,
          legalBall: false,
          wicket: true,
          dismissalType: "RUN_OUT",
          dismissedBatter: "Non Striker",
        }),
      ),
    ).toEqual({ valid: true });

    // Stumped off a wide is valid, off a no-ball is not
    expect(
      validateBallDelivery(
        makeBall({
          wideRuns: 1,
          extras: 1,
          totalRuns: 1,
          legalBall: false,
          wicket: true,
          dismissalType: "STUMPED",
          dismissedBatter: "Batter A",
        }),
      ),
    ).toEqual({ valid: true });

    expect(
      validateBallDelivery(
        makeBall({
          noBallRuns: 1,
          extras: 1,
          totalRuns: 1,
          legalBall: false,
          wicket: true,
          dismissalType: "STUMPED",
          dismissedBatter: "Batter A",
        }),
      ).valid,
    ).toBe(false);

    // BOWLED on a no-ball is invalid
    expect(
      validateBallDelivery(
        makeBall({
          noBallRuns: 1,
          extras: 1,
          totalRuns: 1,
          legalBall: false,
          wicket: true,
          dismissalType: "BOWLED",
          dismissedBatter: "Batter A",
        }),
      ).valid,
    ).toBe(false);

    // Missing dismissal fields when wicket = true
    expect(validateBallDelivery(makeBall({ wicket: true })).valid).toBe(false);

    // Populated dismissal fields when wicket = false
    expect(
      validateBallDelivery(
        makeBall({
          wicket: false,
          dismissalType: "CAUGHT",
          dismissedBatter: "Batter A",
        }),
      ).valid,
    ).toBe(false);
  });
});

describe("overs, run rate, and multiple illegal deliveries", () => {
  it("computes overs and run rate from legal balls only", () => {
    expect(formatOvers(0)).toBe("0.0");
    expect(formatOvers(5)).toBe("0.5");
    expect(formatOvers(6)).toBe("1.0");
    expect(formatOvers(7)).toBe("1.1");

    expect(computeRunRate(10, 0)).toBe(0);
    expect(computeRunRate(10, 6)).toBe(10);
    expect(computeRunRate(10, 3)).toBe(20);
    expect(computeRunRate(7, 4)).toBe(10.5);

    expect(isOverComplete(5)).toBe(false);
    expect(isOverComplete(6)).toBe(true);
  });

  it("reuses the same 1-based ball position across consecutive illegal deliveries", () => {
    let legalCount = 0;
    const sequence: Array<{ seq: number; ball: number; legal: boolean }> = [];

    // Wide, no-ball+2b, wide before first legal ball -> all ball position 1
    for (let i = 1; i <= 3; i++) {
      sequence.push({
        seq: i,
        ball: computeNextBallPosition(legalCount),
        legal: false,
      });
    }
    // First legal ball -> still ball position 1, now advances legalCount to 1
    sequence.push({
      seq: 4,
      ball: computeNextBallPosition(legalCount),
      legal: true,
    });
    legalCount += 1;
    // Second legal ball -> ball position 2
    sequence.push({
      seq: 5,
      ball: computeNextBallPosition(legalCount),
      legal: true,
    });

    expect(sequence).toEqual([
      { seq: 1, ball: 1, legal: false },
      { seq: 2, ball: 1, legal: false },
      { seq: 3, ball: 1, legal: false },
      { seq: 4, ball: 1, legal: true },
      { seq: 5, ball: 2, legal: true },
    ]);
  });

  it("summarizes innings strictly scoped by cycle and innings, ordered by seq", () => {
    const balls: ScoreableBall[] = [
      // Previous cycle ball must be ignored
      {
        seq: 1,
        cycle: 1,
        innings: 1,
        totalRuns: 6,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        legalBall: true,
      },
      // Cycle 2 balls intentionally out of order
      {
        seq: 5,
        cycle: 2,
        innings: 1,
        totalRuns: 1,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        legalBall: true,
      },
      {
        seq: 2,
        cycle: 2,
        innings: 1,
        totalRuns: 1,
        wideRuns: 1,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true, // Run-out on wide counts as wicket, not legal ball
        legalBall: false,
      },
      {
        seq: 3,
        cycle: 2,
        innings: 1,
        totalRuns: 5,
        wideRuns: 0,
        noBallRuns: 1,
        byeRuns: 4,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        legalBall: false,
      },
      {
        seq: 4,
        cycle: 2,
        innings: 1,
        totalRuns: 5,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 5,
        wicket: false,
        legalBall: true,
      },
      // Second innings ball must be excluded
      {
        seq: 6,
        cycle: 2,
        innings: 2,
        totalRuns: 4,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        legalBall: true,
      },
    ];

    const score = summarizeInningsScore(balls, { cycle: 2, innings: 1 });
    expect(score).toEqual({
      cycle: 2,
      innings: 1,
      runs: 12,
      wickets: 1,
      legalBalls: 2,
      overs: "0.2",
      runRate: 36,
      extras: {
        wideRuns: 1,
        noBallRuns: 1,
        byeRuns: 4,
        legByeRuns: 0,
        penaltyRuns: 5,
        total: 11,
      },
      lastSeq: 5,
      totalDeliveries: 4,
    });

    expect(
      computeExtrasTotal({
        wideRuns: 1,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 5,
      }),
    ).toBe(6);
  });
});
