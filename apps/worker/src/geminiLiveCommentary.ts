import type {
  CommentaryBallFacts,
  CommentaryBowlerFigures,
  CommentaryMatchSummary,
  CommentaryScoreAfterDelivery,
} from "@krikbuzz/db";
import { LlmProviderError, parseRetryAfterSeconds, type BallEvent } from "@krikbuzz/shared";

export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-latest";
export const GEMINI_LIVE_WS_BASE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export const DEFAULT_LIVE_POOL_SIZE = 3;
export const DEFAULT_LIVE_ROTATE_AFTER = 10;
export const DEFAULT_LIVE_GENERATION_TIMEOUT_MS = 15_000;
export const DEFAULT_LIVE_SETUP_TIMEOUT_MS = 10_000;
export const MAX_COMMENTARY_LENGTH = 240;

export interface CommentaryCorrelation {
  matchId: string;
  seq: number;
  ballId: string;
  cycle: number;
}

export interface GeminiLiveDeliveryContext {
  matchId: string;
  innings: 1 | 2;
  overNumber: number;
  ballNumber: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  bowler: string;
  deliveryOutcome: string;
  runsOnThisBall: number;
  extrasOnThisBall: {
    total: number;
    wide: number;
    noBall: number;
    bye: number;
    legBye: number;
    penalty: number;
  };
  totalRunsOnThisBall: number;
  legalBall: boolean;
  wicket: {
    fell: boolean;
    dismissalType: string | null;
    dismissedBatter: string | null;
  };
  scoreAfterDelivery?: CommentaryScoreAfterDelivery;
  wicketsAfterDelivery?: number;
  batterTotalRuns?: number;
  bowlerFigures?: CommentaryBowlerFigures;
}

export interface LiveSocketMessageEvent {
  data: unknown;
}

export interface LiveSocketCloseEvent {
  code?: number;
  reason?: string;
}

export interface LiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: LiveSocketMessageEvent) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: LiveSocketCloseEvent) => void): void;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
}

export type LiveSocketFactory = (url: string) => LiveSocket;

export const LIVE_COMMENTARY_SYSTEM_INSTRUCTIONS = [
  "You are a concise, natural live cricket broadcaster.",
  "For each <delivery> JSON, respond with EXACTLY ONE smooth broadcast-style commentary sentence (maximum 240 characters).",
  "Use ONLY the grounded facts provided in <delivery> and any <match_state> summary.",
  "runsOnThisBall means runs scored on the current delivery only — never treat it as the batter's innings total.",
  "NEVER state a batter's innings total (for example, 'out for 0' or 'moves to 12') unless batterTotalRuns is explicitly provided in <delivery>.",
  "NEVER invent player actions, shot types, fielding details, venues, weather, partnerships, milestones, or career statistics.",
  "NEVER infer a wicket dismissal type (such as bowled, caught, lbw, stumped, or run out) unless wicket.fell is true and wicket.dismissalType is explicitly provided.",
  "If wicket.fell is false, never claim a wicket fell and avoid the word 'wicket' unless citing the bowling angle.",
  "Do NOT invent fielding positions (such as mid-wicket or wicket-keeper) unless provided.",
  "Do NOT read out metadata labels such as 'Over 0, ball 1' or '0.1:'.",
  "Do NOT start with a separate exclamation sentence like 'WICKET!' before a second sentence — write one unified sentence.",
  "Respond with plain text only — no JSON, no markdown, no quotes, no analysis, no explanations, no alternatives.",
].join(" ");

