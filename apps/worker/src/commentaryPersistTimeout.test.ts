import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BallEvent } from "@krikbuzz/shared";

const saveBallCommentariesMock = vi.fn();
const listBallsNeedingCommentaryMock = vi.fn();
const buildCommentaryMatchContextMock = vi.fn();
const getCommentaryBacklogSnapshotMock = vi.fn();

vi.mock("@krikbuzz/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@krikbuzz/db")>();
  return {
    ...actual,
    saveBallCommentaries: (...args: unknown[]) => saveBallCommentariesMock(...args),
    listBallsNeedingCommentary: (...args: unknown[]) => listBallsNeedingCommentaryMock(...args),
    buildCommentaryMatchContext: (...args: unknown[]) => buildCommentaryMatchContextMock(...args),
    getCommentaryBacklogSnapshot: (...args: unknown[]) => getCommentaryBacklogSnapshotMock(...args),
  };
});

import { CommentaryWorker } from "./commentary.js";
import type { GeminiLiveSessionPool } from "./geminiLiveCommentary.js";

function makeBall(seq: number): BallEvent {
  return {
    id: `b-${seq}`,
    matchId: "demo",
    seq,
    cycle: 1,
    innings: 1,
    over: 0,
    ball: seq,
    battingTeam: "India",
    bowlingTeam: "Australia",
    batter: "Rohit Sharma",
    bowler: "Mitchell Starc",
    runs: 1,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    extras: 0,
    totalRuns: 1,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    legalBall: true,
    commentary: null,
    commentaryAt: null,
    timestamp: new Date().toISOString(),
  };
}

describe("CommentaryWorker persist timeout recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCommentaryBacklogSnapshotMock.mockResolvedValue({
      queueDepth: 1,
      oldestPendingSeq: 1,
      oldestPendingAtMs: Date.now(),
      newestSimulatorSeq: 1,
      newestCommentarySeq: 0,
    });
  });

  it("times out a hung saveBallCommentaries call instead of deadlocking forever, then saves on retry", async () => {
    const ball = makeBall(1);
    listBallsNeedingCommentaryMock.mockResolvedValue([ball]);
    buildCommentaryMatchContextMock.mockResolvedValue({
      summary: {
        matchId: "demo",
        matchName: "IND vs AUS",
        teamA: "India",
        teamB: "Australia",
        cycle: 1,
        innings: 1,
        battingTeam: "India",
        bowlingTeam: "Australia",
        score: { runs: 1, wickets: 0, overs: "0.1" },
        overNumber: 0,
        ballNumber: 1,
        striker: "Rohit Sharma",
        bowler: "Mitchell Starc",
        strikerTotalRuns: 1,
        bowlerFigures: { overs: "0.1", runsConceded: 1, wickets: 0 },
        recentOutcomes: [],
      },
      ballFacts: new Map(),
    });

    // First flush hangs indefinitely; second flush succeeds immediately!
    saveBallCommentariesMock
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce([
        {
          matchId: "demo",
          seq: 1,
          commentary: "Single pushed to mid-on.",
          commentaryAt: new Date().toISOString(),
          outboxEventId: "ob-1",
          streamEvent: {
            type: "commentary",
            eventId: "commentary:demo:1",
            matchId: "demo",
            seq: 1,
            commentary: "Single pushed to mid-on.",
            commentaryAt: new Date().toISOString(),
          },
        },
      ]);

    const fakePool = {
      poolSize: 1,
      generate: vi.fn().mockResolvedValue({
        correlation: { matchId: "demo", seq: 1, ballId: "b-1", cycle: 1 },
        text: "Single pushed to mid-on.",
        model: "gemini-live",
        sessionId: "live-1",
        latencyMs: 10,
        generationCompleteMs: 5,
        audioChunksDiscarded: 0,
        usageMetadata: null,
      }),
      pauseForIdle: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as GeminiLiveSessionPool;

    const errors: string[] = [];
    const worker = new CommentaryWorker({
      prisma: {} as never,
      livePool: fakePool,
      persistTimeoutMs: 100,
      onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
    });

    // Tick 1 generates commentary and hits the 100ms persistence timeout without hanging!
    const t1 = await worker.tick(1000);
    expect(t1.generated).toBe(0);
    expect(errors.some((e) => e.includes("timed out"))).toBe(true);
    expect(worker.metrics.bufferedCount).toBe(1);

    // Tick 2 after 1s flush backoff retries using the buffered text (no duplicate Gemini call!) and saves!
    const t2 = await worker.tick(2500);
    expect(t2.generated).toBe(1);
    expect(fakePool.generate).toHaveBeenCalledTimes(1);
    expect(worker.metrics.bufferedCount).toBe(0);
    expect(worker.metrics.totalSaved).toBe(1);

    await worker.stop();
  });
});
