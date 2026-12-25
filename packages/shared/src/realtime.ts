export const OUTBOX_EVENT_TYPES = {
  BALL_COMMITTED: "BALL_COMMITTED",
  COMMENTARY_UPDATED: "COMMENTARY_UPDATED",
  CHAT_APPROVED: "CHAT_APPROVED",
  PREDICTIONS_SETTLED: "PREDICTIONS_SETTLED",
  WICKET_PUSH: "WICKET_PUSH",
} as const;

export type OutboxEventType =
  (typeof OUTBOX_EVENT_TYPES)[keyof typeof OUTBOX_EVENT_TYPES];

/**
 * Canonical Redis pub/sub channel consumed by Phase 3 WebSocket hubs.
 */
export function getMatchEventsChannel(matchId: string): string {
  return `match:${matchId}:events`;
}

export const MATCH_EVENTS_PATTERN = "match:*:events";

/**
 * Stable deduplication identity for ball events across outbox retries and
 * duplicate Redis pub/sub publications.
 */
export function getBallEventKey(matchId: string, seq: number): string {
  return `ball:${matchId}:${seq}`;
}

export function getChatEventKey(messageId: string): string {
  return `chat:${messageId}`;
}

export function getLeaderboardEventKey(
  matchId: string,
  cycle: number,
  innings: number,
  over: number,
): string {
  return `leaderboard:${matchId}:${cycle}:${innings}:${over}`;
}

export function getCommentaryEventKey(matchId: string, seq: number): string {
  return `commentary:${matchId}:${seq}`;
}

export function getWicketPushEventKey(matchId: string, seq: number): string {
  return `wicket-push:${matchId}:${seq}`;
}