export function sanitizeLiveErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? "Unknown Gemini Live error");
  return msg
    .replace(/key=[^&\s"']+/gi, "key=[REDACTED]")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .slice(0, 300);
}

export function classifyLiveDeliveryOutcome(ball: BallEvent): string {
  if (ball.wicket) return "WICKET";
  if (ball.wideRuns > 0) return "WIDE";
  if (ball.noBallRuns > 0) return "NO_BALL";
  if (ball.penaltyRuns > 0) return "PENALTY";
  if (ball.byeRuns > 0) return "BYE";
  if (ball.legByeRuns > 0) return "LEG_BYE";
  if (ball.runs === 6) return "SIX";
  if (ball.runs === 4) return "FOUR";
  if (ball.runs === 3) return "TRIPLE";
  if (ball.runs === 2) return "DOUBLE";
  if (ball.runs === 1) return "SINGLE";
  return "DOT_BALL";
}

export function buildGeminiLiveDeliveryContext(
  ball: BallEvent,
  facts?: CommentaryBallFacts,
): GeminiLiveDeliveryContext {
  const context: GeminiLiveDeliveryContext = {
    matchId: ball.matchId,
    innings: ball.innings,
    overNumber: ball.over,
    ballNumber: ball.ball,
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    batter: ball.batter,
    bowler: ball.bowler,
    deliveryOutcome: classifyLiveDeliveryOutcome(ball),
    runsOnThisBall: ball.runs,
    extrasOnThisBall: {
      total: ball.extras,
      wide: ball.wideRuns,
      noBall: ball.noBallRuns,
      bye: ball.byeRuns,
      legBye: ball.legByeRuns,
      penalty: ball.penaltyRuns,
    },
    totalRunsOnThisBall: ball.totalRuns,
    legalBall: ball.legalBall,
    wicket: {
      fell: ball.wicket,
      dismissalType: ball.wicket ? (ball.dismissalType ?? null) : null,
      dismissedBatter: ball.wicket ? (ball.dismissedBatter ?? null) : null,
    },
  };

  if (facts) {
    context.scoreAfterDelivery = facts.scoreAfterDelivery;
    context.wicketsAfterDelivery = facts.wicketsAfterDelivery;
    context.batterTotalRuns = facts.batterTotalRuns;
    context.bowlerFigures = facts.bowlerFigures;
  }

  return context;
}

export function buildLiveSystemInstruction(summary?: CommentaryMatchSummary | null): string {
  if (!summary) return LIVE_COMMENTARY_SYSTEM_INSTRUCTIONS;
  return `${LIVE_COMMENTARY_SYSTEM_INSTRUCTIONS} Current authoritative match snapshot: <match_state>${JSON.stringify(summary)}</match_state>`;
}

export interface ValidationResult {
  valid: boolean;
  text: string | null;
  reason?: string;
}

/**
 * Counts sentence boundaries while ignoring numeric decimals such as `0.3` or `4.2`.
 */
function hasMultipleSentences(text: string): boolean {
  const maskedDecimals = text.replace(/(?<=\d)\.(?=\d)/g, "_");
  return /[.!?]\s+[A-Za-z0-9]/.test(maskedDecimals);
}

/**
 * Deterministically removes ONE exact duplicated trailing sentence or clause
 * emitted by Gemini Live `outputAudioTranscription` (e.g.
 * `"..., picking up four runs for India. picking up four runs for India."` or
 * `"Mitchell Starc bowls a dot ball. Mitchell Starc bowls a dot ball."`).
 * Uses strict case-insensitive equality on clause boundaries only — never fuzzy
 * matching or broad sentence merging.
 */
export function dedupeExactTrailingPhrase(text: string): string {
  // 1) Handle exact repeated full sentence concatenated with NO space (e.g. `loss.Yashasvi...loss.`).
  if (text.length >= 12 && text.length % 2 === 0) {
    const half = text.length / 2;
    const endChar = text[half - 1];
    if (endChar === "." || endChar === "!" || endChar === "?") {
      const firstHalf = text.slice(0, half);
      const secondHalf = text.slice(half);
      if (firstHalf.toLowerCase() === secondHalf.toLowerCase()) {
        return firstHalf;
      }
    }
  }

  // 2) Handle exact repeated trailing sentence/clause separated by `. `, `! `, or `? `.
  const maskedDecimals = text.replace(/(?<=\d)\.(?=\d)/g, "_");
  const lastBoundary = Math.max(
    maskedDecimals.lastIndexOf(". "),
    maskedDecimals.lastIndexOf("! "),
    maskedDecimals.lastIndexOf("? "),
  );

  if (lastBoundary >= 0) {
    const before = text.slice(0, lastBoundary).trimEnd();
    const punct = text[lastBoundary]!;
    const trailingRaw = text.slice(lastBoundary + 2).trim();
    const trailingBody = trailingRaw.replace(/[.!?]+$/, "").trim();

    if (trailingBody.length >= 6 && trailingBody.includes(" ")) {
      const beforeLower = before.toLowerCase();
      const trailingLower = trailingBody.toLowerCase();

      if (beforeLower === trailingLower) {
        return `${before}${punct}`;
      }

      if (beforeLower.endsWith(trailingLower)) {
        const prefixBeforeRepeat = before.slice(0, before.length - trailingBody.length);
        // Require a real clause boundary before the repeated trailing phrase.
        if (/(?:[,;:\u2013\u2014-]\s*)$/.test(prefixBeforeRepeat)) {
          return `${before}${punct}`;
        }
      }
    }
  }

  return text;
}

/**
 * Deterministically converts a single cricket exclamation lead-in
 * (e.g. `"WICKET! Rohit Sharma is bowled..."` or `"FOUR! Rohit drives..."`)
 * into a single unified broadcast sentence without changing any facts.
 */
export function normalizeBroadcastLeadIn(text: string): string {
  const match = text.match(
    /^(wicket|four|six|out|wide|no\s+ball|dot\s+ball|boundary|sixer)!\s+(.+)$/i,
  );
  if (!match) return text;
  const rawLead = match[1]!.trim();
  const lead = rawLead.charAt(0).toUpperCase() + rawLead.slice(1).toLowerCase();
  const rest = match[2]!.trim();
  return `${lead} — ${rest}`;
}

/**
 * Masks unambiguously non-dismissal cricket terms containing the word "wicket"
 * (e.g. "mid-wicket", "wicket-keeper", "over the wicket", "without losing a wicket")
 * BEFORE evaluating false wicket-fall claims on non-wicket deliveries.
 * Never masks actual dismissal phrases such as "hit wicket", "wicket falls",
 * "takes a wicket", "Wicket!", "is out", "bowled", "lbw", or "departs".
 */
export function maskNonDismissalWicketPhrases(text: string): string {
  return text
    .replace(
      /\b(?:mid-wicket|midwicket|wicket-keeper|wicketkeeper|wicket-keeping|wicketkeeping|wicket-to-wicket)\b/gi,
      " ",
    )
    .replace(
      /\b(?:from\s+)?(?:over|around|round|across|behind|down|in\s+front\s+of|near|beside|past|at|to|on)\s+the\s+wicket\b/gi,
      " ",
    )
    .replace(/\bbetween\s+the\s+wickets\b/gi, " ")
    .replace(
      /\bwithout\s+(?:losing\s+)?a\s+wicket\b|\bwithout\s+loss\s+of\s+a\s+wicket\b|\bfor\s+no\s+wickets?\b|\bno\s+wickets?(?:\s+(?:lost|fell|taken|down))?\b|\bwickets?\s+intact\b|\b(?:keep|keeps|keeping|protect|protects|protecting|guard|guards|guarding|save|saves|saving|defend|defends|defending)\s+(?:his|her|their|the)\s+wicket\b/gi,
      " ",
    );
}

/**
 * Validates a Gemini Live transcript before persistence or publication.
 * Deterministically removes an exact duplicated trailing sentence or clause
 * and unifies single-tag cricket exclamation lead-ins, then runs all
 * structural and grounding checks. Rejects invalid, ambiguous multi-sentence,
 * metadata-prefixed, overlong, or clearly ungrounded outputs.
 */
export function validateLiveCommentaryTranscript(
  raw: string,
  context: GeminiLiveDeliveryContext,
): ValidationResult {
  const rawCollapsed = raw.replace(/\s+/g, " ").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  if (rawCollapsed.length === 0) {
    return { valid: false, text: null, reason: "empty_transcript" };
  }

  const collapsed = normalizeBroadcastLeadIn(dedupeExactTrailingPhrase(rawCollapsed));

  if (collapsed.length > MAX_COMMENTARY_LENGTH) {
    return { valid: false, text: null, reason: "exceeds_max_length" };
  }

  if (
    collapsed.startsWith("{") ||
    collapsed.startsWith("[") ||
    collapsed.includes("```")
  ) {
    return { valid: false, text: null, reason: "non_broadcast_format" };
  }

  if (
    /^over\s+\d+[\s,.:;-]+ball\s+\d+\s*[:,-]?/i.test(collapsed) ||
    /^\d+\.\d+\s*[:,-]\s*/.test(collapsed) ||
    /^(?:commentary|note|summary)\s*:/i.test(collapsed)
  ) {
    return { valid: false, text: null, reason: "metadata_prefix" };
  }

  if (hasMultipleSentences(collapsed)) {
    return { valid: false, text: null, reason: "multiple_sentences" };
  }

  // Catch ungrounded batter totals (e.g. "bowls Rohit Sharma for 0", "moves to 12") when batterTotalRuns is absent.
  if (context.batterTotalRuns === undefined) {
    const dismissalTotalPattern =
      /\b(?:bowls\s+(?!to\b)|bowled|dismissed|dismisses|caught|lbw|stumped|run\s+out|departs?|gone|out)\b[^,;.!?]{0,40}\b(?:for|on|with)\s+\d+\b(?!\s*(?:for|wickets?)\b)/i;
    const batterProgressPattern =
      /\b(?:moves?\s+to|reaches?|advances?\s+to|now\s+on)\s+\d+(?:\s+runs?)?\b/i;
    if (dismissalTotalPattern.test(collapsed) || batterProgressPattern.test(collapsed)) {
      return { valid: false, text: null, reason: "unsupported_batter_total" };
    }
  }

  // Verify explicit team-score claims against authoritative scoreAfterDelivery when present.
  if (context.scoreAfterDelivery) {
    const escapedTeam = context.battingTeam.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const scoreRegex = new RegExp(
      `\\b${escapedTeam}(?:\\s+(?:are|is|move\\s+to|reach(?:es)?|stand\\s+at|go\\s+to|at))?\\s+(\\d{1,3})\\s*(?:\\/|\\s+for\\s+)\\s*(\\d{1,2})\\b`,
      "i",
    );
    const scoreMatch = collapsed.match(scoreRegex);
    if (scoreMatch) {
      const claimedRuns = Number(scoreMatch[1]);
      const claimedWickets = Number(scoreMatch[2]);
      if (
        claimedRuns !== context.scoreAfterDelivery.runs ||
        claimedWickets !== context.scoreAfterDelivery.wickets
      ) {
        return { valid: false, text: null, reason: "incorrect_team_score" };
      }
    }
  }

  // Reject clear wicket claims on non-wicket balls (ignoring non-dismissal cricket terms).
  if (!context.wicket.fell) {
    const dismissalCheckText = maskNonDismissalWicketPhrases(collapsed);
    if (
      /\b(wicket!?|is\s+out|out!|lbw|stumped|run\s+out|is\s+bowled|clean\s+bowled|bowled\s+him|bowled\s+her|castled|shatters?\s+the\s+stumps|is\s+caught|caught\s+out|departs|dismissed|dismisses|hit\s+wicket)\b/i.test(
        dismissalCheckText,
      )
    ) {
      return { valid: false, text: null, reason: "unsupported_wicket_claim" };
    }
  }

  // Reject invented specific dismissal types when only a generic wicket flag was given.
  if (context.wicket.fell && context.wicket.dismissalType === null) {
    if (
      /\b(lbw|stumped|run\s+out|caught|is\s+bowled|clean\s+bowled|bowled\s+him|bowled\s+her|bowls\s+him|bowls\s+her|castled|cleaned\s+up|knocks?\s+over|shatters?\s+the\s+stumps|trapped\s+in\s+front|edges?\s+behind|hit\s+wicket)\b/i.test(
        collapsed,
      )
    ) {
      return { valid: false, text: null, reason: "unsupported_dismissal_type" };
    }
  }

  return { valid: true, text: collapsed };
}

function isRateLimitMessage(message: string): boolean {
  return /429|RESOURCE_EXHAUSTED|quota|rate[\s_-]?limit|too many requests/i.test(message);
}

function parseRetryAfterFromText(message: string): number | undefined {
  const match = message.match(/retry[\s_-]*(?:after|in)\s*:?\s*(\d+)\s*s?/i);
  if (!match) return undefined;
  return parseRetryAfterSeconds(match[1]);
}

export function describeLiveFrameType(data: unknown): string {
  if (data === null) return "null";
  if (typeof data !== "object") return typeof data;
  if (data instanceof ArrayBuffer) return "ArrayBuffer";
  if (ArrayBuffer.isView(data)) return data.constructor?.name || "ArrayBufferView";
  if (typeof Blob !== "undefined" && data instanceof Blob) return "Blob";
  return data.constructor?.name || "Object";
}

export function decodeMessageData(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return null;
}

export interface LiveGenerationResult {
  correlation: CommentaryCorrelation;
  text: string;
  model: string;
  sessionId: string;
  latencyMs: number;
  queueWaitMs?: number;
  validationMs?: number;
  generationCompleteMs: number | null;
  audioChunksDiscarded: number;
  usageMetadata: Record<string, unknown> | null;
}

export interface LivePoolMetrics {
  poolSize: number;
  readySessions: number;
  busySessions: number;
  drainingSessions: number;
  rotatingSessions: number;
  queuedRequests: number;
  totalCompleted: number;
  totalFailed: number;
  totalRotations: number;
  totalReconnects: number;
  totalAudioChunksDiscarded: number;
  lateTranscriptionChunks: number;
  paused: boolean;
}

export interface GeminiLiveSessionPoolOptions {
  apiKey: string;
  model?: string;
  poolSize?: number;
  rotateAfterDeliveries?: number;
  generationTimeoutMs?: number;
  setupTimeoutMs?: number;
  maxQueueSize?: number;
  retryBaseMs?: number;
  maxBackoffMs?: number;
  temperature?: number;
  /**
   * Resolve validated transcripts immediately on `generationComplete` (default: true)
   * while holding the slot in `draining` state until `turnComplete` arrives so no
   * interleaved turns are ever sent. Eliminates ~1.8–2.4s of dead wait per delivery.
   */
  earlyResolveOnGenerationComplete?: boolean;
  /** Safety timeout (ms) waiting for `turnComplete` after early resolve (default: 5_000ms). */
  turnDrainTimeoutMs?: number;
  wsBaseUrl?: string;
  createSocket?: LiveSocketFactory;
  now?: () => number;
  random?: () => number;
  onSessionEvent?: (event: {
    sessionId: string;
    type:
      | "setup_complete"
      | "rotate_start"
      | "rotate_complete"
      | "go_away"
      | "reconnect"
      | "close"
      | "error";
    detail?: string;
  }) => void;
}

interface PendingTurn {
  correlation: CommentaryCorrelation;
  context: GeminiLiveDeliveryContext;
  enqueuedAtMs: number;
  startedAtMs: number;
  transcriptParts: string[];
  generationCompleteMs: number | null;
  audioChunksDiscarded: number;
  usageMetadata: Record<string, unknown> | null;
  timer: NodeJS.Timeout;
  resolve: (result: LiveGenerationResult) => void;
  reject: (err: unknown) => void;
}

interface QueuedRequest {
  correlation: CommentaryCorrelation;
  context: GeminiLiveDeliveryContext;
  enqueuedAtMs: number;
  getSummary?: () => Promise<CommentaryMatchSummary | null>;
  resolve: (result: LiveGenerationResult) => void;
  reject: (err: unknown) => void;
}

type SlotStatus = "closed" | "connecting" | "idle" | "busy" | "draining" | "rotating";

interface DrainingTurnState {
  correlation: CommentaryCorrelation;
  timer: NodeJS.Timeout;
}

interface LiveSessionSlot {
  id: string;
  status: SlotStatus;
  ws: LiveSocket | null;
  completedInSession: number;
  needsRotation: boolean;
  resumptionHandle: string | null;
  activeTurn: PendingTurn | null;
  draining: DrainingTurnState | null;
  connectAttempts: number;
  nextConnectAtMs: number;
  summaryForRotation: (() => Promise<CommentaryMatchSummary | null>) | null;
  rotationPromise: Promise<void> | null;
  closedIntentionally: boolean;
  detachListeners: (() => void) | null;
  clearSetupTimer: (() => void) | null;
}

export class CommentaryPoolPausedError extends Error {
  constructor(message = "Gemini Live commentary pool is paused") {
    super(message);
    this.name = "CommentaryPoolPausedError";
  }
}

export class CommentaryPoolBusyError extends Error {
  constructor(message = "Gemini Live commentary pool queue is full") {
    super(message);
    this.name = "CommentaryPoolBusyError";
  }
}

export const DEFAULT_WS_FACTORY: LiveSocketFactory = (url: string) => {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error("Native WebSocket is not available in this Node runtime");
  }
  const ws = new WS(url);
  // Ensure binary JSON frames arrive synchronously as ArrayBuffer rather than Blob
  // so frame ordering is preserved and decodeMessageData() never drops messages.
  ws.binaryType = "arraybuffer";
  return ws as unknown as LiveSocket;
};

