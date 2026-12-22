export type MatchStatus = "upcoming" | "live" | "completed";
export type DbMatchStatus = "UPCOMING" | "LIVE" | "COMPLETED";

export type Innings = 1 | 2;

export type PredictionBucket = "0-5" | "6-10" | "11+";
export type DbPredictionBucket = "ZERO_TO_FIVE" | "SIX_TO_TEN" | "ELEVEN_PLUS";

export type UserRole = "fan" | "admin";
export type DbUserRole = "FAN" | "ADMIN";

export type ModerationStatus = "APPROVED" | "BLOCKED";

export type DismissalType =
  | "BOWLED"
  | "CAUGHT"
  | "LBW"
  | "RUN_OUT"
  | "STUMPED"
  | "HIT_WICKET"
  | "OBSTRUCTING_THE_FIELD"
  | "HIT_BALL_TWICE"
  | "RETIRED_OUT";

export type OutboxStatus = "PENDING" | "PROCESSING" | "PUBLISHED" | "FAILED";

export interface BallExtras {
  wideRuns: number;
  noBallRuns: number;
  byeRuns: number;
  legByeRuns: number;
  /**
   * Penalty runs credited ONLY to the batting team in the current delivery's innings.
   * Does not represent fielding-side penalties awarded to the opposing team.
   */
  penaltyRuns: number;
}

export interface BallEvent extends BallExtras {
  id: string;
  matchId: string;
  /** Unique, globally increasing delivery sequence per match (>= 1). */
  seq: number;
  /** Simulator loop cycle (>= 1). Non-demo matches remain on cycle 1. */
  cycle: number;
  innings: Innings;
  /** Zero-based over index (0..oversLimit - 1). */
  over: number;
  /**
   * 1-based legal-ball position within the over (>= 1).
   * NOT a unique delivery identifier: consecutive illegal deliveries reuse the same ball number.
   */
  ball: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  bowler: string;
  /** Batter runs scored off the bat. */
  runs: number;
  /** Sum of wideRuns + noBallRuns + byeRuns + legByeRuns + penaltyRuns. */
  extras: number;
  /** Total runs added to the batting innings: runs + extras. */
  totalRuns: number;
  wicket: boolean;
  dismissalType?: DismissalType | null;
  dismissedBatter?: string | null;
  /** Strictly (wideRuns === 0 && noBallRuns === 0). */
  legalBall: boolean;
  commentary?: string | null;
  commentaryAt?: string | null;
  timestamp: string;
}

export interface MatchSummary {
  id: string;
  name: string;
  status: MatchStatus;
  teamA: string;
  teamB: string;
  oversLimit: number;
  cycle: number;
  nextSeq: number;
}

export interface InningsScore {
  cycle: number;
  innings: Innings;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: BallExtras & { total: number };
  lastSeq: number;
  totalDeliveries: number;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: string;
}

export interface AuthResponse {
  token: string;
  user: AuthUser;
}

export type WsServerEvent =
  | ({ type: "ball" } & BallEvent)
  | { type: "commentary"; matchId: string; seq: number; commentary: string; commentaryAt: string }
  | {
      type: "chat";
      id: string;
      matchId: string;
      userId: string;
      userName: string;
      text: string;
      createdAt: string;
    }
  | { type: "leaderboard"; matchId: string; cycle?: number }
  | { type: "error"; code: string; message: string };
