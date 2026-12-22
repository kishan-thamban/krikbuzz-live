import type {
  DbMatchStatus,
  DbPredictionBucket,
  DbUserRole,
  MatchStatus,
  PredictionBucket,
  UserRole,
} from "./types.js";

export const PREDICTION_BUCKETS: readonly PredictionBucket[] = [
  "0-5",
  "6-10",
  "11+",
] as const;

const BUCKET_TO_DB: Record<PredictionBucket, DbPredictionBucket> = {
  "0-5": "ZERO_TO_FIVE",
  "6-10": "SIX_TO_TEN",
  "11+": "ELEVEN_PLUS",
};

const DB_TO_BUCKET: Record<DbPredictionBucket, PredictionBucket> = {
  ZERO_TO_FIVE: "0-5",
  SIX_TO_TEN: "6-10",
  ELEVEN_PLUS: "11+",
};

const ROLE_TO_DB: Record<UserRole, DbUserRole> = {
  fan: "FAN",
  admin: "ADMIN",
};

const DB_TO_ROLE: Record<DbUserRole, UserRole> = {
  FAN: "fan",
  ADMIN: "admin",
};

const MATCH_STATUS_TO_DB: Record<MatchStatus, DbMatchStatus> = {
  upcoming: "UPCOMING",
  live: "LIVE",
  completed: "COMPLETED",
};

const DB_TO_MATCH_STATUS: Record<DbMatchStatus, MatchStatus> = {
  UPCOMING: "upcoming",
  LIVE: "live",
  COMPLETED: "completed",
};

export function bucketToDb(bucket: PredictionBucket): DbPredictionBucket {
  return BUCKET_TO_DB[bucket];
}

export function dbToBucket(bucket: DbPredictionBucket): PredictionBucket {
  return DB_TO_BUCKET[bucket];
}

export function roleToDb(role: UserRole): DbUserRole {
  return ROLE_TO_DB[role];
}

export function dbToRole(role: DbUserRole): UserRole {
  return DB_TO_ROLE[role];
}

export function matchStatusToDb(status: MatchStatus): DbMatchStatus {
  return MATCH_STATUS_TO_DB[status];
}

export function dbToMatchStatus(status: DbMatchStatus): MatchStatus {
  return DB_TO_MATCH_STATUS[status];
}

export function runsToBucket(runs: number): PredictionBucket {
  if (!Number.isInteger(runs) || runs < 0) {
    throw new RangeError("runs must be a non-negative integer");
  }
  if (runs <= 5) {
    return "0-5";
  }
  if (runs <= 10) {
    return "6-10";
  }
  return "11+";
}

/**
 * Scores a prediction against the actual runs in the over:
 * - 10 points for exact bucket match
 * - 3 points for adjacent bucket match ("0-5" <-> "6-10" or "6-10" <-> "11+")
 * - 0 points otherwise ("0-5" <-> "11+")
 */
export function scorePrediction(
  predicted: PredictionBucket,
  actualRuns: number,
): number {
  const actualBucket = runsToBucket(actualRuns);
  const predictedIdx = PREDICTION_BUCKETS.indexOf(predicted);
  const actualIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  const distance = Math.abs(predictedIdx - actualIdx);

  if (distance === 0) {
    return 10;
  }
  if (distance === 1) {
    return 3;
  }
  return 0;
}
