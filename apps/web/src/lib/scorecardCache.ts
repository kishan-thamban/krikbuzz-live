import type { BallEvent } from "@krikbuzz/shared";
import type { MatchScoreboardView } from "./api.ts";

export const SCORECARD_CACHE_PREFIX = "krikbuzz:scorecard:v1:";
const MAX_CACHED_BALLS = 120;

export interface CachedScorecardSnapshot {
  match: MatchScoreboardView;
  balls: BallEvent[];
  savedAt: string;
}

function getKey(matchId: string): string {
  return `${SCORECARD_CACHE_PREFIX}${matchId}`;
}

export function saveScorecardSnapshot(
  matchId: string,
  match: MatchScoreboardView,
  balls: readonly BallEvent[],
): void {
  if (typeof window === "undefined") return;
  try {
    const snapshot: CachedScorecardSnapshot = {
      match,
      balls: balls.slice(-MAX_CACHED_BALLS),
      savedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(getKey(matchId), JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or private-mode errors gracefully.
  }
}

export function loadScorecardSnapshot(
  matchId: string,
): CachedScorecardSnapshot | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(getKey(matchId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedScorecardSnapshot> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.match ||
      typeof parsed.match.id !== "string" ||
      parsed.match.id !== matchId ||
      !Array.isArray(parsed.balls) ||
      typeof parsed.savedAt !== "string" ||
      Number.isNaN(Date.parse(parsed.savedAt))
    ) {
      window.localStorage.removeItem(getKey(matchId));
      return null;
    }
    return {
      match: parsed.match as MatchScoreboardView,
      balls: parsed.balls as BallEvent[],
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}
