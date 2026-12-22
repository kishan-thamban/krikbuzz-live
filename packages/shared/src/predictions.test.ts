import { describe, expect, it } from "vitest";
import {
  bucketToDb,
  dbToBucket,
  dbToMatchStatus,
  dbToRole,
  matchStatusToDb,
  roleToDb,
  runsToBucket,
  scorePrediction,
} from "./predictions.js";

describe("prediction bucket helpers and scoring matrix", () => {
  it("maps boundary run totals to exact buckets", () => {
    expect(runsToBucket(0)).toBe("0-5");
    expect(runsToBucket(5)).toBe("0-5");
    expect(runsToBucket(6)).toBe("6-10");
    expect(runsToBucket(10)).toBe("6-10");
    expect(runsToBucket(11)).toBe("11+");
    expect(runsToBucket(36)).toBe("11+");
    expect(() => runsToBucket(-1)).toThrow(RangeError);
    expect(() => runsToBucket(2.5)).toThrow(RangeError);
  });

  it("scores the full 3x3 bucket matrix correctly", () => {
    // Actual in 0-5
    expect(scorePrediction("0-5", 3)).toBe(10);
    expect(scorePrediction("6-10", 3)).toBe(3);
    expect(scorePrediction("11+", 3)).toBe(0);

    // Actual in 6-10
    expect(scorePrediction("0-5", 8)).toBe(3);
    expect(scorePrediction("6-10", 8)).toBe(10);
    expect(scorePrediction("11+", 8)).toBe(3);

    // Actual in 11+
    expect(scorePrediction("0-5", 15)).toBe(0);
    expect(scorePrediction("6-10", 15)).toBe(3);
    expect(scorePrediction("11+", 15)).toBe(10);
  });

  it("round-trips DB enum mappings cleanly", () => {
    expect(dbToBucket(bucketToDb("0-5"))).toBe("0-5");
    expect(dbToBucket(bucketToDb("6-10"))).toBe("6-10");
    expect(dbToBucket(bucketToDb("11+"))).toBe("11+");

    expect(dbToRole(roleToDb("fan"))).toBe("fan");
    expect(dbToRole(roleToDb("admin"))).toBe("admin");

    expect(dbToMatchStatus(matchStatusToDb("upcoming"))).toBe("upcoming");
    expect(dbToMatchStatus(matchStatusToDb("live"))).toBe("live");
    expect(dbToMatchStatus(matchStatusToDb("completed"))).toBe("completed");
  });
});
