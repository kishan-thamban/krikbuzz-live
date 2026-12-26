import { config as loadDotenv } from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendNextBall,
  buildCommentaryMatchContext,
  createPrismaClient,
  extendCommentaryMatchContext,
  getCommentaryBacklogSnapshot,
  MatchStatus,
  OutboxStatus,
  saveBallCommentaries,
  type CommentaryMatchSummary,
  type PrismaClient,
} from "@krikbuzz/db";
import { type BallEvent } from "@krikbuzz/shared";
import { CommentaryWorker } from "./commentary.js";
import { loadWorkerEnv } from "./env.js";
import {
  buildGeminiLiveDeliveryContext,
  CommentaryPoolBusyError,
  CommentaryPoolPausedError,
  decodeMessageData,
  dedupeExactTrailingPhrase,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_WS_FACTORY,
  describeLiveFrameType,
  GeminiLiveSessionPool,
  maskNonDismissalWicketPhrases,
  normalizeBroadcastLeadIn,
  sanitizeLiveErrorMessage,
  validateLiveCommentaryTranscript,
  type LiveSocket,
  type LiveSocketCloseEvent,
  type LiveSocketMessageEvent,
} from "./geminiLiveCommentary.js";

function getTestDbUrl(): string {
  loadDotenv({ override: false });
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error('NODE_ENV must be "test"');
  }
  const dbUrl = process.env["TEST_DATABASE_URL"];
  if (!dbUrl) throw new Error("TEST_DATABASE_URL is required");
  const dbName = new URL(dbUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL db "${dbName}" must end with "_test"`);
  }
  return dbUrl;
}

class MockLiveSocket implements LiveSocket {
  public readyState = 0;
  public readonly sent: Array<Record<string, unknown>> = [];
  public readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  public readonly url: string;
  public removeEventListener?: (type: string, listener: (...args: unknown[]) => void) => void;

  private readonly openListeners: Array<() => void> = [];
  private readonly messageListeners: Array<(e: LiveSocketMessageEvent) => void> = [];
  private readonly errorListeners: Array<(e: unknown) => void> = [];
  private readonly closeListeners: Array<(e: LiveSocketCloseEvent) => void> = [];

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (e: LiveSocketMessageEvent) => void): void;
  addEventListener(type: "error", listener: (e: unknown) => void): void;
  addEventListener(type: "close", listener: (e: LiveSocketCloseEvent) => void): void;
  addEventListener(
    type: string,
    listener:
      | (() => void)
      | ((e: LiveSocketMessageEvent) => void)
      | ((e: unknown) => void)
      | ((e: LiveSocketCloseEvent) => void),
  ): void {
    if (type === "open") this.openListeners.push(listener as () => void);
    else if (type === "message")
      this.messageListeners.push(listener as (e: LiveSocketMessageEvent) => void);
    else if (type === "error") this.errorListeners.push(listener as (e: unknown) => void);
    else if (type === "close")
      this.closeListeners.push(listener as (e: LiveSocketCloseEvent) => void);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const l of this.closeListeners) l({ code: code ?? 1000, reason: reason ?? "" });
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const l of this.openListeners) l();
  }

  emitMessage(payload: Record<string, unknown>): void {
    const raw = JSON.stringify(payload);
    for (const l of this.messageListeners) l({ data: raw });
  }

  emitError(message: string): void {
    for (const l of this.errorListeners) l({ message });
  }

  emitUnexpectedClose(code: number, reason = ""): void {
    this.readyState = 3;
    for (const l of this.closeListeners) l({ code, reason });
  }

  get clientTurns(): Array<Record<string, unknown>> {
    return this.sent.filter((m) => "clientContent" in m);
  }

  get setupMessage(): Record<string, unknown> | undefined {
    return this.sent.find((m) => "setup" in m);
  }
}

function makeBall(overrides: Partial<BallEvent> = {}): BallEvent {
  return {
    id: overrides.id ?? "ball-1",
    matchId: overrides.matchId ?? "demo",
    seq: overrides.seq ?? 1,
    cycle: overrides.cycle ?? 1,
    innings: overrides.innings ?? 1,
    over: overrides.over ?? 0,
    ball: overrides.ball ?? 1,
    battingTeam: overrides.battingTeam ?? "India",
    bowlingTeam: overrides.bowlingTeam ?? "Australia",
    batter: overrides.batter ?? "Rohit Sharma",
    bowler: overrides.bowler ?? "Mitchell Starc",
    runs: overrides.runs ?? 0,
    wideRuns: overrides.wideRuns ?? 0,
    noBallRuns: overrides.noBallRuns ?? 0,
    byeRuns: overrides.byeRuns ?? 0,
    legByeRuns: overrides.legByeRuns ?? 0,
    penaltyRuns: overrides.penaltyRuns ?? 0,
    extras: overrides.extras ?? 0,
    totalRuns: overrides.totalRuns ?? 0,
    wicket: overrides.wicket ?? false,
    dismissalType: overrides.dismissalType ?? null,
    dismissedBatter: overrides.dismissedBatter ?? null,
    legalBall: overrides.legalBall ?? true,
    commentary: overrides.commentary ?? null,
    commentaryAt: overrides.commentaryAt ?? null,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
  };
}

function makeSummary(overrides: Partial<CommentaryMatchSummary> = {}): CommentaryMatchSummary {
  return {
    matchId: "demo",
    matchName: "IND vs AUS",
    teamA: "India",
    teamB: "Australia",
    cycle: 1,
    innings: 1,
    battingTeam: "India",
    bowlingTeam: "Australia",
    score: { runs: 10, wickets: 1, overs: "1.4" },
    overNumber: 1,
    ballNumber: 4,
    striker: "Virat Kohli",
    bowler: "Pat Cummins",
    strikerTotalRuns: 6,
    bowlerFigures: { overs: "0.4", runsConceded: 6, wickets: 1 },
    recentOutcomes: [],
    ...overrides,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Gemini Live delivery context and grounding validation", () => {
  it("builds explicit unambiguous context with no bare runs field", () => {
    const dot = buildGeminiLiveDeliveryContext(makeBall({ runs: 0, totalRuns: 0 }));
    expect(dot.deliveryOutcome).toBe("DOT_BALL");
    expect(dot.runsOnThisBall).toBe(0);
    expect("runs" in dot).toBe(false);
    expect(dot.batterTotalRuns).toBeUndefined();
    expect(dot.bowlerFigures).toBeUndefined();

    const four = buildGeminiLiveDeliveryContext(makeBall({ runs: 4, totalRuns: 4 }));
    expect(four.deliveryOutcome).toBe("FOUR");
    expect(four.runsOnThisBall).toBe(4);

    const six = buildGeminiLiveDeliveryContext(makeBall({ runs: 6, totalRuns: 6 }));
    expect(six.deliveryOutcome).toBe("SIX");

    const wide = buildGeminiLiveDeliveryContext(
      makeBall({ wideRuns: 1, extras: 1, totalRuns: 1, legalBall: false }),
    );
    expect(wide.deliveryOutcome).toBe("WIDE");
    expect(wide.extrasOnThisBall.wide).toBe(1);
    expect(wide.legalBall).toBe(false);

    const wicket = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
      {
        scoreAfterDelivery: { runs: 4, wickets: 1, overs: "0.3" },
        wicketsAfterDelivery: 1,
        batterTotalRuns: 4,
        bowlerFigures: { overs: "0.3", runsConceded: 4, wickets: 1 },
      },
    );
    expect(wicket.deliveryOutcome).toBe("WICKET");
    expect(wicket.wicket.fell).toBe(true);
    expect(wicket.wicket.dismissalType).toBe("BOWLED");
    expect(wicket.batterTotalRuns).toBe(4);
    expect(wicket.scoreAfterDelivery?.overs).toBe("0.3");
  });

  it("rejects empty, overlong, multi-sentence, metadata-prefixed, and ungrounded outputs", () => {
    const dotCtx = buildGeminiLiveDeliveryContext(makeBall());
    expect(validateLiveCommentaryTranscript("   ", dotCtx)).toMatchObject({
      valid: false,
      reason: "empty_transcript",
    });
    expect(validateLiveCommentaryTranscript("a".repeat(241), dotCtx)).toMatchObject({
      valid: false,
      reason: "exceeds_max_length",
    });
    expect(
      validateLiveCommentaryTranscript(
        "Over 0, ball 1: Mitchell Starc bowls a dot ball to Rohit Sharma.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "metadata_prefix" });
    expect(
      validateLiveCommentaryTranscript("0.1: Starc bowls a dot ball.", dotCtx),
    ).toMatchObject({ valid: false, reason: "metadata_prefix" });
    expect(
      validateLiveCommentaryTranscript(
        "Starc runs in and beats Rohit Sharma. Huge dot ball to open.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "multiple_sentences" });
    expect(
      validateLiveCommentaryTranscript(
        "Wicket! Mitchell Starc beats Rohit Sharma.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_wicket_claim" });
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc takes a wicket as Rohit Sharma departs.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_wicket_claim" });
    expect(
      validateLiveCommentaryTranscript('{"commentary":"dot"}', dotCtx),
    ).toMatchObject({ valid: false, reason: "non_broadcast_format" });

    // Decimal overs must NOT be misclassified as multiple sentences.
    const validDecimal = validateLiveCommentaryTranscript(
      "Mitchell Starc bowls a tight dot ball to Rohit Sharma, keeping India at 0/0 after 0.1 overs.",
      dotCtx,
    );
    expect(validDecimal.valid).toBe(true);

    // Unsupported batter innings total ("for 0") without batterTotalRuns.
    const wicketNoTotal = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
    );
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls Rohit Sharma for 0, leaving India at 4/1.",
        wicketNoTotal,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_batter_total" });

    // Allowed when batterTotalRuns IS authoritatively supplied.
    const wicketWithTotal = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
      {
        scoreAfterDelivery: { runs: 4, wickets: 1, overs: "0.3" },
        wicketsAfterDelivery: 1,
        batterTotalRuns: 4,
        bowlerFigures: { overs: "0.3", runsConceded: 4, wickets: 1 },
      },
    );
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls Rohit Sharma for 4, leaving India at 4/1 after 0.3 overs.",
        wicketWithTotal,
      ).valid,
    ).toBe(true);

    // Generic wicket flag without dismissalType must NOT invent a dismissal type.
    const genericWicket = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: null, dismissedBatter: "Rohit Sharma" }),
    );
    expect(
      validateLiveCommentaryTranscript(
        "Big breakthrough as Rohit Sharma is caught by the bowling side.",
        genericWicket,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_dismissal_type" });
    expect(
      validateLiveCommentaryTranscript(
        "Huge moment as Mitchell Starc castled Rohit Sharma.",
        genericWicket,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_dismissal_type" });
    expect(
      validateLiveCommentaryTranscript(
        "Breakthrough as Mitchell Starc dismisses Rohit Sharma to leave India 4/1.",
        genericWicket,
      ).valid,
    ).toBe(true);

    // Adversarial grounding cases: batter progress, incorrect team score, Commentary: prefix
    expect(
      validateLiveCommentaryTranscript(
        "Rohit Sharma moves to 4 with a clean strike against Mitchell Starc.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_batter_total" });
    expect(
      validateLiveCommentaryTranscript(
        "Commentary: Mitchell Starc bowls a dot ball to Rohit Sharma.",
        dotCtx,
      ),
    ).toMatchObject({ valid: false, reason: "metadata_prefix" });

    const scoreCtx = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
      {
        scoreAfterDelivery: { runs: 4, wickets: 1, overs: "0.3" },
        wicketsAfterDelivery: 1,
        batterTotalRuns: 4,
        bowlerFigures: { overs: "0.3", runsConceded: 4, wickets: 1 },
      },
    );
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls Rohit Sharma, leaving India 99/5 after 0.3 overs.",
        scoreCtx,
      ),
    ).toMatchObject({ valid: false, reason: "incorrect_team_score" });
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls Rohit Sharma, leaving India 4/1 after 0.3 overs.",
        scoreCtx,
      ).valid,
    ).toBe(true);
  });

  it("deterministically removes an exact duplicated trailing sentence or clause without merging distinct or fuzzy phrases", () => {
    const fourCtx = buildGeminiLiveDeliveryContext(
      makeBall({ runs: 4, totalRuns: 4, batter: "Rohit Sharma", bowler: "Mitchell Starc" }),
    );

    // 1) Exact duplicated trailing clause (real Stage 8.3.2 smoke observation)
    expect(
      validateLiveCommentaryTranscript(
        "Rohit Sharma drives and finds the boundary, picking up four runs for India. picking up four runs for India.",
        fourCtx,
      ),
    ).toEqual({
      valid: true,
      text: "Rohit Sharma drives and finds the boundary, picking up four runs for India.",
    });

    // 2) Exact duplicated trailing full sentence
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls a dot ball to Rohit Sharma. Mitchell Starc bowls a dot ball to Rohit Sharma.",
        buildGeminiLiveDeliveryContext(makeBall()),
      ),
    ).toEqual({
      valid: true,
      text: "Mitchell Starc bowls a dot ball to Rohit Sharma.",
    });

    // 3) Similar but non-identical trailing phrase must NOT be deduplicated or merged
    expect(
      validateLiveCommentaryTranscript(
        "Rohit Sharma drives and finds the boundary, picking up four runs for India. picking up four runs for Australia.",
        fourCtx,
      ),
    ).toMatchObject({ valid: false, reason: "multiple_sentences" });

    // 4) Two distinct sentences must NOT be merged
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc runs in fast. Rohit Sharma drives for four.",
        fourCtx,
      ),
    ).toMatchObject({ valid: false, reason: "multiple_sentences" });

    // 5) Grounding violation inside a duplicated sentence is STILL rejected after normalization
    const wicketNoTotal = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
    );
    expect(
      validateLiveCommentaryTranscript(
        "Mitchell Starc bowls Rohit Sharma for 0. Mitchell Starc bowls Rohit Sharma for 0.",
        wicketNoTotal,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_batter_total" });

    // 6) Non-clause boundary repetition (e.g. mid-phrase) stays strictly untouched
    const midPhrase = "Great shot for India. India.";
    expect(dedupeExactTrailingPhrase(midPhrase)).toBe(midPhrase);
    expect(validateLiveCommentaryTranscript(midPhrase, fourCtx)).toMatchObject({
      valid: false,
      reason: "multiple_sentences",
    });
  });

  it("normalizes single-tag cricket exclamation lead-ins while keeping all grounding and multi-sentence checks strict", () => {
    expect(normalizeBroadcastLeadIn("FOUR! Rohit Sharma drives through cover.")).toBe(
      "Four — Rohit Sharma drives through cover.",
    );
    expect(normalizeBroadcastLeadIn("WICKET! Mitchell Starc bowls Rohit Sharma.")).toBe(
      "Wicket — Mitchell Starc bowls Rohit Sharma.",
    );
    expect(normalizeBroadcastLeadIn("NO BALL! Mitchell Starc oversteps the crease.")).toBe(
      "No ball — Mitchell Starc oversteps the crease.",
    );
    // Unmatched lead-in stays untouched
    expect(normalizeBroadcastLeadIn("Wow! What a shot from Rohit Sharma.")).toBe(
      "Wow! What a shot from Rohit Sharma.",
    );

    const fourCtx = buildGeminiLiveDeliveryContext(
      makeBall({ runs: 4, totalRuns: 4, batter: "Rohit Sharma", bowler: "Mitchell Starc" }),
    );
    expect(
      validateLiveCommentaryTranscript("FOUR! Rohit Sharma drives through cover.", fourCtx),
    ).toEqual({
      valid: true,
      text: "Four — Rohit Sharma drives through cover.",
    });

    const sixCtx = buildGeminiLiveDeliveryContext(
      makeBall({ runs: 6, totalRuns: 6, batter: "Rohit Sharma", bowler: "Mitchell Starc" }),
    );
    expect(
      validateLiveCommentaryTranscript("SIX! Rohit Sharma launches it over long-on.", sixCtx),
    ).toEqual({
      valid: true,
      text: "Six — Rohit Sharma launches it over long-on.",
    });

    // Multi-sentence output after a lead-in is STILL rejected
    expect(
      validateLiveCommentaryTranscript(
        "FOUR! Rohit Sharma drives through cover. The crowd loves it.",
        fourCtx,
      ),
    ).toMatchObject({ valid: false, reason: "multiple_sentences" });

    // Grounding violation inside normalized wicket lead-in is STILL rejected
    const wicketNoTotal = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
    );
    expect(
      validateLiveCommentaryTranscript(
        "WICKET! Mitchell Starc bowls Rohit Sharma for 0.",
        wicketNoTotal,
      ),
    ).toMatchObject({ valid: false, reason: "unsupported_batter_total" });

    // Valid wicket lead-in WITH authoritative batterTotalRuns passes
    const wicketWithTotal = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
      {
        scoreAfterDelivery: { runs: 4, wickets: 1, overs: "0.3" },
        wicketsAfterDelivery: 1,
        batterTotalRuns: 4,
        bowlerFigures: { overs: "0.3", runsConceded: 4, wickets: 1 },
      },
    );
    expect(
      validateLiveCommentaryTranscript(
        "WICKET! Mitchell Starc bowls Rohit Sharma for 4, leaving India 4/1.",
        wicketWithTotal,
      ),
    ).toEqual({
      valid: true,
      text: "Wicket — Mitchell Starc bowls Rohit Sharma for 4, leaving India 4/1.",
    });
  });

  it("allows harmless non-dismissal wicket phrases on singles while strictly rejecting real false wicket claims", () => {
    const singleCtx = buildGeminiLiveDeliveryContext(
      makeBall({ runs: 1, totalRuns: 1, batter: "Yashasvi Jaiswal", bowler: "Pat Cummins" }),
    );
    const validPhrases = [
      "Pushed to mid-wicket for a single.",
      "A quiet single deflected near the wicket-keeper.",
      "Comes around the wicket and Jaiswal takes a single.",
      "Bowls from over the wicket, worked away for one.",
      "India add a single without losing a wicket.",
      "Good length on the wicket, pushed into the gap for one.",
      "Calm single, no wicket lost.",
      "Jaiswal rotates the strike between the wickets.",
      "Defends carefully, keeping his wicket intact for a quick single.",
    ];
    for (const phrase of validPhrases) {
      expect(validateLiveCommentaryTranscript(phrase, singleCtx)).toEqual({
        valid: true,
        text: phrase,
      });
    }
    expect(maskNonDismissalWicketPhrases("hit wicket")).toContain("hit wicket");

    // False dismissal claims on non-wicket balls MUST remain rejected even alongside safe phrases.
    const rejectedPhrases = [
      "Wicket! Mitchell Starc beats Rohit Sharma.",
      "Starc takes a wicket as Rohit Sharma departs.",
      "Mid-wicket takes the catch, what a wicket!",
      "Over the wicket and Rohit Sharma is out!",
      "No wicket lost, wait — hit wicket!",
      "Rohit Sharma hits the wicket!",
      "Clean bowled by Pat Cummins.",
    ];
    for (const phrase of rejectedPhrases) {
      expect(validateLiveCommentaryTranscript(phrase, singleCtx)).toMatchObject({
        valid: false,
        reason: "unsupported_wicket_claim",
      });
    }

    // Legitimate wicket commentary on an actual wicket ball passes cleanly.
    const wicketCtx = buildGeminiLiveDeliveryContext(
      makeBall({ wicket: true, dismissalType: "BOWLED", dismissedBatter: "Rohit Sharma" }),
    );
    expect(
      validateLiveCommentaryTranscript(
        "Wicket — Pat Cummins bowls Rohit Sharma cleanly.",
        wicketCtx,
      ).valid,
    ).toBe(true);
  });

  it("deduplicates exact full-sentence repeats concatenated without a space", () => {
    const doubleCtx = buildGeminiLiveDeliveryContext(
      makeBall({ runs: 2, totalRuns: 2, batter: "Yashasvi Jaiswal", bowler: "Pat Cummins" }),
      {
        scoreAfterDelivery: { runs: 101, wickets: 0, overs: "7.5" },
        wicketsAfterDelivery: 0,
        batterTotalRuns: 40,
        bowlerFigures: { overs: "1.5", runsConceded: 14, wickets: 0 },
      },
    );
    const repeatedNoSpace =
      "Yashasvi Jaiswal takes a double, moving to 40 as India reaches 101 for no loss.Yashasvi Jaiswal takes a double, moving to 40 as India reaches 101 for no loss.";
    expect(validateLiveCommentaryTranscript(repeatedNoSpace, doubleCtx)).toEqual({
      valid: true,
      text: "Yashasvi Jaiswal takes a double, moving to 40 as India reaches 101 for no loss.",
    });

    // Non-identical sentences concatenated without a space remain untouched.
    const different = "First sentence here.Second sentence here.";
    expect(dedupeExactTrailingPhrase(different)).toBe(different);
  });

  it("redacts API keys and bearer tokens from error messages", () => {
    const cleaned = sanitizeLiveErrorMessage(
      "wss://example.com/ws?key=AIzaSECRET123&foo=bar Bearer tok_secret_456",
    );
    expect(cleaned).not.toContain("AIzaSECRET123");
    expect(cleaned).not.toContain("tok_secret_456");
    expect(cleaned).toContain("key=[REDACTED]");
    expect(cleaned).toContain("Bearer [REDACTED]");
  });

  it("sets binaryType=arraybuffer in DEFAULT_WS_FACTORY, decodes binary JSON frames synchronously, and reports unexpected Blob/malformed frames", async () => {
    // 1) Verify DEFAULT_WS_FACTORY immediately sets binaryType = "arraybuffer"
    const origWs = globalThis.WebSocket;
    let capturedUrl = "";
    let capturedBinaryType = "";
    class StubWebSocket {
      public binaryType = "blob";
      constructor(url: string) {
        capturedUrl = url;
        queueMicrotask(() => {
          capturedBinaryType = this.binaryType;
        });
      }
    }
    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;
    try {
      const created = DEFAULT_WS_FACTORY("wss://example.invalid/ws") as unknown as StubWebSocket;
      expect(capturedUrl).toBe("wss://example.invalid/ws");
      expect(created.binaryType).toBe("arraybuffer");
      await Promise.resolve();
      expect(capturedBinaryType).toBe("arraybuffer");
    } finally {
      globalThis.WebSocket = origWs;
    }

    // 2) decodeMessageData supports string, ArrayBuffer, and ArrayBufferView, returning null for Blob
    const jsonText = JSON.stringify({ setupComplete: {} });
    const uint8 = new TextEncoder().encode(jsonText);
    const exactBuffer = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
    expect(decodeMessageData(jsonText)).toBe(jsonText);
    expect(decodeMessageData(exactBuffer)).toBe(jsonText);
    expect(decodeMessageData(uint8)).toBe(jsonText);
    expect(describeLiveFrameType(exactBuffer)).toBe("ArrayBuffer");
    const blob = new Blob([jsonText], { type: "application/json" });
    expect(decodeMessageData(blob)).toBeNull();
    expect(describeLiveFrameType(blob)).toBe("Blob");

    // 3) Pool handles ArrayBuffer setupComplete + turnComplete, and diagnoses Blob & malformed JSON without leaking payloads
    const events: Array<{ sessionId: string; type: string; detail?: string }> = [];
    const rawSockets: Array<{
      emitRaw: (data: unknown) => void;
      emitOpen: () => void;
    }> = [];

    const pool = new GeminiLiveSessionPool({
      apiKey: "super-secret-do-not-log",
      poolSize: 1,
      onSessionEvent: (e) => events.push(e),
      createSocket: () => {
        const listeners = new Map<string, Array<(e?: unknown) => void>>();
        const s = {
          readyState: 1,
          send: () => undefined,
          close: () => {
            s.readyState = 3;
          },
          addEventListener: (type: string, fn: (e?: unknown) => void) => {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
          },
          emitOpen: () => {
            for (const fn of listeners.get("open") ?? []) fn();
          },
          emitRaw: (data: unknown) => {
            for (const fn of listeners.get("message") ?? []) fn({ data });
          },
        };
        rawSockets.push(s);
        queueMicrotask(() => s.emitOpen());
        return s as unknown as LiveSocket;
      },
    });

    const genPromise = pool.generate(
      { matchId: "demo", seq: 1, ballId: "b-bin", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ id: "b-bin", seq: 1 })),
    );
    await flush();

    // Unexpected Blob and malformed JSON frames are diagnosed safely without exposing contents
    rawSockets[0]!.emitRaw(blob);
    const badFrame = new TextEncoder().encode("{not-valid-json-secret-payload").buffer;
    rawSockets[0]!.emitRaw(badFrame);

    // Binary ArrayBuffer setupComplete + turnComplete decode synchronously and complete turn
    rawSockets[0]!.emitRaw(exactBuffer);
    await flush();
    const turnPayload = JSON.stringify({
      serverContent: {
        outputTranscription: { text: "Dot ball decoded cleanly from binary frame." },
        turnComplete: true,
      },
    });
    const turnBytes = new TextEncoder().encode(turnPayload);
    rawSockets[0]!.emitRaw(
      turnBytes.buffer.slice(turnBytes.byteOffset, turnBytes.byteOffset + turnBytes.byteLength),
    );

    const res = await genPromise;
    expect(res.text).toBe("Dot ball decoded cleanly from binary frame.");
    expect(events.some((e) => e.detail === "unexpected_frame_type=Blob")).toBe(true);
    expect(events.some((e) => e.detail === "malformed_json_frame=ArrayBuffer")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("secret-payload");
    expect(JSON.stringify(events)).not.toContain("super-secret-do-not-log");
    await pool.close();
  });
});

describe("GeminiLiveSessionPool", () => {
  it("configures exact Live setup, extracts transcript, discards audio chunks, and preserves correlation", async () => {
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => s.emitOpen());
        return s;
      },
    });

    const ball = makeBall({ id: "b-1", seq: 7 });
    const ctx = buildGeminiLiveDeliveryContext(ball);
    const p = pool.generate({ matchId: "demo", seq: 7, ballId: "b-1", cycle: 1 }, ctx);

    await flush();
    expect(sockets).toHaveLength(1);
    const setup = sockets[0]!.setupMessage?.["setup"] as Record<string, unknown>;
    expect(setup["model"]).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(setup["generationConfig"]).toMatchObject({
      responseModalities: ["AUDIO"],
      thinkingConfig: { thinkingBudget: 0 },
    });
    expect(setup["outputAudioTranscription"]).toEqual({});
    expect(setup["contextWindowCompression"]).toEqual({ slidingWindow: {} });
    expect(setup["sessionResumption"]).toEqual({});

    sockets[0]!.emitMessage({ setupComplete: {} });
    await flush();
    expect(sockets[0]!.clientTurns).toHaveLength(1);

    // Emit audio chunks (must be discarded immediately) + split transcript + generationComplete + turnComplete
    sockets[0]!.emitMessage({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBBB" } },
          ],
        },
        outputTranscription: { text: "Mitchell Starc bowls a sharp dot ball " },
      },
    });
    sockets[0]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "to Rohit Sharma." },
        generationComplete: true,
      },
    });
    // Early resolve on generationComplete: resolves immediately while keeping slot
    // in draining state until turnComplete so no interleaved turn is ever sent.
    let settled = false;
    void p.finally(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(true);
    expect(pool.metrics.drainingSessions).toBe(1);
    expect(pool.metrics.readySessions).toBe(0);

    // Queue a second turn while slot 1 is still draining -> must wait until turnComplete.
    const p2 = pool.generate(
      { matchId: "demo", seq: 8, ballId: "b-2", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ id: "b-2", seq: 8 })),
    );
    await flush();
    expect(sockets[0]!.clientTurns).toHaveLength(1);
    expect(sockets).toHaveLength(2); // Second slot picks up seq=8 without waiting!
    sockets[1]!.emitMessage({ setupComplete: {} });
    await flush();
    sockets[1]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Calm defense on the second ball." },
        generationComplete: true,
      },
    });
    expect((await p2).correlation.seq).toBe(8);

    // Late transcription chunk while draining is counted transparently.
    sockets[0]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "late" },
        turnComplete: true,
      },
    });
    expect(pool.metrics.lateTranscriptionChunks).toBe(1);
    expect(pool.metrics.drainingSessions).toBe(1); // socket 1 still draining
    expect(pool.metrics.readySessions).toBe(1); // socket 0 returned to idle cleanly

    sockets[1]!.emitMessage({ serverContent: { turnComplete: true } });
    expect(pool.metrics.drainingSessions).toBe(0);

    const result = await p;
    expect(result.correlation).toEqual({ matchId: "demo", seq: 7, ballId: "b-1", cycle: 1 });
    expect(result.text).toBe("Mitchell Starc bowls a sharp dot ball to Rohit Sharma.");
    expect(result.audioChunksDiscarded).toBe(2);
    expect(result.generationCompleteMs).not.toBeNull();
    expect(pool.metrics.totalAudioChunksDiscarded).toBe(2);
    await pool.close();
  });

  it("can opt out of early resolve and wait strictly for turnComplete", async () => {
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 1,
      earlyResolveOnGenerationComplete: false,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const p = pool.generate(
      { matchId: "demo", seq: 1, ballId: "b-1", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ seq: 1 })),
    );
    await flush();
    sockets[0]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Tight dot ball from Starc." },
        generationComplete: true,
      },
    });
    let settled = false;
    void p.finally(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    sockets[0]!.emitMessage({ serverContent: { turnComplete: true } });
    expect((await p).text).toBe("Tight dot ball from Starc.");
    await pool.close();
  });

  it("dispatches round-robin across 3 concurrent sessions, enforces per-session serialization, and bounds queue", async () => {
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      maxQueueSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const makeReq = (seq: number) =>
      pool.generate(
        { matchId: "demo", seq, ballId: `b-${seq}`, cycle: 1 },
        buildGeminiLiveDeliveryContext(makeBall({ id: `b-${seq}`, seq })),
      );

    const p1 = makeReq(1);
    const p2 = makeReq(2);
    const p3 = makeReq(3);
    const p4 = makeReq(4); // queued
    const p5 = makeReq(5); // queued
    const p6Overflow = makeReq(6); // exceeds maxQueueSize=2

    await expect(p6Overflow).rejects.toBeInstanceOf(CommentaryPoolBusyError);
    await flush();

    // Exactly 3 concurrent sessions open, each carrying at most 1 active turn.
    expect(sockets).toHaveLength(3);
    expect(sockets.map((s) => s.clientTurns.length)).toEqual([1, 1, 1]);
    expect(pool.metrics.busySessions).toBe(3);
    expect(pool.metrics.queuedRequests).toBe(2);

    // Complete socket 0 -> picks up queued seq 4
    sockets[0]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Tight dot ball from Starc to begin." },
        turnComplete: true,
      },
    });
    const r1 = await p1;
    expect(r1.correlation.seq).toBe(1);
    await flush();
    expect(sockets[0]!.clientTurns).toHaveLength(2);

    // Complete remaining turns
    sockets[1]!.emitMessage({
      serverContent: { outputTranscription: { text: "Solid defense from Rohit on the second ball." }, turnComplete: true },
    });
    sockets[2]!.emitMessage({
      serverContent: { outputTranscription: { text: "Starc hits a tight line on the third delivery." }, turnComplete: true },
    });
    sockets[0]!.emitMessage({
      serverContent: { outputTranscription: { text: "Calm leave outside off from Rohit Sharma." }, turnComplete: true },
    });
    await flush();
    sockets[1]!.emitMessage({
      serverContent: { outputTranscription: { text: "Straight back to the bowler for no run." }, turnComplete: true },
    });

    const results = await Promise.all([p2, p3, p4, p5]);
    expect(results.map((r) => r.correlation.seq).sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
    expect(pool.metrics.totalCompleted).toBe(5);
    await pool.close();
  });

  it("rotates a session after 10 completed deliveries with fresh grounded summary while other sessions stay busy", async () => {
    const sockets: MockLiveSocket[] = [];
    let summaryCalls = 0;

    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      rotateAfterDeliveries: 10,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const getSummary = async () => {
      summaryCalls += 1;
      return makeSummary({ score: { runs: 24, wickets: 1, overs: "3.2" } });
    };

    // Complete 10 deliveries strictly on socket 0 while keeping socket 1 idle/busy later
    // First occupy socket 1 with a long-running turn so all 10 land on socket 0.
    const longTurnB = pool.generate(
      { matchId: "demo", seq: 100, ballId: "b-long", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ id: "b-long", seq: 100 })),
      getSummary,
    );
    await flush();

    // Open socket 1 by starting seq 100? Wait: seq 100 took sockets[0], so occupy sockets[1] instead:
    const longTurnOther = pool.generate(
      { matchId: "demo", seq: 101, ballId: "b-long-2", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ id: "b-long-2", seq: 101 })),
      getSummary,
    );
    await flush();
    expect(sockets).toHaveLength(2);
    const slotA = sockets[0]!;
    const slotB = sockets[1]!;

    // Finish slotA's turn 1, keep slotB busy through all remaining 9 turns on slotA!
    slotA.emitMessage({
      serverContent: {
        outputTranscription: { text: "Delivery 1 stays tight against Rohit Sharma." },
        turnComplete: true,
      },
    });
    await longTurnB;

    for (let i = 2; i <= 10; i += 1) {
      const p = pool.generate(
        { matchId: "demo", seq: i, ballId: `b-${i}`, cycle: 1 },
        buildGeminiLiveDeliveryContext(makeBall({ id: `b-${i}`, seq: i })),
        getSummary,
      );
      await flush();
      // Give slotA a resumption handle to confirm rotation clears it and opens FRESH.
      slotA.emitMessage({
        sessionResumptionUpdate: { newHandle: `handle-${i}`, resumable: true },
        serverContent: {
          outputTranscription: { text: `Starc keeps it tight on delivery ${i} to Rohit.` },
          turnComplete: true,
        },
      });
      await p;
    }

    await flush();
    // slotA rotated -> 3rd socket opened cleanly while slotB is still busy!
    expect(sockets).toHaveLength(3);
    expect(slotB.readyState).toBe(1);
    expect(pool.metrics.totalRotations).toBe(1);
    const rotatedSetup = sockets[2]!.setupMessage?.["setup"] as Record<string, unknown>;
    expect(rotatedSetup["sessionResumption"]).toEqual({});
    expect(JSON.stringify(rotatedSetup["systemInstruction"])).toContain("match_state");
    expect(summaryCalls).toBeGreaterThanOrEqual(3);

    slotB.emitMessage({
      serverContent: {
        outputTranscription: { text: "Quiet delivery completed on the other session." },
        turnComplete: true,
      },
    });
    await longTurnOther;
    await pool.close();
  });

  it("handles GoAway, missing resumption handles, empty transcripts, 1011 rate limits, and idle pause/resume", async () => {
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 1,
      retryBaseMs: 50,
      random: () => 0.5,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    // 1) Empty transcript rejected as MALFORMED_RESPONSE
    const pEmpty = pool.generate(
      { matchId: "demo", seq: 1, ballId: "b-1", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ seq: 1 })),
    );
    await flush();
    sockets[0]!.emitMessage({
      serverContent: { outputTranscription: { text: "   " }, turnComplete: true },
    });
    await expect(pEmpty).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });

    // 2) GoAway triggers rotation after active turn completes
    const pGoAway = pool.generate(
      { matchId: "demo", seq: 2, ballId: "b-2", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ seq: 2 })),
    );
    await flush();
    sockets[0]!.emitMessage({ goAway: { timeLeft: "30s" } });
    sockets[0]!.emitMessage({
      serverContent: { outputTranscription: { text: "Dot ball bowled as the session winds down." }, turnComplete: true },
    });
    await pGoAway;
    await flush();
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    // 3) Unexpected close 1011 maps to 429 LlmProviderError and reconnects without handle via fresh summary
    const activeSocket = sockets[sockets.length - 1]!;
    const pRateLimit = pool.generate(
      { matchId: "demo", seq: 3, ballId: "b-3", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ seq: 3 })),
      async () => makeSummary(),
    );
    await flush();
    activeSocket.emitUnexpectedClose(1011, "RESOURCE_EXHAUSTED retry after 5s");
    await expect(pRateLimit).rejects.toMatchObject({
      name: "LlmProviderError",
      statusCode: 429,
      retryAfterSeconds: 5,
    });

    // 4) pauseForIdle rejects queued calls & closes sockets; resume re-enables cleanly
    await pool.pauseForIdle(100);
    await expect(
      pool.generate(
        { matchId: "demo", seq: 4, ballId: "b-4", cycle: 1 },
        buildGeminiLiveDeliveryContext(makeBall({ seq: 4 })),
      ),
    ).rejects.toBeInstanceOf(CommentaryPoolPausedError);

    pool.resume();
    const pResumed = pool.generate(
      { matchId: "demo", seq: 4, ballId: "b-4", cycle: 1 },
      buildGeminiLiveDeliveryContext(makeBall({ seq: 4 })),
      async () => makeSummary(),
    );
    await flush();
    const resumedSocket = sockets[sockets.length - 1]!;
    resumedSocket.emitMessage({
      serverContent: { outputTranscription: { text: "Fresh session resumes cleanly after idle pause." }, turnComplete: true },
    });
    const resumed = await pResumed;
    expect(resumed.correlation.seq).toBe(4);
    await pool.close();
  });
});

describe("Worker env validation for Gemini Live commentary", () => {
  it("keeps COMMENTARY_ENABLED=false by default and configures Gemini Live defaults safely", () => {
    const defaults = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
    });
    expect(defaults.commentary.enabled).toBe(false);
    expect(defaults.commentary.provider).toBe("gemini-live");
    expect(defaults.commentary.live.model).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(defaults.commentary.live.poolSize).toBe(3);
    expect(defaults.commentary.live.rotateAfterDeliveries).toBe(10);
    expect(defaults.commentary.live.timeoutMs).toBe(15_000);

    // gemini-live allows LLM_API_KEY without forcing LLM_BASE_URL/LLM_MODEL
    const liveOnly = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
      COMMENTARY_ENABLED: "true",
      COMMENTARY_PROVIDER: "gemini-live",
      LLM_API_KEY: "test-key",
    });
    expect(liveOnly.commentary.enabled).toBe(true);
    expect(liveOnly.commentary.live.apiKey).toBe("test-key");
    expect(liveOnly.llm).toBeNull();

    // Missing API key throws
    expect(() =>
      loadWorkerEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        REDIS_URL: "redis://localhost:6379/1",
        COMMENTARY_ENABLED: "true",
        COMMENTARY_PROVIDER: "gemini-live",
      }),
    ).toThrow(/LLM_API_KEY/);
  });
});

describe("CommentaryWorker + GeminiLiveSessionPool DB integration", () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient(getTestDbUrl());
  });

  beforeEach(async () => {
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await prisma.match.create({
      data: {
        id: "demo",
        name: "IND vs AUS",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("persists one commentary per ball concurrently, handles out-of-order completion, prevents duplicates, and recovers after outage", async () => {
    const b1 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });
    const b2 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: {
        runs: 4,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });
    const b3 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: b2.scoreboard.striker,
      },
    });

    const ctx = await buildCommentaryMatchContext(prisma, "demo");
    expect(ctx?.ballFacts.size).toBe(3);
    expect(ctx?.summary.recentOutcomes).toHaveLength(3);

    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const savedSeqs: number[] = [];
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      batchSize: 5,
      retryBaseMs: 200,
      onCommentarySaved: (saved) => savedSeqs.push(saved.seq),
    });

    const tickPromise = worker.tick(1000);
    await waitFor(() => sockets.length === 3 && sockets.every((s) => s.clientTurns.length === 1));
    expect(sockets).toHaveLength(3);

    // Match each mock socket deterministically by the delivery seq/outcome sent over it
    // (concurrent getSummary() DB queries may open sockets in any order).
    const socketForOutcome = (outcome: string) => {
      const found = sockets.find((s) =>
        JSON.stringify(s.clientTurns[0]).includes(`\\"deliveryOutcome\\":\\"${outcome}\\"`),
      );
      if (!found) throw new Error(`No socket found for outcome=${outcome}`);
      return found;
    };
    const dotSocket = socketForOutcome("DOT_BALL");
    const fourSocket = socketForOutcome("FOUR");
    const wicketSocket = socketForOutcome("WICKET");

    // Complete OUT OF ORDER: b3 (wicket) first, b2 (four) fails transiently, b1 (dot) last
    wicketSocket.emitMessage({
      serverContent: {
        outputTranscription: { text: "Big breakthrough as the bowling side claims a wicket." },
        turnComplete: true,
      },
    });
    fourSocket.emitMessage({
      error: { message: "Temporary provider failure" },
    });
    dotSocket.emitMessage({
      serverContent: {
        outputTranscription: { text: "Tight dot ball right on the money." },
        turnComplete: true,
      },
    });

    const t1 = await tickPromise;
    // Strict ordered publication: seq=1 persisted immediately, seq=2 failed, seq=3 held buffered until seq=2 completes.
    expect(t1.generated).toBe(1);
    expect(t1.failed).toBe(1);
    expect(savedSeqs).toEqual([1]);

    // Scores and balls remain intact and undamaged despite b2 failure; seq=3 stays NULL until seq=2 finishes
    const dbBalls = await prisma.ball.findMany({ orderBy: { seq: "asc" } });
    expect(dbBalls[0]?.seq).toBe(1);
    expect(dbBalls[0]?.commentary).toBe("Tight dot ball right on the money.");
    expect(dbBalls[1]?.seq).toBe(2);
    expect(dbBalls[1]?.commentary).toBeNull();
    expect(dbBalls[2]?.seq).toBe(3);
    expect(dbBalls[2]?.commentary).toBeNull();

    // Retry after backoff recovers ONLY b2 (zero duplicate Gemini call for buffered b3) and flushes [2, 3] in order
    const sentBeforeRetry = sockets.map((s) => s.clientTurns.length);
    const t2 = worker.tick(1500);
    await waitFor(() =>
      sockets.some((s, i) => s.clientTurns.length > (sentBeforeRetry[i] ?? 0)),
    );
    const totalTurnsSentForRetry = sockets.reduce(
      (sum, s, i) => sum + (s.clientTurns.length - (sentBeforeRetry[i] ?? 0)),
      0,
    );
    expect(totalTurnsSentForRetry).toBe(1);
    const retrySocket = sockets.find(
      (s, i) => s.clientTurns.length > (sentBeforeRetry[i] ?? 0),
    )!;
    retrySocket.emitMessage({
      serverContent: {
        outputTranscription: { text: "Clean strike through the gap for four runs." },
        turnComplete: true,
      },
    });
    const t2Stats = await t2;
    expect(t2Stats.generated).toBe(2);
    expect(savedSeqs).toEqual([1, 2, 3]);

    const outbox = await prisma.outboxEvent.findMany({
      where: { eventType: "COMMENTARY_UPDATED" },
      orderBy: { createdAt: "asc" },
    });
    expect(outbox).toHaveLength(3);
    expect(outbox.every((o) => o.seq === null && o.status === OutboxStatus.PENDING)).toBe(true);
    expect(outbox.map((o) => (o.payload as { seq: number }).seq)).toEqual([1, 2, 3]);
    expect(b1.ball.seq).toBe(1);
    expect(b2.ball.seq).toBe(2);
    expect(b3.ball.seq).toBe(3);

    // No duplicate work on subsequent tick
    const t3 = await worker.tick(5000);
    expect(t3.inspected).toBe(0);

    await worker.stop();
  });

  it("retries a delivery rejected for unresolved multi-sentence duplication, keeps later seq buffered, and emits strictly ordered outbox once", async () => {
    const b1 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const b2 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 4, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const b3 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: true, dismissalType: "BOWLED", dismissedBatter: b2.scoreboard.striker },
    });

    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const savedSeqs: number[] = [];
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      batchSize: 5,
      retryBaseMs: 200,
      onCommentarySaved: (saved) => savedSeqs.push(saved.seq),
    });

    const tick1 = worker.tick(1000);
    await waitFor(() => sockets.length === 3 && sockets.every((s) => s.clientTurns.length === 1));
    const socketForOutcome = (outcome: string) =>
      sockets.find((s) =>
        JSON.stringify(s.clientTurns[0]).includes(`\\"deliveryOutcome\\":\\"${outcome}\\"`),
      )!;

    // seq=1 valid, seq=2 unresolved non-identical multiple sentences (rejected), seq=3 valid (must wait behind seq=2)
    socketForOutcome("DOT_BALL").emitMessage({
      serverContent: {
        outputTranscription: { text: "Watchful dot ball played by Rohit Sharma." },
        turnComplete: true,
      },
    });
    socketForOutcome("FOUR").emitMessage({
      serverContent: {
        outputTranscription: { text: "Rohit Sharma drives hard. Four runs for India." },
        turnComplete: true,
      },
    });
    socketForOutcome("WICKET").emitMessage({
      serverContent: {
        outputTranscription: { text: "Wicket, Rohit Sharma is bowled by Mitchell Starc." },
        turnComplete: true,
      },
    });

    const s1 = await tick1;
    expect(s1.generated).toBe(1);
    expect(s1.failed).toBe(1);
    expect(savedSeqs).toEqual([b1.ball.seq]);

    // Before backoff elapses, seq=2 is skipped and seq=3 is NOT regenerated
    const sBackoff = await worker.tick(1100);
    expect(sBackoff.backoffSkipped).toBe(1);
    expect(sBackoff.generated).toBe(0);

    // Retry seq=2 returns exact duplicated trailing clause -> deterministically normalized & flushes [2, 3]
    const sentBefore = sockets.map((s) => s.clientTurns.length);
    const tick2 = worker.tick(1300);
    await waitFor(() => sockets.some((s, i) => s.clientTurns.length > (sentBefore[i] ?? 0)));
    const retrySock = sockets.find((s, i) => s.clientTurns.length > (sentBefore[i] ?? 0))!;
    retrySock.emitMessage({
      serverContent: {
        outputTranscription: {
          text: "Rohit Sharma drives and finds the boundary, picking up four runs for India. picking up four runs for India.",
        },
        turnComplete: true,
      },
    });

    const s2 = await tick2;
    expect(s2.generated).toBe(2);
    expect(savedSeqs).toEqual([b1.ball.seq, b2.ball.seq, b3.ball.seq]);

    const rows = await prisma.ball.findMany({ orderBy: { seq: "asc" } });
    expect(rows[1]?.commentary).toBe(
      "Rohit Sharma drives and finds the boundary, picking up four runs for India.",
    );
    expect(rows[2]?.commentary).toBe("Wicket, Rohit Sharma is bowled by Mitchell Starc.");

    const outbox = await prisma.outboxEvent.findMany({
      where: { eventType: "COMMENTARY_UPDATED" },
      orderBy: { createdAt: "asc" },
    });
    expect(outbox).toHaveLength(3);
    expect(outbox.map((o) => (o.payload as { seq: number }).seq)).toEqual([1, 2, 3]);

    // Subsequent poll produces zero duplicates
    expect((await worker.tick(5000)).inspected).toBe(0);
    await worker.stop();
  });

  it("recovers queued deliveries after pauseForIdle/resume and after simulated worker restart, and protects 429 cooldown from concurrent success", async () => {
    const b1 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const b2 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 1, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });

    // 1) Concurrent 429 + success in same tick must NOT wipe the active 429 cooldown
    const socketsA: MockLiveSocket[] = [];
    const poolA = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        socketsA.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });
    const workerA = new CommentaryWorker({ prisma, livePool: poolA, retryBaseMs: 500 });
    const tCooldown = workerA.tick(10_000);
    await waitFor(() => socketsA.length === 2 && socketsA.every((s) => s.clientTurns.length === 1));
    // b1 hits 429 Retry-After=10s first; b2 completes OK right after
    socketsA[0]!.emitUnexpectedClose(1011, "RESOURCE_EXHAUSTED retry after 10s");
    socketsA[1]!.emitMessage({
      serverContent: { outputTranscription: { text: "Pushed into the gap for a quick single." }, turnComplete: true },
    });
    const resCooldown = await tCooldown;
    expect(resCooldown.rateLimitPaused).toBe(true);
    // Cooldown MUST remain active at +5s even though b2 succeeded during the same tick
    const duringCooldown = await workerA.tick(15_000);
    expect(duringCooldown.rateLimitPaused).toBe(true);
    expect(duringCooldown.inspected).toBe(0);

    // 2) Simulated worker restart (brand-new pool + worker) rediscovers both unpersisted balls strictly in order
    await workerA.stop();
    const socketsB: MockLiveSocket[] = [];
    const poolB = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        socketsB.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });
    const restartSeqs: number[] = [];
    const workerB = new CommentaryWorker({
      prisma,
      livePool: poolB,
      onCommentarySaved: (s) => restartSeqs.push(s.seq),
    });
    // Complete reversed (b2 before b1) -> must still persist [1, 2]
    const tRestart = workerB.tick(25_000);
    await waitFor(() => socketsB.length === 2 && socketsB.every((s) => s.clientTurns.length === 1));
    socketsB[1]!.emitMessage({
      serverContent: { outputTranscription: { text: "Single taken cleanly off the second delivery." }, turnComplete: true },
    });
    socketsB[0]!.emitMessage({
      serverContent: { outputTranscription: { text: "Dot ball to open the innings from Starc." }, turnComplete: true },
    });
    const resRestart = await tRestart;
    expect(resRestart.generated).toBe(2);
    expect(restartSeqs).toEqual([b1.ball.seq, b2.ball.seq]);

    // 3) Rejects mismatched correlation before persisting
    await workerB.stop();
    const b3 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const badPool = new GeminiLiveSessionPool({ apiKey: "test-secret-key", poolSize: 1 });
    badPool.generate = async () => ({
      correlation: { matchId: "demo", seq: 999, ballId: "wrong-id", cycle: 1 },
      text: "Dot ball from Starc.",
      model: DEFAULT_GEMINI_LIVE_MODEL,
      sessionId: "live-1",
      latencyMs: 10,
      generationCompleteMs: 5,
      audioChunksDiscarded: 0,
      usageMetadata: null,
    });
    const workerBad = new CommentaryWorker({ prisma, livePool: badPool });
    const resBad = await workerBad.tick(30_000);
    expect(resBad.failed).toBe(1);
    expect(resBad.generated).toBe(0);
    expect((await prisma.ball.findUnique({ where: { id: b3.ball.id } }))?.commentary).toBeNull();
    await workerBad.stop();
  });

  it("caps socket count at poolSize=3, detaches listeners on close, and respects maxOrderedBufferSize", async () => {
    const balls = [];
    for (let i = 0; i < 4; i += 1) {
      balls.push(
        await appendNextBall(prisma, {
          matchId: "demo",
          autoLoop: true,
          draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
        }),
      );
    }

    const removedCounts: number[] = [];
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        let removed = 0;
        s.removeEventListener = () => {
          removed += 1;
        };
        const origClose = s.close.bind(s);
        s.close = (code?: number, reason?: string) => {
          origClose(code, reason);
          removedCounts.push(removed);
        };
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      batchSize: 5,
      maxOrderedBufferSize: 3,
    });

    const t1 = worker.tick(1000);
    await waitFor(() => sockets.length === 3 && sockets.every((s) => s.clientTurns.length === 1));
    expect(sockets).toHaveLength(3); // Never exceeds 3 Live sockets
    const socketForBall = (ballNumber: number) => {
      const found = sockets.find((s) =>
        JSON.stringify(s.clientTurns[0]).includes(`\\"ballNumber\\":${ballNumber}`),
      );
      if (!found) throw new Error(`No socket found for ballNumber=${ballNumber}`);
      return found;
    };
    socketForBall(1).emitUnexpectedClose(1006, "network drop"); // seq=1 fails
    socketForBall(2).emitMessage({ serverContent: { outputTranscription: { text: "Second ball stays a dot ball." }, turnComplete: true } });
    socketForBall(3).emitMessage({ serverContent: { outputTranscription: { text: "Third ball is played cleanly for no run." }, turnComplete: true } });
    const res1 = await t1;
    expect(res1.failed).toBe(1);
    expect(res1.generated).toBe(0); // Both seq=2 and seq=3 held buffered behind seq=1!

    await worker.stop();
    expect(removedCounts.length).toBeGreaterThanOrEqual(2);
    expect(balls).toHaveLength(4);
  });

  it("pauses pool when shouldPoll flips false and resumes cleanly on activity", async () => {
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

    let pollAllowed = false;
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      pollIntervalMs: 30,
      shouldPoll: () => pollAllowed,
    });

    worker.start();
    await flush();
    expect(pool.isPaused).toBe(true);
    expect(sockets).toHaveLength(0);

    pollAllowed = true;
    worker.nudge();
    await waitFor(() => sockets.length === 1 && sockets[0]!.clientTurns.length === 1);
    expect(pool.isPaused).toBe(false);
    expect(sockets).toHaveLength(1);
    sockets[0]!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Calm dot ball right after the match resumes." },
        turnComplete: true,
      },
    });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const row = await prisma.ball.findFirst();
      if (row?.commentary) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await prisma.ball.findFirst())?.commentary).toBe(
      "Calm dot ball right after the match resumes.",
    );

    await worker.stop();
  });

  it("triggers global 429 cooldown when Live pool hits rate limit", async () => {
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.4 });
    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      retryBaseMs: 500,
    });

    const t1Promise = worker.tick(10_000);
    await waitFor(() => sockets.length === 2 && sockets.every((s) => s.clientTurns.length === 1));
    expect(sockets).toHaveLength(2);
    // Simulate provider 1011 rate limit on both in-flight sockets
    sockets[0]!.emitUnexpectedClose(1011, "RESOURCE_EXHAUSTED retry after 10s");
    sockets[1]!.emitUnexpectedClose(1011, "RESOURCE_EXHAUSTED retry after 10s");

    const res1 = await t1Promise;
    expect(res1.failed).toBe(2);
    expect(res1.rateLimitPaused).toBe(true);

    // During 10s cooldown, no DB inspection or socket creation occurs
    const socketsBefore = sockets.length;
    const res2 = await worker.tick(15_000);
    expect(res2.inspected).toBe(0);
    expect(res2.rateLimitPaused).toBe(true);
    expect(sockets.length).toBe(socketsBefore);

    await worker.stop();
  });

  it("releases buffered newer commentary after maxOrderWaitFailures and scans past stalled batchSize=3 balls", async () => {
    const balls = [];
    for (let i = 0; i < 4; i += 1) {
      balls.push(
        await appendNextBall(prisma, {
          matchId: "demo",
          autoLoop: true,
          draft: {
            runs: i === 1 ? 4 : 0,
            wideRuns: 0,
            noBallRuns: 0,
            byeRuns: 0,
            legByeRuns: 0,
            penaltyRuns: 0,
            wicket: false,
            dismissalType: null,
            dismissedBatter: null,
          },
        }),
      );
    }

    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const savedSeqs: number[] = [];
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      batchSize: 3,
      retryBaseMs: 200,
      maxOrderWaitFailures: 2,
      orderStallTimeoutMs: 15_000,
      onCommentarySaved: (saved) => savedSeqs.push(saved.seq),
    });

    const socketForBallNumber = (ballNum: number, seenTurns: number[]) => {
      const found = sockets.find(
        (s, idx) =>
          s.clientTurns.length > (seenTurns[idx] ?? 0) &&
          JSON.stringify(s.clientTurns[s.clientTurns.length - 1]).includes(
            `\\"ballNumber\\":${ballNum}`,
          ),
      );
      if (!found) throw new Error(`No socket found for ballNumber=${ballNum}`);
      return found;
    };

    // Tick 1: seq=1 fails once (multiple_sentences), seq=2 and seq=3 succeed and wait in buffer.
    const seen1 = sockets.map((s) => s.clientTurns.length);
    const t1 = worker.tick(1000);
    await waitFor(() => sockets.length === 3 && sockets.every((s) => s.clientTurns.length === 1));
    socketForBallNumber(1, seen1).emitMessage({
      serverContent: {
        outputTranscription: { text: "First sentence here. Completely different second sentence." },
        turnComplete: true,
      },
    });
    socketForBallNumber(2, seen1).emitMessage({
      serverContent: {
        outputTranscription: { text: "FOUR! Driven crisply through the covers for four." },
        turnComplete: true,
      },
    });
    socketForBallNumber(3, seen1).emitMessage({
      serverContent: {
        outputTranscription: { text: "Tight dot ball on the third delivery." },
        turnComplete: true,
      },
    });
    const r1 = await t1;
    expect(r1.failed).toBe(1);
    expect(r1.generated).toBe(0);
    expect(savedSeqs).toEqual([]);

    // Tick 2: seq=1 fails a SECOND time AND wider Live scan picks up seq=4 even though batchSize=3!
    // Once seq=1 reaches maxOrderWaitFailures=2, buffered [2, 3, 4] flush in ascending order.
    const seen2 = sockets.map((s) => s.clientTurns.length);
    const t2 = worker.tick(1500);
    await waitFor(
      () =>
        sockets.reduce((sum, s, idx) => sum + (s.clientTurns.length - (seen2[idx] ?? 0)), 0) === 2,
    );
    socketForBallNumber(1, seen2).emitMessage({
      serverContent: {
        outputTranscription: { text: "Still two sentences. Second distinct sentence." },
        turnComplete: true,
      },
    });
    socketForBallNumber(4, seen2).emitMessage({
      serverContent: {
        outputTranscription: { text: "Calm defense back down the pitch for no run." },
        turnComplete: true,
      },
    });
    const r2 = await t2;
    expect(r2.failed).toBe(1);
    expect(r2.generated).toBe(3);
    expect(savedSeqs).toEqual([2, 3, 4]);

    const afterStall = await prisma.ball.findMany({ orderBy: { seq: "asc" } });
    expect(afterStall[0]?.commentary).toBeNull();
    expect(afterStall[1]?.commentary).toBe("Four — Driven crisply through the covers for four.");
    expect(afterStall[2]?.commentary).toBe("Tight dot ball on the third delivery.");
    expect(afterStall[3]?.commentary).toBe("Calm defense back down the pitch for no run.");

    // Tick 3: seq=1 recovers after backoff without duplicating seq=2, 3, 4.
    const seen3 = sockets.map((s) => s.clientTurns.length);
    const t3 = worker.tick(3000);
    await waitFor(
      () =>
        sockets.reduce((sum, s, idx) => sum + (s.clientTurns.length - (seen3[idx] ?? 0)), 0) === 1,
    );
    socketForBallNumber(1, seen3).emitMessage({
      serverContent: {
        outputTranscription: { text: "Good length opening dot ball to start the over." },
        turnComplete: true,
      },
    });
    const r3 = await t3;
    expect(r3.generated).toBe(1);
    expect(savedSeqs).toEqual([2, 3, 4, 1]);

    const outbox = await prisma.outboxEvent.findMany({
      where: { eventType: "COMMENTARY_UPDATED" },
      orderBy: { createdAt: "asc" },
    });
    expect(outbox).toHaveLength(4);
    expect(outbox.map((o) => (o.payload as { seq: number }).seq)).toEqual([2, 3, 4, 1]);
    expect(balls).toHaveLength(4);

    await worker.stop();
  });

  it("releases buffered commentary once orderStallTimeoutMs elapses even before maxOrderWaitFailures", async () => {
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 1, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });

    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 2,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const savedSeqs: number[] = [];
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      batchSize: 5,
      retryBaseMs: 60_000,
      maxOrderWaitFailures: 5,
      orderStallTimeoutMs: 10_000,
      onCommentarySaved: (saved) => savedSeqs.push(saved.seq),
    });

    const t1 = worker.tick(1000);
    await waitFor(() => sockets.length === 2 && sockets.every((s) => s.clientTurns.length === 1));
    const socketForBallNumber = (ballNum: number) =>
      sockets.find((s) =>
        JSON.stringify(s.clientTurns[0]).includes(`\\"ballNumber\\":${ballNum}`),
      )!;
    socketForBallNumber(1).emitUnexpectedClose(1006, "temporary drop");
    socketForBallNumber(2).emitMessage({
      serverContent: { outputTranscription: { text: "Single pushed into the leg side." }, turnComplete: true },
    });
    const r1 = await t1;
    expect(r1.failed).toBe(1);
    expect(r1.generated).toBe(0);

    // At +10s (orderStallTimeoutMs elapsed), seq=2 flushes even while seq=1 is still in backoff,
    // and ZERO duplicate Gemini calls are dispatched for seq=2.
    const turnsBeforeFlush = sockets.reduce((sum, s) => sum + s.clientTurns.length, 0);
    const r2 = await worker.tick(11_000);
    expect(r2.generated).toBe(1);
    expect(savedSeqs).toEqual([2]);
    expect(sockets.reduce((sum, s) => sum + s.clientTurns.length, 0)).toBe(turnsBeforeFlush);

    await worker.stop();
  });

  it("batches commentary persistence atomically in one transaction and reports accurate backlog snapshot", async () => {
    const b1 = await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    const b2 = await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.4 });
    const b3 = await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.7 });

    const before = await getCommentaryBacklogSnapshot(prisma, "demo");
    expect(before).toMatchObject({
      queueDepth: 3,
      oldestPendingSeq: b1.ball.seq,
      newestSimulatorSeq: b3.ball.seq,
      newestCommentarySeq: null,
    });

    // Out-of-order inputs + duplicate ballId must persist strictly in ascending seq order with zero duplicates.
    const saved = await saveBallCommentaries(prisma, [
      { ballId: b3.ball.id, commentary: "Commentary for ball three." },
      { ballId: b1.ball.id, commentary: "Commentary for ball one." },
      { ballId: b2.ball.id, commentary: "Commentary for ball two." },
      { ballId: b1.ball.id, commentary: "Duplicate ignored." },
    ]);
    expect(saved.map((s) => s.seq)).toEqual([b1.ball.seq, b2.ball.seq, b3.ball.seq]);

    const outbox = await prisma.outboxEvent.findMany({
      where: { eventType: "COMMENTARY_UPDATED" },
      orderBy: { createdAt: "asc" },
    });
    expect(outbox).toHaveLength(3);
    expect(outbox.map((o) => (o.payload as { seq: number }).seq)).toEqual([
      b1.ball.seq,
      b2.ball.seq,
      b3.ball.seq,
    ]);

    // Second call for already-saved balls is an idempotent no-op.
    expect(
      await saveBallCommentaries(prisma, [
        { ballId: b1.ball.id, commentary: "Again ignored." },
        { ballId: b2.ball.id, commentary: "Again ignored." },
      ]),
    ).toEqual([]);

    const after = await getCommentaryBacklogSnapshot(prisma, "demo");
    expect(after).toMatchObject({
      queueDepth: 0,
      oldestPendingSeq: null,
      newestSimulatorSeq: b3.ball.seq,
      newestCommentarySeq: b3.ball.seq,
    });

    // Verify atomic CTE outbox payload `commentaryAt` is a valid ISO-8601 UTC datetime matching the DB row.
    const savedRow = await prisma.ball.findUnique({ where: { id: b1.ball.id } });
    const outboxRow = outbox[0]!.payload as { commentaryAt: string };
    expect(Number.isNaN(Date.parse(outboxRow.commentaryAt))).toBe(false);
    expect(outboxRow.commentaryAt.endsWith("Z")).toBe(true);
    expect(savedRow?.commentaryAt?.toISOString()).toBe(outboxRow.commentaryAt);
  });

  it("extends cached commentary context identically to a full DB rebuild and rejects gaps", async () => {
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 4, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const baseCtx = await buildCommentaryMatchContext(prisma, "demo");
    expect(baseCtx).not.toBeNull();

    const wide = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 1, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: false, dismissalType: null, dismissedBatter: null },
    });
    const runOut = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      draft: { runs: 0, wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, wicket: true, dismissalType: "RUN_OUT", dismissedBatter: wide.scoreboard.striker },
    });

    // Non-contiguous ball MUST be rejected cleanly.
    expect(extendCommentaryMatchContext(baseCtx!, runOut.ball)).toBe(false);

    // Contiguous extension matches authoritative DB context exactly.
    expect(extendCommentaryMatchContext(baseCtx!, wide.ball)).toBe(true);
    expect(extendCommentaryMatchContext(baseCtx!, runOut.ball)).toBe(true);
    const dbCtx = await buildCommentaryMatchContext(prisma, "demo");
    expect(baseCtx!.ballFacts.get(wide.ball.id)).toEqual(dbCtx!.ballFacts.get(wide.ball.id));
    expect(baseCtx!.ballFacts.get(runOut.ball.id)).toEqual(dbCtx!.ballFacts.get(runOut.ball.id));
  });

  it("keeps all 3 Live sessions continuously fed without stop-and-wait barrier and tracks structured metrics", async () => {
    const balls = [];
    for (let i = 0; i < 5; i += 1) {
      balls.push(
        await appendNextBall(prisma, {
          matchId: "demo",
          autoLoop: true,
          draft: {
            runs: i === 2 ? 1 : 0,
            wideRuns: 0,
            noBallRuns: 0,
            byeRuns: 0,
            legByeRuns: 0,
            penaltyRuns: 0,
            wicket: false,
            dismissalType: null,
            dismissedBatter: null,
          },
        }),
      );
    }

    const sockets: MockLiveSocket[] = [];
    const pool = new GeminiLiveSessionPool({
      apiKey: "test-secret-key",
      poolSize: 3,
      createSocket: (url) => {
        const s = new MockLiveSocket(url);
        sockets.push(s);
        queueMicrotask(() => {
          s.emitOpen();
          queueMicrotask(() => s.emitMessage({ setupComplete: {} }));
        });
        return s;
      },
    });

    const savedSeqs: number[] = [];
    const worker = new CommentaryWorker({
      prisma,
      livePool: pool,
      pollIntervalMs: 500,
      batchSize: 3,
      retryBaseMs: 200,
      onCommentarySaved: (saved) => savedSeqs.push(saved.seq),
    });
    for (const b of balls) {
      worker.recordSimulatorBall(b.ball.seq);
    }

    const findSocketForBall = (ballNum: number) =>
      sockets.find((s) =>
        s.clientTurns.length > 0 &&
        JSON.stringify(s.clientTurns[s.clientTurns.length - 1]).includes(
          `\\"ballNumber\\":${ballNum}`,
        ),
      );

    worker.start();
    await waitFor(() => sockets.length === 3 && sockets.every((s) => s.clientTurns.length === 1));

    // Complete ball 2 and ball 3 while keeping ball 1 SLOW (in flight)!
    // In continuous pipeline mode, slots 2 and 3 MUST immediately pick up balls 4 and 5
    // WITHOUT waiting for ball 1 to finish.
    findSocketForBall(2)!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Solid dot ball on the second delivery." },
        turnComplete: true,
      },
    });
    findSocketForBall(3)!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Pushed to mid-wicket for a single." },
        turnComplete: true,
      },
    });

    await waitFor(() => Boolean(findSocketForBall(4)) && Boolean(findSocketForBall(5)));

    // Now finish balls 4, 5, and finally slow ball 1.
    findSocketForBall(4)!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Quiet defense on delivery four." },
        turnComplete: true,
      },
    });
    findSocketForBall(5)!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Dot ball to finish the burst." },
        turnComplete: true,
      },
    });
    findSocketForBall(1)!.emitMessage({
      serverContent: {
        outputTranscription: { text: "Opening dot ball finally completes." },
        turnComplete: true,
      },
    });

    await waitFor(() => savedSeqs.length === 5, 3000);
    expect(savedSeqs).toEqual([1, 2, 3, 4, 5]);

    const m = worker.metrics;
    expect(m.totalGenerated).toBe(5);
    expect(m.totalSaved).toBe(5);
    expect(m.totalFailed).toBe(0);
    expect(m.commentaryPerMin).toBeGreaterThan(0);
    expect(m.simulatorPerMin).toBeGreaterThan(0);
    expect(m.avgGenerationMs).not.toBeNull();
    expect(m.avgPersistMs).not.toBeNull();
    expect(m.newestCommentarySeq).toBe(5);
    expect(m.newestSimulatorSeq).toBe(5);
    expect(m.backlogLagSeqs).toBe(0);
    expect(m.pool?.poolSize).toBe(3);

    await worker.stop();
  });
});