/**
 * Multi-session Gemini Live API (`BidiGenerateContent`) commentary pool.
 * - Maintains `poolSize` (default: 3) independent persistent WebSocket sessions.
 * - Uses `thinkingConfig: { thinkingBudget: 0 }`, `responseModalities: ["AUDIO"]`,
 *   `outputAudioTranscription: {}`, `contextWindowCompression`, and `sessionResumption`.
 * - Dispatches deliveries round-robin with strict per-session serialization.
 * - Discards incoming audio chunks immediately; never buffers or persists PCM.
 * - Rotates each session after `rotateAfterDeliveries` (default: 10) completed
 *   turns using fresh authoritative match-state summaries.
 * - Handles `GoAway`, missing resumption handles, `429`/`1011`, timeouts, idle
 *   pause/resume, and clean shutdown without leaking secrets.
 */
export class GeminiLiveSessionPool {
  public readonly model: string;
  public readonly poolSize: number;
  public readonly rotateAfterDeliveries: number;

  private readonly apiKey: string;
  private readonly generationTimeoutMs: number;
  private readonly setupTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly retryBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly temperature: number;
  private readonly earlyResolveOnGenerationComplete: boolean;
  private readonly turnDrainTimeoutMs: number;
  private readonly wsBaseUrl: string;
  private readonly createSocket: LiveSocketFactory;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onSessionEvent?: GeminiLiveSessionPoolOptions["onSessionEvent"];

