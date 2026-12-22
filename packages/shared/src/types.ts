export type MatchStatus = "upcoming" | "live" | "completed";

export type Innings = 1 | 2;

export type PredictionBucket = "0-5" | "6-10" | "11+";

export type UserRole = "fan" | "admin";

export interface BallEvent {
  id: string;
  matchId: string;
  seq: number;
  innings: Innings;
  over: number;
  ball: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  bowler: string;
  runs: number;
  extras: number;
  totalRuns: number;
  wicket: boolean;
  legalBall: boolean;
  timestamp: string;
}

export interface MatchSummary {
  id: string;
  name: string;
  status: MatchStatus;
  teamA: string;
  teamB: string;
}