  private readonly slots: LiveSessionSlot[] = [];
  private readonly queue: QueuedRequest[] = [];
  private nextSlotIndex = 0;
  private paused = false;
  private closing = false;
  private drainingQueue = false;

  private totalCompleted = 0;
  private totalFailed = 0;
  private totalRotations = 0;
  private totalReconnects = 0;
  private totalAudioChunksDiscarded = 0;
  private totalLateTranscriptionChunks = 0;

  constructor(options: GeminiLiveSessionPoolOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new Error("Gemini Live API key must be non-empty");
    }
    this.apiKey = options.apiKey.trim();
    this.model = options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
    this.poolSize = Math.min(5, Math.max(1, options.poolSize ?? DEFAULT_LIVE_POOL_SIZE));
    this.rotateAfterDeliveries = Math.min(
      50,
      Math.max(1, options.rotateAfterDeliveries ?? DEFAULT_LIVE_ROTATE_AFTER),
    );
    this.generationTimeoutMs = options.generationTimeoutMs ?? DEFAULT_LIVE_GENERATION_TIMEOUT_MS;
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_LIVE_SETUP_TIMEOUT_MS;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? this.poolSize * 4);
    this.retryBaseMs = options.retryBaseMs ?? 2000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.temperature = options.temperature ?? 0.4;
    this.earlyResolveOnGenerationComplete = options.earlyResolveOnGenerationComplete ?? true;
    this.turnDrainTimeoutMs = options.turnDrainTimeoutMs ?? 5_000;
    this.wsBaseUrl = options.wsBaseUrl ?? GEMINI_LIVE_WS_BASE_URL;
    this.createSocket = options.createSocket ?? DEFAULT_WS_FACTORY;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.onSessionEvent = options.onSessionEvent;

    for (let i = 0; i < this.poolSize; i += 1) {
      this.slots.push({
        id: `live-${i + 1}`,
        status: "closed",
        ws: null,
        completedInSession: 0,
        needsRotation: false,
        resumptionHandle: null,
        activeTurn: null,
        draining: null,
        connectAttempts: 0,
        nextConnectAtMs: 0,
        summaryForRotation: null,
        rotationPromise: null,
        closedIntentionally: false,
        detachListeners: null,
        clearSetupTimer: null,
      });
    }
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get metrics(): LivePoolMetrics {
    let readySessions = 0;
    let busySessions = 0;
    let drainingSessions = 0;
    let rotatingSessions = 0;
    for (const slot of this.slots) {
      if (slot.status === "idle") readySessions += 1;
      else if (slot.status === "busy") busySessions += 1;
      else if (slot.status === "draining") drainingSessions += 1;
      else if (slot.status === "rotating") rotatingSessions += 1;
    }
    return {
      poolSize: this.poolSize,
      readySessions,
      busySessions,
      drainingSessions,
      rotatingSessions,
      queuedRequests: this.queue.length,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalRotations: this.totalRotations,
      totalReconnects: this.totalReconnects,
      totalAudioChunksDiscarded: this.totalAudioChunksDiscarded,
      lateTranscriptionChunks: this.totalLateTranscriptionChunks,
      paused: this.paused,
    };
  }

  private buildWsUrl(): string {
    return `${this.wsBaseUrl}?key=${encodeURIComponent(this.apiKey)}`;
  }

  private computeReconnectBackoffMs(attempts: number): number {
    const exp = Math.min(this.maxBackoffMs, this.retryBaseMs * Math.pow(2, Math.max(0, attempts - 1)));
    const jitterFactor = 0.8 + this.random() * 0.4; // +/-20% bounded jitter
    return Math.min(this.maxBackoffMs, Math.round(exp * jitterFactor));
  }

  private clearDraining(slot: LiveSessionSlot): void {
    if (!slot.draining) return;
    clearTimeout(slot.draining.timer);
    slot.draining = null;
  }

  private finishDraining(slot: LiveSessionSlot): void {
    if (!slot.draining) return;
    this.clearDraining(slot);
    if (slot.status === "draining") {
      slot.status = "idle";
    }
    if (slot.needsRotation && !this.closing && !this.paused && !slot.activeTurn) {
      void this.rotateSlot(slot).finally(() => this.drainQueue());
    } else {
      this.drainQueue();
    }
  }

  private closeSocketSafely(slot: LiveSessionSlot, code = 1000, reason = ""): void {
    this.clearDraining(slot);
    slot.clearSetupTimer?.();
    slot.clearSetupTimer = null;
    const detach = slot.detachListeners;
    slot.detachListeners = null;
    const ws = slot.ws;
    slot.ws = null;
    if (!ws) {
      detach?.();
      return;
    }
    slot.closedIntentionally = true;
    try {
      ws.close(code, reason);
    } catch {
      // Ignore close errors during teardown.
    } finally {
      detach?.();
    }
  }

  private async connectSlot(
    slot: LiveSessionSlot,
    options: {
      summary?: CommentaryMatchSummary | null;
      useResumptionHandle: boolean;
    },
  ): Promise<void> {
    if (this.closing || this.paused) {
      throw new CommentaryPoolPausedError();
    }

    const currentMs = this.now();
    if (slot.nextConnectAtMs > currentMs) {
      throw new LlmProviderError(
        `Gemini Live session ${slot.id} cooling down after connection failure`,
        "NETWORK_ERROR",
      );
    }

    slot.status = "connecting";
    slot.closedIntentionally = false;
    slot.connectAttempts += 1;

    const handleToUse = options.useResumptionHandle ? slot.resumptionHandle : null;
    if (handleToUse) {
      this.totalReconnects += 1;
      this.onSessionEvent?.({ sessionId: slot.id, type: "reconnect" });
    }

    let ws: LiveSocket;
    try {
      ws = this.createSocket(this.buildWsUrl());
    } catch (err) {
      slot.status = "closed";
      slot.nextConnectAtMs = this.now() + this.computeReconnectBackoffMs(slot.connectAttempts);
      const safeMsg = sanitizeLiveErrorMessage(err);
      this.onSessionEvent?.({ sessionId: slot.id, type: "error", detail: safeMsg });
      throw new LlmProviderError(`Gemini Live connect failed: ${safeMsg}`, "NETWORK_ERROR");
    }

    slot.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let setupSettled = false;

      const setupTimer = setTimeout(() => {
        if (setupSettled) return;
        setupSettled = true;
        slot.clearSetupTimer = null;
        slot.nextConnectAtMs = this.now() + this.computeReconnectBackoffMs(slot.connectAttempts);
        this.closeSocketSafely(slot, 1000, "setup_timeout");
        slot.status = "closed";
        this.onSessionEvent?.({
          sessionId: slot.id,
          type: "error",
          detail: "setup_timeout",
        });
        reject(new LlmProviderError("Gemini Live setup timed out", "TIMEOUT"));
      }, this.setupTimeoutMs);

      slot.clearSetupTimer = () => clearTimeout(setupTimer);

      const failSetup = (err: LlmProviderError) => {
        if (setupSettled) return;
        setupSettled = true;
        clearTimeout(setupTimer);
        slot.clearSetupTimer = null;
        slot.nextConnectAtMs = this.now() + this.computeReconnectBackoffMs(slot.connectAttempts);
        this.closeSocketSafely(slot, 1000, "setup_failed");
        slot.status = "closed";
        this.onSessionEvent?.({ sessionId: slot.id, type: "error", detail: err.message });
        reject(err);
      };

      const onOpen = () => {
        if (this.closing || this.paused || slot.ws !== ws) {
          failSetup(new LlmProviderError("Gemini Live paused during connect", "NETWORK_ERROR"));
          return;
        }
        try {
          const setupPayload = {
            setup: {
              model: this.model,
              generationConfig: {
                responseModalities: ["AUDIO"],
                temperature: this.temperature,
                thinkingConfig: { thinkingBudget: 0 },
              },
              outputAudioTranscription: {},
              contextWindowCompression: { slidingWindow: {} },
              sessionResumption: handleToUse ? { handle: handleToUse } : {},
              systemInstruction: {
                parts: [{ text: buildLiveSystemInstruction(options.summary) }],
              },
            },
          };
          ws.send(JSON.stringify(setupPayload));
        } catch (err) {
          failSetup(
            new LlmProviderError(
              `Gemini Live setup send failed: ${sanitizeLiveErrorMessage(err)}`,
              "NETWORK_ERROR",
            ),
          );
        }
      };

      const onMessage = (event: LiveSocketMessageEvent) => {
        if (slot.ws !== ws) return;
        const textData = decodeMessageData(event.data);
        if (textData === null) {
          this.onSessionEvent?.({
            sessionId: slot.id,
            type: "error",
            detail: `unexpected_frame_type=${describeLiveFrameType(event.data)}`,
          });
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(textData) as Record<string, unknown>;
        } catch {
          this.onSessionEvent?.({
            sessionId: slot.id,
            type: "error",
            detail: `malformed_json_frame=${describeLiveFrameType(event.data)}`,
          });
          return;
        }

        if (msg["setupComplete"] !== undefined) {
          if (!setupSettled) {
            setupSettled = true;
            clearTimeout(setupTimer);
            slot.clearSetupTimer = null;
            slot.status = "idle";
            slot.connectAttempts = 0;
            slot.nextConnectAtMs = 0;
            slot.needsRotation = false;
            this.onSessionEvent?.({ sessionId: slot.id, type: "setup_complete" });
            resolve();
          }
          return;
        }

        const resumptionUpdate = msg["sessionResumptionUpdate"] as
          | { newHandle?: unknown; resumable?: unknown }
          | undefined;
        if (resumptionUpdate && typeof resumptionUpdate.newHandle === "string") {
          slot.resumptionHandle = resumptionUpdate.newHandle;
        }

        if (msg["goAway"] !== undefined) {
          slot.needsRotation = true;
          this.onSessionEvent?.({ sessionId: slot.id, type: "go_away" });
          if (slot.status === "idle" && !slot.activeTurn) {
            void this.rotateSlot(slot);
          }
        }

        if (msg["error"] !== undefined) {
          const safeErr = sanitizeLiveErrorMessage(JSON.stringify(msg["error"]));
          const providerErr = isRateLimitMessage(safeErr)
            ? new LlmProviderError(
                `Gemini Live rate limited: ${safeErr}`,
                "HTTP_ERROR",
                429,
                parseRetryAfterFromText(safeErr),
              )
            : new LlmProviderError(`Gemini Live provider error: ${safeErr}`, "HTTP_ERROR", 502);

          if (!setupSettled) {
            failSetup(providerErr);
          } else {
            this.onSessionEvent?.({ sessionId: slot.id, type: "error", detail: safeErr });
            this.failActiveTurn(slot, providerErr);
            slot.needsRotation = true;
          }
          return;
        }

        const turn = slot.activeTurn;

        if (turn && msg["usageMetadata"] && typeof msg["usageMetadata"] === "object") {
          turn.usageMetadata = msg["usageMetadata"] as Record<string, unknown>;
        }

        const sc = msg["serverContent"] as
          | {
              outputTranscription?: { text?: unknown };
              modelTurn?: {
                parts?: Array<{
                  thought?: boolean;
                  text?: unknown;
                  inlineData?: { data?: unknown };
                }>;
              };
              generationComplete?: boolean;
              turnComplete?: boolean;
            }
          | undefined;
        if (!sc) return;

        // If the active turn already resolved on generationComplete, safely drain
        // remaining audio until turnComplete without overlapping the next turn.
        if (!turn) {
          if (slot.draining) {
            if (typeof sc.outputTranscription?.text === "string" && sc.outputTranscription.text.trim().length > 0) {
              this.totalLateTranscriptionChunks += 1;
            }
            if (Array.isArray(sc.modelTurn?.parts)) {
              for (const part of sc.modelTurn.parts) {
                if (part?.inlineData?.data) {
                  this.totalAudioChunksDiscarded += 1;
                }
              }
            }
            if (sc.turnComplete) {
              this.finishDraining(slot);
            }
          }
          return;
        }

        if (typeof sc.outputTranscription?.text === "string" && sc.outputTranscription.text.length > 0) {
          turn.transcriptParts.push(sc.outputTranscription.text);
        }

        if (Array.isArray(sc.modelTurn?.parts)) {
          for (const part of sc.modelTurn.parts) {
            // Immediately discard audio chunks without buffering or decoding.
            if (part?.inlineData?.data) {
              turn.audioChunksDiscarded += 1;
              this.totalAudioChunksDiscarded += 1;
            }
          }
        }

        if (sc.generationComplete && turn.generationCompleteMs === null) {
          turn.generationCompleteMs = Math.max(0, this.now() - turn.startedAtMs);
          if (this.earlyResolveOnGenerationComplete) {
            this.tryEarlyResolveTurn(slot);
          }
        }

        if (sc.turnComplete) {
          if (slot.activeTurn) {
            this.completeActiveTurn(slot);
          } else if (slot.draining) {
            this.finishDraining(slot);
          }
        }
      };

      const onError = (event: unknown) => {
        if (slot.ws !== ws) return;
        const safeErr = sanitizeLiveErrorMessage(
          (event as { message?: unknown; error?: unknown } | null)?.message ??
            (event as { error?: unknown } | null)?.error ??
            "WebSocket transport error",
        );
        const providerErr = isRateLimitMessage(safeErr)
          ? new LlmProviderError(
              `Gemini Live rate limited: ${safeErr}`,
              "HTTP_ERROR",
              429,
              parseRetryAfterFromText(safeErr),
            )
          : new LlmProviderError(`Gemini Live socket error: ${safeErr}`, "NETWORK_ERROR");

        if (!setupSettled) {
          failSetup(providerErr);
        } else {
          this.onSessionEvent?.({ sessionId: slot.id, type: "error", detail: safeErr });
          this.failActiveTurn(slot, providerErr);
        }
      };

      const onClose = (event: LiveSocketCloseEvent) => {
        if (slot.ws !== ws) return;
        slot.clearSetupTimer?.();
        slot.clearSetupTimer = null;
        const detach = slot.detachListeners;
        slot.detachListeners = null;
        slot.ws = null;
        detach?.();
        const code = event?.code ?? 1006;
        const safeReason = sanitizeLiveErrorMessage(event?.reason ?? "");
        const wasIntentional = slot.closedIntentionally;
        slot.closedIntentionally = false;
        if (slot.status !== "rotating") {
          slot.status = "closed";
        }
        this.onSessionEvent?.({
          sessionId: slot.id,
          type: "close",
          detail: `code=${code}${safeReason ? ` reason=${safeReason}` : ""}`,
        });

        const is1011OrRateLimit = code === 1011 || isRateLimitMessage(safeReason);
        const closeErr = is1011OrRateLimit
          ? new LlmProviderError(
              `Gemini Live closed (${code})${safeReason ? `: ${safeReason}` : ""}`,
              "HTTP_ERROR",
              429,
              parseRetryAfterFromText(safeReason),
            )
          : new LlmProviderError(
              `Gemini Live socket closed (${code})${safeReason ? `: ${safeReason}` : ""}`,
              "NETWORK_ERROR",
            );

        if (!setupSettled) {
          failSetup(closeErr);
          return;
        }

        if (!wasIntentional && slot.activeTurn) {
          slot.nextConnectAtMs = this.now() + this.computeReconnectBackoffMs(slot.connectAttempts + 1);
          slot.connectAttempts += 1;
          this.failActiveTurn(slot, closeErr);
        } else if (!wasIntentional && !this.closing && !this.paused) {
          this.clearDraining(slot);
          slot.nextConnectAtMs = this.now() + this.computeReconnectBackoffMs(slot.connectAttempts + 1);
          slot.connectAttempts += 1;
        } else {
          this.clearDraining(slot);
        }
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      slot.detachListeners = () => {
        ws.removeEventListener?.("open", onOpen as (...args: unknown[]) => void);
        ws.removeEventListener?.("message", onMessage as (...args: unknown[]) => void);
        ws.removeEventListener?.("error", onError as (...args: unknown[]) => void);
        ws.removeEventListener?.("close", onClose as (...args: unknown[]) => void);
      };
    });
  }

  private tryEarlyResolveTurn(slot: LiveSessionSlot): void {
    const turn = slot.activeTurn;
    if (!turn) return;
    const rawTranscript = turn.transcriptParts.join("");
    if (rawTranscript.trim().length === 0) return;

    const validationStartMs = this.now();
    const validation = validateLiveCommentaryTranscript(rawTranscript, turn.context);
    const validationMs = Math.max(0, this.now() - validationStartMs);
    if (!validation.valid || !validation.text) {
      // Wait for turnComplete before rejecting in case final chunks arrive late.
      return;
    }

    const latencyMs = Math.max(0, this.now() - turn.startedAtMs);
    const queueWaitMs = Math.max(0, turn.startedAtMs - turn.enqueuedAtMs);
    slot.activeTurn = null;
    clearTimeout(turn.timer);

    this.totalCompleted += 1;
    slot.completedInSession += 1;
    if (slot.completedInSession >= this.rotateAfterDeliveries) {
      slot.needsRotation = true;
    }

    const drainTimer = setTimeout(() => {
      if (!slot.draining) return;
      this.clearDraining(slot);
      slot.needsRotation = true;
      this.closeSocketSafely(slot, 1000, "turn_drain_timeout");
      slot.status = "closed";
      if (!this.closing && !this.paused) {
        this.drainQueue();
      }
    }, this.turnDrainTimeoutMs);

    slot.status = "draining";
    slot.draining = {
      correlation: { ...turn.correlation },
      timer: drainTimer,
    };

    turn.resolve({
      correlation: { ...turn.correlation },
      text: validation.text,
      model: this.model,
      sessionId: slot.id,
      latencyMs,
      queueWaitMs,
      validationMs,
      generationCompleteMs: turn.generationCompleteMs,
      audioChunksDiscarded: turn.audioChunksDiscarded,
      usageMetadata: turn.usageMetadata,
    });
  }

  private completeActiveTurn(slot: LiveSessionSlot): void {
    const turn = slot.activeTurn;
    if (!turn) return;
    slot.activeTurn = null;
    clearTimeout(turn.timer);

    const latencyMs = Math.max(0, this.now() - turn.startedAtMs);
    const queueWaitMs = Math.max(0, turn.startedAtMs - turn.enqueuedAtMs);
    const rawTranscript = turn.transcriptParts.join("");
    const validationStartMs = this.now();
    const validation = validateLiveCommentaryTranscript(rawTranscript, turn.context);
    const validationMs = Math.max(0, this.now() - validationStartMs);

    slot.status = "idle";

    if (!validation.valid || !validation.text) {
      this.totalFailed += 1;
      turn.reject(
        new LlmProviderError(
          `Gemini Live commentary rejected (${validation.reason ?? "invalid_transcript"})`,
          "MALFORMED_RESPONSE",
        ),
      );
    } else {
      this.totalCompleted += 1;
      slot.completedInSession += 1;
      if (slot.completedInSession >= this.rotateAfterDeliveries) {
        slot.needsRotation = true;
      }
      turn.resolve({
        correlation: { ...turn.correlation },
        text: validation.text,
        model: this.model,
        sessionId: slot.id,
        latencyMs,
        queueWaitMs,
        validationMs,
        generationCompleteMs: turn.generationCompleteMs,
        audioChunksDiscarded: turn.audioChunksDiscarded,
        usageMetadata: turn.usageMetadata,
      });
    }

    if (slot.needsRotation && !this.closing && !this.paused && !slot.activeTurn) {
      void this.rotateSlot(slot).finally(() => this.drainQueue());
    } else {
      this.drainQueue();
    }
  }

  private failActiveTurn(slot: LiveSessionSlot, err: unknown): void {
    const turn = slot.activeTurn;
    if (!turn) return;
    slot.activeTurn = null;
    clearTimeout(turn.timer);
    this.totalFailed += 1;
    if (slot.ws && slot.status === "busy") {
      slot.status = "idle";
    }
    turn.reject(err);
    this.drainQueue();
  }

  /**
   * Rotates an idle slot by closing the old socket, clearing the resumption handle,
   * fetching fresh authoritative match state, and opening a clean session.
   * Never interrupts a busy slot.
   */
  private async rotateSlot(slot: LiveSessionSlot): Promise<void> {
    if (slot.activeTurn || slot.draining || slot.status === "busy" || slot.status === "draining" || slot.status === "rotating") {
      slot.needsRotation = true;
      return;
    }
    if (this.closing || this.paused) return;

    slot.status = "rotating";
    this.totalRotations += 1;
    this.onSessionEvent?.({ sessionId: slot.id, type: "rotate_start" });

    const rotation = (async () => {
      this.closeSocketSafely(slot, 1000, "scheduled_rotation");
      slot.completedInSession = 0;
      slot.resumptionHandle = null;
      slot.needsRotation = false;

      let summary: CommentaryMatchSummary | null = null;
      if (slot.summaryForRotation) {
        try {
          summary = await slot.summaryForRotation();
        } catch {
          summary = null;
        }
      }

      if (this.closing || this.paused) {
        slot.status = "closed";
        return;
      }

      try {
        await this.connectSlot(slot, { summary, useResumptionHandle: false });
        this.onSessionEvent?.({ sessionId: slot.id, type: "rotate_complete" });
      } catch {
        slot.status = "closed";
      }
    })();

    slot.rotationPromise = rotation;
    try {
      await rotation;
    } finally {
      if (slot.rotationPromise === rotation) {
        slot.rotationPromise = null;
      }
    }
  }

  private pickAvailableSlot(): LiveSessionSlot | null {
    const currentMs = this.now();
    // First pass: prefer already-connected idle slots that do not need rotation.
    for (let offset = 0; offset < this.slots.length; offset += 1) {
      const idx = (this.nextSlotIndex + offset) % this.slots.length;
      const slot = this.slots[idx]!;
      if (slot.status === "idle" && !slot.activeTurn && !slot.needsRotation && slot.ws) {
        this.nextSlotIndex = (idx + 1) % this.slots.length;
        return slot;
      }
    }
    // Second pass: pick a closed slot ready to connect (outside backoff window).
    for (let offset = 0; offset < this.slots.length; offset += 1) {
      const idx = (this.nextSlotIndex + offset) % this.slots.length;
      const slot = this.slots[idx]!;
      if (slot.status === "closed" && !slot.activeTurn && slot.nextConnectAtMs <= currentMs) {
        this.nextSlotIndex = (idx + 1) % this.slots.length;
        return slot;
      }
    }
    return null;
  }

  private async dispatchOnSlot(slot: LiveSessionSlot, request: QueuedRequest): Promise<void> {
    if (request.getSummary) {
      slot.summaryForRotation = request.getSummary;
    }

    if (slot.status === "closed" || !slot.ws) {
      const hasHandle = slot.resumptionHandle !== null && !slot.needsRotation;
      let summary: CommentaryMatchSummary | null = null;
      if (!hasHandle && request.getSummary) {
        try {
          summary = await request.getSummary();
        } catch {
          summary = null;
        }
      }
      try {
        await this.connectSlot(slot, {
          summary,
          useResumptionHandle: hasHandle,
        });
      } catch (err) {
        this.totalFailed += 1;
        request.reject(err);
        this.drainQueue();
        return;
      }
    }

    if (this.closing || this.paused) {
      request.reject(new CommentaryPoolPausedError());
      return;
    }

    if (!slot.ws || slot.status !== "idle" || slot.activeTurn) {
      // Slot changed state concurrently; re-queue at front safely.
      if (this.queue.length < this.maxQueueSize) {
        this.queue.unshift(request);
      } else {
        request.reject(new CommentaryPoolBusyError());
      }
      return;
    }

    slot.status = "busy";
    const startedAtMs = this.now();
    const timer = setTimeout(() => {
      this.failActiveTurn(
        slot,
        new LlmProviderError(
          `Gemini Live generation timed out for seq=${request.correlation.seq}`,
          "TIMEOUT",
        ),
      );
      slot.needsRotation = true;
      this.closeSocketSafely(slot, 1000, "generation_timeout");
      slot.status = "closed";
    }, this.generationTimeoutMs);

    slot.activeTurn = {
      correlation: { ...request.correlation },
      context: request.context,
      enqueuedAtMs: request.enqueuedAtMs,
      startedAtMs,
      transcriptParts: [],
      generationCompleteMs: null,
      audioChunksDiscarded: 0,
      usageMetadata: null,
      timer,
      resolve: request.resolve,
      reject: request.reject,
    };

    try {
      slot.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [
              {
                role: "user",
                parts: [{ text: `<delivery>${JSON.stringify(request.context)}</delivery>` }],
              },
            ],
            turnComplete: true,
          },
        }),
      );
    } catch (err) {
      this.failActiveTurn(
        slot,
        new LlmProviderError(
          `Gemini Live send failed: ${sanitizeLiveErrorMessage(err)}`,
          "NETWORK_ERROR",
        ),
      );
      this.closeSocketSafely(slot, 1000, "send_failed");
      slot.status = "closed";
    }
  }

  private drainQueue(): void {
    if (this.drainingQueue || this.closing || this.paused) return;
    this.drainingQueue = true;
    try {
      while (this.queue.length > 0) {
        const slot = this.pickAvailableSlot();
        if (!slot) break;
        const next = this.queue.shift();
        if (!next) break;
        void this.dispatchOnSlot(slot, next);
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  /**
   * Generates grounded AI commentary for a single delivery on the next available
   * pool session (round-robin). Safe for concurrent calls across deliveries.
   */
  generate(
    correlation: CommentaryCorrelation,
    context: GeminiLiveDeliveryContext,
    getSummary?: () => Promise<CommentaryMatchSummary | null>,
  ): Promise<LiveGenerationResult> {
    if (this.closing || this.paused) {
      return Promise.reject(new CommentaryPoolPausedError());
    }

    const enqueuedAtMs = this.now();
    const slot = this.pickAvailableSlot();
    if (!slot) {
      if (this.queue.length >= this.maxQueueSize) {
        return Promise.reject(new CommentaryPoolBusyError());
      }
      return new Promise<LiveGenerationResult>((resolve, reject) => {
        this.queue.push({ correlation, context, enqueuedAtMs, getSummary, resolve, reject });
      });
    }

    return new Promise<LiveGenerationResult>((resolve, reject) => {
      void this.dispatchOnSlot(slot, {
        correlation,
        context,
        enqueuedAtMs,
        getSummary,
        resolve,
        reject,
      });
    });
  }

  /**
   * Stops accepting new commentary work, drains queued waiters cleanly, waits
   * briefly for in-flight turns to complete, and closes all persistent sockets.
   */
  async pauseForIdle(drainTimeoutMs = 5_000): Promise<void> {
    this.paused = true;
    this.rejectQueued(new CommentaryPoolPausedError());
    await this.waitForInFlightAndClose(drainTimeoutMs, "idle_pause");
  }

  /**
   * Re-enables the pool after an idle pause. Sessions are established lazily
   * with fresh authoritative match state on the next delivery.
   */
  resume(): void {
    if (this.closing) return;
    this.paused = false;
    for (const slot of this.slots) {
      slot.completedInSession = 0;
      slot.needsRotation = false;
      slot.resumptionHandle = null;
      slot.nextConnectAtMs = 0;
      slot.connectAttempts = 0;
    }
  }

  async close(drainTimeoutMs = 5_000): Promise<void> {
    this.closing = true;
    this.paused = true;
    this.rejectQueued(new CommentaryPoolPausedError("Gemini Live commentary pool closing"));
    await this.waitForInFlightAndClose(drainTimeoutMs, "shutdown");
  }

  private rejectQueued(err: Error): void {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item?.reject(err);
    }
  }

  private async waitForInFlightAndClose(timeoutMs: number, reason: string): Promise<void> {
    const logicalDeadline = this.now() + timeoutMs;
    const wallDeadline = Date.now() + timeoutMs;
    while (
      this.slots.some(
        (s) => s.activeTurn !== null || s.rotationPromise !== null || s.status === "connecting",
      )
    ) {
      if (this.now() >= logicalDeadline || Date.now() >= wallDeadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    for (const slot of this.slots) {
      if (slot.activeTurn) {
        this.failActiveTurn(
          slot,
          new CommentaryPoolPausedError(`Session ${slot.id} closed for ${reason}`),
        );
      }
      this.closeSocketSafely(slot, 1000, reason);
      slot.status = "closed";
      slot.completedInSession = 0;
      slot.needsRotation = false;
      slot.resumptionHandle = null;
    }
  }
}
