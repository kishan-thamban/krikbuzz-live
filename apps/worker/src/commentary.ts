import {
  buildCommentaryMatchContext,
  extendCommentaryMatchContext,
  getCommentaryBacklogSnapshot,
  listBallsNeedingCommentary,
  saveBallCommentaries,
  type CommentaryMatchContext,
  type PrismaClient,
  type SaveCommentaryResult,
} from "@krikbuzz/db";
import { LlmProviderError, type BallEvent, type LlmClient } from "@krikbuzz/shared";
import {
  buildGeminiLiveDeliveryContext,
  CommentaryPoolBusyError,
  CommentaryPoolPausedError,
  type GeminiLiveSessionPool,
  type LivePoolMetrics,
} from "./geminiLiveCommentary.js";

const COMMENTARY_SYSTEM_PROMPT = [
  "You are a concise cricket commentator.",
  "Write EXACTLY ONE short sentence describing the single delivery inside <delivery> JSON.",
  "Use ONLY the fields present in <delivery>.",
  "NEVER invent match totals, team scores, partnerships, milestones, player history, venues, weather, or events not in the JSON.",
  "Respond with plain text only — one sentence, no quotes, no markdown, no bullets.",
].join(" ");

const METRICS_WINDOW_MS = 60_000;
const MAX_TIMING_SAMPLES = 50;
const CONTEXT_CACHE_TTL_MS = 30_000;
const BACKLOG_SNAPSHOT_INTERVAL_MS = 5_000;
const MAX_RECENT_SAVED_IDS = 200;
const MAX_FLUSH_FAILURES_BEFORE_DROP = 3;

export function buildCommentaryDeliveryPayload(ball: BallEvent): Record<string, unknown> {
  return {
    innings: ball.innings,
    over: ball.over,
    ball: ball.ball,
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: ball.runs,
    wideRuns: ball.wideRuns,
    noBallRuns: ball.noBallRuns,
    byeRuns: ball.byeRuns,
    legByeRuns: ball.legByeRuns,
    penaltyRuns: ball.penaltyRuns,
    extras: ball.extras,
    totalRuns: ball.totalRuns,
    legalBall: ball.legalBall,
    wicket: ball.wicket,
    dismissalType: ball.dismissalType ?? null,
    dismissedBatter: ball.dismissedBatter ?? null,
  };
}

/**
 * Normalizes LLM output to a single concise sentence (<= 240 chars).
 */
export function normalizeCommentaryLine(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
  if (collapsed.length === 0) return null;

  // Keep only the first sentence if the model emitted multiple.
  const match = collapsed.match(/^[^.!?]+[.!?]/);
  const sentence = (match ? match[0] : collapsed).trim();
  const capped = sentence.length > 240 ? `${sentence.slice(0, 237).trimEnd()}...` : sentence;
  return capped.length > 0 ? capped : null;
}

export interface CommentaryWorkerOptions {
  prisma: PrismaClient;
  /** Legacy OpenAI-compatible LLM client (used when provider=openai-compatible). */
  llm?: LlmClient | null;
  /** Preferred Gemini Live multi-session commentary pool (used when provider=gemini-live). */
  livePool?: GeminiLiveSessionPool | null;
  pollIntervalMs?: number;
  batchSize?: number;
  retryBaseMs?: number;
  maxRetryBackoffMs?: number;
  /** Maximum fallback exponential backoff on HTTP 429 without Retry-After (default: 5 min). */
  maxRateLimitBackoffMs?: number;
  /** Maximum buffered out-of-order completions per match:cycle before pausing new dispatches. */
  maxOrderedBufferSize?: number;
  /**
   * Consecutive failures on an earlier sequence before newer buffered commentary
   * is released in ascending order so a single rejected ball cannot permanently
   * stall the live match feed (default: 2).
   */
  maxOrderWaitFailures?: number;
  /**
   * Maximum age (ms) a buffered delivery waits behind a missing/failing earlier
   * sequence before flushing in ascending order (default: 15_000ms).
   */
  orderStallTimeoutMs?: number;
  /** Maximum time (ms) to wait for a batch commentary DB flush before timing out (default: 15_000ms). */
  persistTimeoutMs?: number;
  /** Optional idle guard; when returning false, ticks are skipped and Live pool pauses cleanly. */
  shouldPoll?: () => boolean;
  onCommentarySaved?: (result: SaveCommentaryResult) => void;
  onError?: (error: unknown, ball?: BallEvent) => void;
}

export interface CommentaryTickStats {
  inspected: number;
  generated: number;
  skippedDuplicate: number;
  failed: number;
  backoffSkipped: number;
  rateLimitPaused?: boolean;
}

export interface CommentaryMetricsSnapshot {
  status: "idle" | "healthy" | "catching_up" | "overloaded" | "rate_limited";
  queueDepth: number;
  oldestPendingSeq: number | null;
  oldestPendingAgeMs: number | null;
  newestSimulatorSeq: number | null;
  newestCommentarySeq: number | null;
  backlogLagSeqs: number | null;
  backlogTrend: "empty" | "draining" | "stable" | "growing";
  commentaryPerMin: number;
  simulatorPerMin: number;
  inFlightCount: number;
  bufferedCount: number;
  activeBackoffCount: number;
  avgQueueWaitMs: number | null;
  avgGenerationMs: number | null;
  p95GenerationMs: number | null;
  avgProviderGenCompleteMs: number | null;
  avgValidationMs: number | null;
  avgPersistMs: number | null;
  avgEndToEndMs: number | null;
  totalGenerated: number;
  totalSaved: number;
  totalFailed: number;
  totalRetries: number;
  totalRateLimitHits: number;
  totalDuplicatesSkipped: number;
  validationFailuresByReason: Record<string, number>;
  pool?: LivePoolMetrics;
}

interface BufferedCommentaryEntry {
  ball: BallEvent;
  text: string;
  bufferedAtMs: number;
  flushFailures: number;
}

interface CachedMatchContext {
  ctx: CommentaryMatchContext;
  fetchedAtMs: number;
}

function pushSample(arr: number[], value: number): void {
  arr.push(value);
  if (arr.length > MAX_TIMING_SAMPLES) {
    arr.shift();
  }
}

function average(arr: number[]): number | null {
  if (arr.length === 0) return null;
  let sum = 0;
  for (const v of arr) sum += v;
  return Math.round(sum / arr.length);
}

function percentile95(arr: number[]): number | null {
  if (arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx]!);
}

function extractValidationFailureReason(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/Gemini Live commentary rejected \(([^)]+)\)/);
  return match ? match[1]! : null;
}

function trimWindow(timestamps: number[], nowMs: number): void {
  const cutoff = nowMs - METRICS_WINDOW_MS;
  while (timestamps.length > 0 && timestamps[0]! < cutoff) {
    timestamps.shift();
  }
}

function computeRatePerMin(timestamps: number[], nowMs: number, startedAtMs: number): number {
  trimWindow(timestamps, nowMs);
  if (timestamps.length === 0) return 0;
  const elapsedMs = Math.max(10_000, Math.min(METRICS_WINDOW_MS, nowMs - startedAtMs));
  return Math.round((timestamps.length * 60_000 * 10) / elapsedMs) / 10;
}

/**
 * Asynchronous background worker generating 1-line AI commentary for persisted balls.
 * - Uses a continuous non-blocking multi-session pipeline for Gemini Live so one
 *   slow/rejected/rotating slot never blocks sibling sessions or DB flushes.
 * - Batches contiguous ordered persistence in a single atomic transaction
 *   (`WHERE commentary IS NULL`) to minimize database round-trips while keeping
 *   strict ascending `seq` ordering and duplicate prevention.
 * - Exposes concise rolling throughput, latency, validation, and backlog metrics.
 */
export class CommentaryWorker {
  private readonly prisma: PrismaClient;
  private readonly llm: LlmClient | null;
  private readonly livePool: GeminiLiveSessionPool | null;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly retryBaseMs: number;
  private readonly maxRetryBackoffMs: number;
  private readonly maxRateLimitBackoffMs: number;
  private readonly maxOrderedBufferSize: number;
  private readonly maxOrderWaitFailures: number;
  private readonly orderStallTimeoutMs: number;
  private readonly persistTimeoutMs: number;
  private readonly maxRetryAfterMs = 60 * 60 * 1000;
  private readonly shouldPoll?: () => boolean;
  private readonly onCommentarySaved?: (result: SaveCommentaryResult) => void;
  private readonly onError?: (error: unknown, ball?: BallEvent) => void;

  private readonly retryState = new Map<string, { failures: number; nextAt: number }>();
  private readonly inFlightBallIds = new Set<string>();
  private readonly activeLiveTasks = new Map<string, Promise<void>>();
  private readonly flushingBallIds = new Set<string>();
  private readonly recentlySavedBallIds = new Set<string>();
  private readonly matchContextCache = new Map<string, CachedMatchContext>();
  /**
   * Bounded per-match:cycle buffer ensuring concurrent Live completions are
   * persisted and emitted to the outbox strictly in ascending `seq` order.
   * Buffered entries remain `commentary IS NULL` in PostgreSQL until flushed,
   * so crashes/restarts safely recover them.
   * If an earlier delivery repeatedly fails (>= maxOrderWaitFailures) or stalls
   * (>= orderStallTimeoutMs), newer buffered deliveries are released in ascending
   * order so one rejected ball can never freeze the entire live match feed.
   */
  private readonly orderedBuffers = new Map<string, Map<number, BufferedCommentaryEntry>>();
  private latestPendingBalls: BallEvent[] = [];
  private globalCooldownUntilMs = 0;
  private globalRateLimitHits = 0;
  private lastTickHadPendingWork = false;
  private flushBackoffUntilMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<CommentaryTickStats> | null = null;
  private flushPromise: Promise<void> | null = null;
  private flushQueued = false;
  private pumpInProgress = false;
  private pumpQueued = false;
  private running = false;
  private ticking = false;
  private idlePaused = false;

  // Structured observability state (rolling 60s windows + bounded timing arrays).
  private readonly startedAtMs = Date.now();
  private readonly savedTimestamps: number[] = [];
  private readonly simulatorTimestamps: number[] = [];
  private readonly queueWaitSamples: number[] = [];
  private readonly generationSamples: number[] = [];
  private readonly providerGenCompleteSamples: number[] = [];
  private readonly validationSamples: number[] = [];
  private readonly persistSamples: number[] = [];
  private readonly endToEndSamples: number[] = [];
  private readonly backlogHistory: Array<{ atMs: number; depth: number }> = [];
  private readonly validationFailuresByReason = new Map<string, number>();
  private lastBacklogSnapshotAtMs = 0;
  private queueDepth = 0;
  private oldestPendingSeq: number | null = null;
  private oldestPendingAtMs: number | null = null;
  private newestSimulatorSeq: number | null = null;
  private newestCommentarySeq: number | null = null;
  private totalGenerated = 0;
  private totalSaved = 0;
  private totalFailed = 0;
  private totalRetries = 0;
  private totalRateLimitHits = 0;
  private totalDuplicatesSkipped = 0;

  constructor(options: CommentaryWorkerOptions) {
    this.prisma = options.prisma;
    this.llm = options.llm ?? null;
    this.livePool = options.livePool ?? null;
    if (!this.llm && !this.livePool) {
      throw new Error("CommentaryWorker requires either livePool or llm");
    }
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.batchSize = options.batchSize ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 2000;
    this.maxRetryBackoffMs = options.maxRetryBackoffMs ?? 60_000;
    this.maxRateLimitBackoffMs = options.maxRateLimitBackoffMs ?? 300_000;
    this.maxOrderedBufferSize = Math.max(
      this.livePool ? this.livePool.poolSize : 1,
      options.maxOrderedBufferSize ?? (this.livePool ? this.livePool.poolSize * 4 : 12),
    );
    this.maxOrderWaitFailures = Math.max(1, options.maxOrderWaitFailures ?? 2);
    this.orderStallTimeoutMs = Math.max(1, options.orderStallTimeoutMs ?? 15_000);
    this.persistTimeoutMs = Math.max(100, options.persistTimeoutMs ?? 15_000);
    this.shouldPoll = options.shouldPoll;
    this.onCommentarySaved = options.onCommentarySaved;
    this.onError = options.onError;
  }

  /**
   * Records an incoming simulator delivery for accurate throughput telemetry.
   * When given a full `BallEvent` in Live mode and the pipeline is caught up,
   * incrementally extends the cached context and dispatches immediately with
   * zero pre-dispatch DB round-trips.
   */
  recordSimulatorBall(seqOrBall: number | BallEvent, atMs = Date.now()): void {
    const seq = typeof seqOrBall === "number" ? seqOrBall : seqOrBall.seq;
    this.simulatorTimestamps.push(atMs);
    trimWindow(this.simulatorTimestamps, atMs);
    if (this.newestSimulatorSeq === null || seq > this.newestSimulatorSeq) {
      this.newestSimulatorSeq = seq;
    }
    if (typeof seqOrBall !== "number") {
      this.tryFastDispatchBall(seqOrBall, atMs);
    }
  }

  private tryFastDispatchBall(ball: BallEvent, nowMs: number): void {
    if (!this.running || this.idlePaused || !this.livePool) return;
    if (nowMs < this.globalCooldownUntilMs) return;
    if (this.activeLiveTasks.size >= this.livePool.poolSize) return;
    if (this.retryState.size > 0) return;
    if (
      this.activeLiveTasks.has(ball.id) ||
      this.inFlightBallIds.has(ball.id) ||
      this.flushingBallIds.has(ball.id) ||
      this.recentlySavedBallIds.has(ball.id)
    ) {
      return;
    }
    const matchKey = `${ball.matchId}:${ball.cycle}`;
    const existingBuf = this.orderedBuffers.get(matchKey);
    if (existingBuf?.has(ball.seq)) return;
    if (existingBuf && existingBuf.size >= this.maxOrderedBufferSize) return;

    const cached = this.matchContextCache.get(ball.matchId);
    if (!cached || nowMs - cached.fetchedAtMs >= CONTEXT_CACHE_TTL_MS) return;
    if (!extendCommentaryMatchContext(cached.ctx, ball)) return;

    // Ensure no older unassigned ball exists locally before bypassing the DB scan.
    for (const existing of this.latestPendingBalls) {
      if (existing.matchId === ball.matchId && existing.cycle === ball.cycle && existing.seq < ball.seq) {
        const handled =
          this.inFlightBallIds.has(existing.id) ||
          this.flushingBallIds.has(existing.id) ||
          this.recentlySavedBallIds.has(existing.id) ||
          Boolean(this.orderedBuffers.get(matchKey)?.has(existing.seq));
        if (!handled) return;
      }
    }

    if (!this.latestPendingBalls.some((b) => b.id === ball.id)) {
      this.latestPendingBalls = [...this.latestPendingBalls, ball].sort((a, b) =>
        a.matchId === b.matchId ? a.seq - b.seq : a.matchId.localeCompare(b.matchId),
      );
    }
    this.queueDepth += 1;
    if (this.oldestPendingSeq === null) {
      this.oldestPendingSeq = ball.seq;
      this.oldestPendingAtMs = Date.parse(ball.timestamp);
    }

    let rateLimited = false;
    const task = this.executeLiveBall(
      ball,
      0,
      matchKey,
      cached.ctx,
      nowMs,
      {
        isRateLimited: () => rateLimited,
        markRateLimited: () => {
          rateLimited = true;
        },
      },
    ).finally(() => {
      this.activeLiveTasks.delete(ball.id);
      if (this.running && !this.idlePaused) {
        this.scheduleFlush();
        this.schedulePump();
      }
    });
    this.activeLiveTasks.set(ball.id, task);
  }

  /** Returns a concise, secret-free metrics snapshot for `/api/health/details` and logs. */
  get metrics(): CommentaryMetricsSnapshot {
    const nowMs = Date.now();
    let bufferedCount = 0;
    for (const buf of this.orderedBuffers.values()) {
      bufferedCount += buf.size;
    }
    let activeBackoffCount = 0;
    for (const retry of this.retryState.values()) {
      if (retry.nextAt > nowMs) activeBackoffCount += 1;
    }

    const backlogLagSeqs =
      this.newestSimulatorSeq !== null && this.newestCommentarySeq !== null
        ? Math.max(0, this.newestSimulatorSeq - this.newestCommentarySeq)
        : null;
    const oldestPendingAgeMs =
      this.oldestPendingAtMs !== null ? Math.max(0, nowMs - this.oldestPendingAtMs) : null;

    const backlogTrend = this.computeBacklogTrend();
    const status: CommentaryMetricsSnapshot["status"] =
      nowMs < this.globalCooldownUntilMs
        ? "rate_limited"
        : this.idlePaused
          ? "idle"
          : this.queueDepth === 0
            ? "healthy"
            : this.queueDepth >= 10 && backlogTrend === "growing"
              ? "overloaded"
              : "catching_up";

    const validationReasons: Record<string, number> = {};
    for (const [reason, count] of this.validationFailuresByReason) {
      validationReasons[reason] = count;
    }

    return {
      status,
      queueDepth: this.queueDepth,
      oldestPendingSeq: this.oldestPendingSeq,
      oldestPendingAgeMs,
      newestSimulatorSeq: this.newestSimulatorSeq,
      newestCommentarySeq: this.newestCommentarySeq,
      backlogLagSeqs,
      backlogTrend,
      commentaryPerMin: computeRatePerMin(this.savedTimestamps, nowMs, this.startedAtMs),
      simulatorPerMin: computeRatePerMin(this.simulatorTimestamps, nowMs, this.startedAtMs),
      inFlightCount: this.inFlightBallIds.size,
      bufferedCount,
      activeBackoffCount,
      avgQueueWaitMs: average(this.queueWaitSamples),
      avgGenerationMs: average(this.generationSamples),
      p95GenerationMs: percentile95(this.generationSamples),
      avgProviderGenCompleteMs: average(this.providerGenCompleteSamples),
      avgValidationMs: average(this.validationSamples),
      avgPersistMs: average(this.persistSamples),
      avgEndToEndMs: average(this.endToEndSamples),
      totalGenerated: this.totalGenerated,
      totalSaved: this.totalSaved,
      totalFailed: this.totalFailed,
      totalRetries: this.totalRetries,
      totalRateLimitHits: this.totalRateLimitHits,
      totalDuplicatesSkipped: this.totalDuplicatesSkipped,
      validationFailuresByReason: validationReasons,
      ...(this.livePool ? { pool: this.livePool.metrics } : {}),
    };
  }

  private computeBacklogTrend(): CommentaryMetricsSnapshot["backlogTrend"] {
    if (this.queueDepth === 0) return "empty";
    if (this.backlogHistory.length < 2) return "stable";
    const oldest = this.backlogHistory[0]!;
    const newest = this.backlogHistory[this.backlogHistory.length - 1]!;
    if (newest.atMs - oldest.atMs < 10_000) return "stable";
    const delta = newest.depth - oldest.depth;
    if (delta <= -2) return "draining";
    if (delta >= 2) return "growing";
    return "stable";
  }

  private rememberSavedBallId(id: string): void {
    this.recentlySavedBallIds.add(id);
    if (this.recentlySavedBallIds.size > MAX_RECENT_SAVED_IDS) {
      const oldest = this.recentlySavedBallIds.values().next().value;
      if (oldest !== undefined) {
        this.recentlySavedBallIds.delete(oldest);
      }
    }
  }

  private recordSavedResult(saved: SaveCommentaryResult, nowMs: number): void {
    this.totalSaved += 1;
    this.savedTimestamps.push(nowMs);
    trimWindow(this.savedTimestamps, nowMs);
    if (this.newestCommentarySeq === null || saved.seq > this.newestCommentarySeq) {
      this.newestCommentarySeq = saved.seq;
    }
    this.onCommentarySaved?.(saved);
  }

  private recordBacklogSample(depth: number, nowMs: number): void {
    this.backlogHistory.push({ atMs: nowMs, depth });
    const cutoff = nowMs - METRICS_WINDOW_MS;
    while (this.backlogHistory.length > 0 && this.backlogHistory[0]!.atMs < cutoff) {
      this.backlogHistory.shift();
    }
    if (this.backlogHistory.length > 20) {
      this.backlogHistory.shift();
    }
  }

  private async refreshBacklogSnapshotIfNeeded(nowMs: number, force = false): Promise<void> {
    if (!force && nowMs - this.lastBacklogSnapshotAtMs < BACKLOG_SNAPSHOT_INTERVAL_MS) {
      return;
    }
    this.lastBacklogSnapshotAtMs = nowMs;
    try {
      const snap = await getCommentaryBacklogSnapshot(this.prisma);
      this.queueDepth = snap.queueDepth;
      this.oldestPendingSeq = snap.oldestPendingSeq;
      this.oldestPendingAtMs = snap.oldestPendingAtMs;
      if (
        snap.newestSimulatorSeq !== null &&
        (this.newestSimulatorSeq === null || snap.newestSimulatorSeq > this.newestSimulatorSeq)
      ) {
        this.newestSimulatorSeq = snap.newestSimulatorSeq;
      }
      if (
        snap.newestCommentarySeq !== null &&
        (this.newestCommentarySeq === null || snap.newestCommentarySeq > this.newestCommentarySeq)
      ) {
        this.newestCommentarySeq = snap.newestCommentarySeq;
      }
      this.recordBacklogSample(snap.queueDepth, nowMs);
    } catch {
      // Telemetry failures must never disrupt commentary generation.
    }
  }

  private async getMatchContextCached(
    matchId: string,
    requiredBallIds: string[],
    nowMs: number,
  ): Promise<CommentaryMatchContext | null> {
    const cached = this.matchContextCache.get(matchId);
    const allPresent =
      cached !== undefined && requiredBallIds.every((id) => cached.ctx.ballFacts.has(id));
    if (cached && allPresent && nowMs - cached.fetchedAtMs < CONTEXT_CACHE_TTL_MS) {
      return cached.ctx;
    }
    const fresh = await buildCommentaryMatchContext(this.prisma, matchId);
    if (fresh) {
      this.matchContextCache.set(matchId, { ctx: fresh, fetchedAtMs: nowMs });
    }
    return fresh;
  }

  private applyRateLimitCooldown(nowMs: number, err: LlmProviderError): void {
    this.globalRateLimitHits += 1;
    this.totalRateLimitHits += 1;
    const cooldownMs =
      err.retryAfterSeconds !== undefined && err.retryAfterSeconds > 0
        ? Math.min(err.retryAfterSeconds * 1000, this.maxRetryAfterMs)
        : Math.min(
            this.maxRateLimitBackoffMs,
            this.retryBaseMs * Math.pow(2, this.globalRateLimitHits - 1),
          );
    this.globalCooldownUntilMs = Math.max(this.globalCooldownUntilMs, nowMs + cooldownMs);
  }

  private recordBallFailure(
    ball: BallEvent,
    nowMs: number,
    prevFailures: number,
    err: unknown,
  ): void {
    const nextFailures = prevFailures + 1;
    const delay = Math.min(
      this.maxRetryBackoffMs,
      this.retryBaseMs * Math.pow(2, nextFailures - 1),
    );
    this.retryState.set(ball.id, {
      failures: nextFailures,
      nextAt: nowMs + delay,
    });
    const reason = extractValidationFailureReason(err);
    if (reason) {
      this.validationFailuresByReason.set(
        reason,
        (this.validationFailuresByReason.get(reason) ?? 0) + 1,
      );
    }
    this.onError?.(err, ball);
  }

  private getOrderedBuffer(matchKey: string): Map<number, BufferedCommentaryEntry> {
    let buf = this.orderedBuffers.get(matchKey);
    if (!buf) {
      buf = new Map();
      this.orderedBuffers.set(matchKey, buf);
    }
    return buf;
  }

  private getLiveQueryLimit(): number {
    if (!this.livePool) return this.batchSize;
    return Math.min(
      50,
      Math.max(this.batchSize, this.livePool.poolSize * 4, this.maxOrderedBufferSize),
    );
  }

  private groupBallsByMatchCycle(balls: BallEvent[]): Map<string, BallEvent[]> {
    const map = new Map<string, BallEvent[]>();
    for (const ball of balls) {
      const key = `${ball.matchId}:${ball.cycle}`;
      const list = map.get(key);
      if (list) list.push(ball);
      else map.set(key, [ball]);
    }
    return map;
  }

  private pruneStaleCycleBuffers(balls: BallEvent[], ballsByMatchCycle: Map<string, BallEvent[]>): void {
    const activeMatchIds = new Set(balls.map((b) => b.matchId));
    for (const key of Array.from(this.orderedBuffers.keys())) {
      const sep = key.lastIndexOf(":");
      const mId = sep >= 0 ? key.slice(0, sep) : key;
      if (activeMatchIds.has(mId) && !ballsByMatchCycle.has(key)) {
        this.orderedBuffers.delete(key);
      }
    }
  }

  /**
   * Flushes the contiguous ready prefix of `orderedBuffers[matchKey]` in a
   * single atomic database transaction. Only bypasses a missing earlier `seq`
   * once it hits `maxOrderWaitFailures` or `orderStallTimeoutMs`.
   */
  private async flushOrderedBuffer(
    matchKey: string,
    pendingBallsAsc: BallEvent[],
    nowMs: number,
    stats?: CommentaryTickStats,
  ): Promise<Set<string>> {
    const flushedIds = new Set<string>();
    const buf = this.orderedBuffers.get(matchKey);
    if (!buf || buf.size === 0) return flushedIds;
    if (nowMs < this.flushBackoffUntilMs) return flushedIds;

    const batch: BufferedCommentaryEntry[] = [];
    for (const ball of pendingBallsAsc) {
      const entry = buf.get(ball.seq);
      if (!entry) {
        const failures = this.retryState.get(ball.id)?.failures ?? 0;
        const oldestBufferedAt = Array.from(buf.values()).reduce(
          (min, item) => (item.bufferedAtMs < min ? item.bufferedAtMs : min),
          Number.POSITIVE_INFINITY,
        );
        const stalledTooLong =
          failures >= this.maxOrderWaitFailures ||
          nowMs - oldestBufferedAt >= this.orderStallTimeoutMs;
        if (!stalledTooLong) {
          break;
        }
        continue;
      }
      if (this.flushingBallIds.has(entry.ball.id)) {
        break;
      }
      batch.push(entry);
    }

    if (batch.length === 0) return flushedIds;

    for (const entry of batch) {
      this.flushingBallIds.add(entry.ball.id);
    }
    const persistStartMs = Date.now();
    let persistTimer: NodeJS.Timeout | undefined;
    try {
      const savedRows = await Promise.race([
        saveBallCommentaries(
          this.prisma,
          batch.map((entry) => ({ ballId: entry.ball.id, commentary: entry.text })),
        ),
        new Promise<never>((_, reject) => {
          persistTimer = setTimeout(() => {
            reject(
              new Error(`Commentary persistence timed out after ${this.persistTimeoutMs}ms`),
            );
          }, this.persistTimeoutMs);
        }),
      ]);
      const persistElapsedMs = Math.max(0, Date.now() - persistStartMs);
      pushSample(this.persistSamples, persistElapsedMs);

      const savedBySeq = new Map(savedRows.map((row) => [row.seq, row]));
      for (const entry of batch) {
        buf.delete(entry.ball.seq);
        this.retryState.delete(entry.ball.id);
        this.rememberSavedBallId(entry.ball.id);
        flushedIds.add(entry.ball.id);
        const saved = savedBySeq.get(entry.ball.seq);
        if (saved) {
          const ballCreatedMs = Date.parse(entry.ball.timestamp);
          if (Number.isFinite(ballCreatedMs)) {
            pushSample(this.endToEndSamples, Math.max(0, Date.now() - ballCreatedMs));
          }
          if (stats) stats.generated += 1;
          this.recordSavedResult(saved, Date.now());
        } else {
          this.totalDuplicatesSkipped += 1;
          if (stats) stats.skippedDuplicate += 1;
        }
      }
      this.flushBackoffUntilMs = 0;
      if (this.queueDepth > 0 && savedRows.length > 0) {
        this.queueDepth = Math.max(0, this.queueDepth - savedRows.length);
      }
    } catch (err) {
      // Keep valid generated entries buffered across transient DB blips to avoid
      // burning duplicate Gemini Live calls; drop only after repeated DB failures.
      this.flushBackoffUntilMs = nowMs + 1000;
      for (const entry of batch) {
        entry.flushFailures += 1;
        if (entry.flushFailures >= MAX_FLUSH_FAILURES_BEFORE_DROP) {
          buf.delete(entry.ball.seq);
          this.totalFailed += 1;
          if (stats) stats.failed += 1;
          this.recordBallFailure(
            entry.ball,
            nowMs,
            this.retryState.get(entry.ball.id)?.failures ?? 0,
            err,
          );
        } else {
          this.onError?.(err, entry.ball);
        }
      }
    } finally {
      if (persistTimer) {
        clearTimeout(persistTimer);
      }
      for (const entry of batch) {
        this.flushingBallIds.delete(entry.ball.id);
      }
    }

    if (buf.size === 0) {
      this.orderedBuffers.delete(matchKey);
    }
    return flushedIds;
  }

  private scheduleFlush(): void {
    if (!this.running || this.idlePaused) return;
    if (this.flushPromise) {
      this.flushQueued = true;
      return;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        do {
          this.flushQueued = false;
          if (!this.running || this.idlePaused) break;
          const nowMs = Date.now();
          const grouped = this.groupBallsByMatchCycle(this.latestPendingBalls);
          for (const [matchKey, matchBalls] of grouped) {
            const pendingBallsAsc = [...matchBalls].sort((a, b) => a.seq - b.seq);
            await this.flushOrderedBuffer(matchKey, pendingBallsAsc, nowMs);
          }
        } while (this.flushQueued && this.running && !this.idlePaused);
      } finally {
        if (this.flushPromise === task) {
          this.flushPromise = null;
        }
        if (this.running && !this.idlePaused && this.lastTickHadPendingWork) {
          this.schedulePump();
        }
      }
    })();
    this.flushPromise = task;
  }

  private selectReadyBalls(
    balls: BallEvent[],
    ballsByMatchCycle: Map<string, BallEvent[]>,
    flushedBallIds: Set<string>,
    maxCount: number,
    nowMs: number,
    stats?: CommentaryTickStats,
  ): Array<{ ball: BallEvent; prevFailures: number; matchKey: string }> {
    const ready: Array<{ ball: BallEvent; prevFailures: number; matchKey: string }> = [];
    if (maxCount <= 0) return ready;

    for (const ball of balls) {
      const matchKey = `${ball.matchId}:${ball.cycle}`;
      const buf = this.orderedBuffers.get(matchKey);
      if (this.inFlightBallIds.has(ball.id)) continue;
      if (this.flushingBallIds.has(ball.id)) continue;
      if (this.recentlySavedBallIds.has(ball.id)) continue;
      if (flushedBallIds.has(ball.id)) continue;
      if (buf?.has(ball.seq)) continue;
      const retry = this.retryState.get(ball.id);
      if (retry && retry.nextAt > nowMs) {
        if (stats) stats.backoffSkipped += 1;
        continue;
      }
      // Enforce bounded ordered buffer per match: never dispatch beyond cap while an earlier gap persists.
      const matchBalls = ballsByMatchCycle.get(matchKey) ?? [];
      const earliestPendingSeq = matchBalls[0]?.seq ?? ball.seq;
      if (
        buf &&
        buf.size >= this.maxOrderedBufferSize &&
        ball.seq > earliestPendingSeq
      ) {
        continue;
      }
      ready.push({ ball, prevFailures: retry?.failures ?? 0, matchKey });
      if (ready.length >= maxCount) break;
    }

    return ready;
  }

  private async executeLiveBall(
    ball: BallEvent,
    prevFailures: number,
    matchKey: string,
    ctx: CommentaryMatchContext | null,
    dispatchNowMs: number,
    options: { stats?: CommentaryTickStats; isRateLimited: () => boolean; markRateLimited: () => void },
  ): Promise<void> {
    const livePool = this.livePool!;
    this.inFlightBallIds.add(ball.id);
    if (prevFailures > 0) {
      this.totalRetries += 1;
    }
    try {
      const facts = ctx?.ballFacts.get(ball.id);
      const deliveryContext = buildGeminiLiveDeliveryContext(ball, facts);
      const correlation = {
        matchId: ball.matchId,
        seq: ball.seq,
        ballId: ball.id,
        cycle: ball.cycle,
      };

      const generated = await livePool.generate(
        correlation,
        deliveryContext,
        async () => {
          const refreshed = await this.getMatchContextCached(ball.matchId, [ball.id], Date.now());
          return refreshed?.summary ?? null;
        },
      );

      // Strictly verify correlation before buffering/persisting so a response can never attach to the wrong ball.
      if (
        generated.correlation.ballId !== ball.id ||
        generated.correlation.matchId !== ball.matchId ||
        generated.correlation.seq !== ball.seq ||
        generated.correlation.cycle !== ball.cycle
      ) {
        throw new Error(
          `Commentary correlation mismatch for ballId=${ball.id} seq=${ball.seq}`,
        );
      }

      this.totalGenerated += 1;
      pushSample(this.generationSamples, generated.latencyMs);
      if (generated.queueWaitMs !== undefined) {
        pushSample(this.queueWaitSamples, generated.queueWaitMs);
      }
      if (generated.generationCompleteMs !== null) {
        pushSample(this.providerGenCompleteSamples, generated.generationCompleteMs);
      }
      if (generated.validationMs !== undefined) {
        pushSample(this.validationSamples, generated.validationMs);
      }

      // Buffer completion for strict ascending `seq` persistence & outbox emission.
      this.getOrderedBuffer(matchKey).set(ball.seq, {
        ball,
        text: generated.text,
        bufferedAtMs: dispatchNowMs,
        flushFailures: 0,
      });
      this.retryState.delete(ball.id);
      if (!options.isRateLimited() && dispatchNowMs >= this.globalCooldownUntilMs) {
        this.globalRateLimitHits = 0;
        this.globalCooldownUntilMs = 0;
      }
    } catch (err) {
      if (
        err instanceof CommentaryPoolPausedError ||
        err instanceof CommentaryPoolBusyError
      ) {
        // Leave delivery untouched in DB for clean recovery once resumed/free.
        return;
      }
      this.totalFailed += 1;
      if (options.stats) options.stats.failed += 1;
      if (err instanceof LlmProviderError && err.statusCode === 429) {
        options.markRateLimited();
        this.applyRateLimitCooldown(dispatchNowMs, err);
        if (options.stats) options.stats.rateLimitPaused = true;
        this.onError?.(err, ball);
        return;
      }
      this.recordBallFailure(ball, dispatchNowMs, prevFailures, err);
    } finally {
      this.inFlightBallIds.delete(ball.id);
    }
  }

  private async runLiveBatch(
    balls: BallEvent[],
    nowMs: number,
    stats: CommentaryTickStats,
  ): Promise<void> {
    const ballsByMatchCycle = this.groupBallsByMatchCycle(balls);
    this.pruneStaleCycleBuffers(balls, ballsByMatchCycle);
    this.latestPendingBalls = balls;

    // Flush any previously buffered entries that are now unblocked in strict ascending order.
    const flushedBallIds = new Set<string>();
    for (const [matchKey, matchBalls] of ballsByMatchCycle) {
      const pendingBallsAsc = [...matchBalls].sort((a, b) => a.seq - b.seq);
      const flushed = await this.flushOrderedBuffer(matchKey, pendingBallsAsc, nowMs, stats);
      for (const id of flushed) flushedBallIds.add(id);
    }

    const readyBalls = this.selectReadyBalls(
      balls,
      ballsByMatchCycle,
      flushedBallIds,
      this.livePool!.poolSize,
      nowMs,
      stats,
    );

    this.lastTickHadPendingWork =
      balls.length > readyBalls.length && readyBalls.length > 0;

    if (readyBalls.length === 0) return;

    // Fetch authoritative grounded match context once per distinct match (cached briefly).
    const matchContexts = new Map<string, CommentaryMatchContext | null>();
    const byMatchIds = new Map<string, string[]>();
    for (const entry of readyBalls) {
      const list = byMatchIds.get(entry.ball.matchId);
      if (list) list.push(entry.ball.id);
      else byMatchIds.set(entry.ball.matchId, [entry.ball.id]);
    }
    await Promise.all(
      Array.from(byMatchIds.entries()).map(async ([matchId, ids]) => {
        const ctx = await this.getMatchContextCached(matchId, ids, nowMs);
        matchContexts.set(matchId, ctx);
      }),
    );

    let rateLimitedInTick = false;
    const tasks = readyBalls.map(({ ball, prevFailures, matchKey }) =>
      this.executeLiveBall(
        ball,
        prevFailures,
        matchKey,
        matchContexts.get(ball.matchId) ?? null,
        nowMs,
        {
          stats,
          isRateLimited: () => rateLimitedInTick,
          markRateLimited: () => {
            rateLimitedInTick = true;
          },
        },
      ),
    );

    await Promise.allSettled(tasks);

    // Flush completed results strictly in ascending `seq` order per match.
    for (const [matchKey, matchBalls] of ballsByMatchCycle) {
      const pendingBallsAsc = [...matchBalls].sort((a, b) => a.seq - b.seq);
      await this.flushOrderedBuffer(matchKey, pendingBallsAsc, nowMs, stats);
    }
  }

  /**
   * Continuous non-blocking pump for Live mode (`start()`): dispatches a new
   * ready delivery the instant ANY single pool session finishes, without waiting
   * for slower sibling sessions or Neon DB writes to finish.
   */
  private schedulePump(): void {
    if (!this.running || this.idlePaused || !this.livePool) return;
    if (Date.now() < this.globalCooldownUntilMs) return;
    if (this.pumpInProgress) {
      this.pumpQueued = true;
      return;
    }
    this.pumpInProgress = true;
    void this.pumpLivePool()
      .catch((err) => {
        this.onError?.(err);
      })
      .finally(() => {
        this.pumpInProgress = false;
        if (this.pumpQueued && this.running && !this.idlePaused) {
          this.pumpQueued = false;
          this.schedulePump();
        }
      });
  }

  private async pumpLivePool(): Promise<void> {
    const livePool = this.livePool!;
    const nowMs = Date.now();
    if (!this.running || this.idlePaused || nowMs < this.globalCooldownUntilMs) return;

    const availableSlots = livePool.poolSize - this.activeLiveTasks.size;
    if (availableSlots <= 0) {
      void this.refreshBacklogSnapshotIfNeeded(nowMs);
      return;
    }

    const balls = await listBallsNeedingCommentary(this.prisma, {
      limit: this.getLiveQueryLimit(),
    });
    if (!this.running || this.idlePaused) return;

    // Filter out IDs saved since query snapshot began to guarantee zero duplicates.
    const pendingBalls = balls.filter((b) => !this.recentlySavedBallIds.has(b.id));
    this.latestPendingBalls = pendingBalls;
    const ballsByMatchCycle = this.groupBallsByMatchCycle(pendingBalls);
    this.pruneStaleCycleBuffers(pendingBalls, ballsByMatchCycle);

    // Trigger non-blocking DB flush if any buffered completions are ready.
    let hasBuffered = false;
    for (const buf of this.orderedBuffers.values()) {
      if (buf.size > 0) {
        hasBuffered = true;
        break;
      }
    }
    if (hasBuffered) {
      this.scheduleFlush();
    }

    const readyBalls = this.selectReadyBalls(
      pendingBalls,
      ballsByMatchCycle,
      new Set<string>(),
      availableSlots,
      nowMs,
    );

    this.lastTickHadPendingWork =
      pendingBalls.length > readyBalls.length + this.activeLiveTasks.size;

    void this.refreshBacklogSnapshotIfNeeded(nowMs, pendingBalls.length === 0);

    if (readyBalls.length === 0) return;

    const matchContexts = new Map<string, CommentaryMatchContext | null>();
    const byMatchIds = new Map<string, string[]>();
    for (const entry of readyBalls) {
      const list = byMatchIds.get(entry.ball.matchId);
      if (list) list.push(entry.ball.id);
      else byMatchIds.set(entry.ball.matchId, [entry.ball.id]);
    }
    await Promise.all(
      Array.from(byMatchIds.entries()).map(async ([matchId, ids]) => {
        const ctx = await this.getMatchContextCached(matchId, ids, nowMs);
        matchContexts.set(matchId, ctx);
      }),
    );

    if (!this.running || this.idlePaused) return;

    let rateLimitedInWave = false;
    for (const { ball, prevFailures, matchKey } of readyBalls) {
      if (!this.running || this.idlePaused || Date.now() < this.globalCooldownUntilMs) break;
      if (this.activeLiveTasks.has(ball.id) || this.inFlightBallIds.has(ball.id)) continue;

      const task = this.executeLiveBall(
        ball,
        prevFailures,
        matchKey,
        matchContexts.get(ball.matchId) ?? null,
        Date.now(),
        {
          isRateLimited: () => rateLimitedInWave,
          markRateLimited: () => {
            rateLimitedInWave = true;
          },
        },
      ).finally(() => {
        this.activeLiveTasks.delete(ball.id);
        if (this.running && !this.idlePaused) {
          this.scheduleFlush();
          this.schedulePump();
        }
      });

      this.activeLiveTasks.set(ball.id, task);
    }
  }

  async tick(nowMs = Date.now()): Promise<CommentaryTickStats> {
    const stats: CommentaryTickStats = {
      inspected: 0,
      generated: 0,
      skippedDuplicate: 0,
      failed: 0,
      backoffSkipped: 0,
    };

    if (this.ticking) return stats;
    if (nowMs < this.globalCooldownUntilMs) {
      return { ...stats, rateLimitPaused: true };
    }
    this.ticking = true;

    try {
      const balls = await listBallsNeedingCommentary(this.prisma, {
        limit: this.getLiveQueryLimit(),
      });
      stats.inspected = balls.length;
      if (balls.length === 0) {
        this.lastTickHadPendingWork = false;
      }

      if (this.livePool) {
        await this.runLiveBatch(balls, nowMs, stats);
        return stats;
      }

      const llm = this.llm!;
      for (const ball of balls) {
        const retry = this.retryState.get(ball.id);
        if (retry && retry.nextAt > nowMs) {
          stats.backoffSkipped += 1;
          continue;
        }

        try {
          const deliveryJson = JSON.stringify(buildCommentaryDeliveryPayload(ball));
          const llmResult = await llm.complete({
            messages: [
              { role: "system", content: COMMENTARY_SYSTEM_PROMPT },
              { role: "user", content: `<delivery>${deliveryJson}</delivery>` },
            ],
            maxTokens: 90,
            temperature: 0.2,
            responseFormat: "text",
          });

          const line = normalizeCommentaryLine(llmResult.text);
          if (!line) {
            throw new Error("Commentary provider returned an empty line");
          }

          const savedRows = await saveBallCommentaries(this.prisma, [
            { ballId: ball.id, commentary: line },
          ]);

          this.retryState.delete(ball.id);
          this.globalRateLimitHits = 0;
          this.globalCooldownUntilMs = 0;
          const saved = savedRows[0];
          if (saved) {
            stats.generated += 1;
            this.recordSavedResult(saved, Date.now());
          } else {
            this.totalDuplicatesSkipped += 1;
            stats.skippedDuplicate += 1;
          }
        } catch (err) {
          this.totalFailed += 1;
          stats.failed += 1;
          if (err instanceof LlmProviderError && err.statusCode === 429) {
            this.applyRateLimitCooldown(nowMs, err);
            stats.rateLimitPaused = true;
            this.onError?.(err, ball);
            // Stop remaining items in this batch immediately to avoid amplifying 429s.
            break;
          }
          this.recordBallFailure(ball, nowMs, retry?.failures ?? 0, err);
        }
      }
    } catch (err) {
      this.onError?.(err);
    } finally {
      this.ticking = false;
    }

    return stats;
  }

  private runTick(): Promise<CommentaryTickStats> {
    const promise = this.tick();
    this.activeTick = promise;
    void promise.finally(() => {
      if (this.activeTick === promise) {
        this.activeTick = null;
      }
    });
    return promise;
  }

  /**
   * Pauses commentary polling and cleanly closes idle Gemini Live sessions
   * when the simulator enters its 5-minute idle pause.
   */
  async pauseForIdle(): Promise<void> {
    if (this.idlePaused) return;
    this.idlePaused = true;
    if (this.livePool) {
      await this.livePool.pauseForIdle().catch(() => undefined);
    }
    // Discard uncommitted in-memory ordered completions so DB recovery replays in strict order.
    this.orderedBuffers.clear();
    this.recentlySavedBallIds.clear();
    this.matchContextCache.clear();
    this.latestPendingBalls = [];
  }

  /**
   * Re-enables commentary polling after an idle pause. Sessions are opened
   * lazily and seeded with fresh authoritative match state.
   */
  resume(): void {
    if (!this.idlePaused) return;
    this.idlePaused = false;
    this.livePool?.resume();
  }

  nudge(): void {
    if (!this.running) return;
    if (this.idlePaused) {
      this.resume();
    }
    if (Date.now() < this.globalCooldownUntilMs) return;
    if (this.livePool) {
      this.schedulePump();
      return;
    }
    if (this.ticking) return;
    void this.runTick();
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const runOrSkip = () => {
      if (!this.running) return;
      if (this.shouldPoll && !this.shouldPoll()) {
        if (!this.idlePaused) {
          void this.pauseForIdle().finally(scheduleNext);
        } else {
          scheduleNext();
        }
        return;
      }
      if (this.idlePaused) {
        this.resume();
      }
      if (this.livePool) {
        this.schedulePump();
        scheduleNext();
        return;
      }
      void this.runTick().finally(scheduleNext);
    };

    const scheduleNext = () => {
      if (!this.running) return;
      const delayMs =
        this.livePool &&
        this.lastTickHadPendingWork &&
        Date.now() >= this.globalCooldownUntilMs
          ? Math.min(this.pollIntervalMs, 250)
          : this.pollIntervalMs;
      this.timer = setTimeout(runOrSkip, delayMs);
    };

    runOrSkip();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.livePool?.close().catch(() => undefined);
    if (this.activeTick) {
      await this.activeTick.catch(() => undefined);
      this.activeTick = null;
    }
    if (this.activeLiveTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeLiveTasks.values()));
      this.activeLiveTasks.clear();
    }
    if (this.flushPromise) {
      await this.flushPromise.catch(() => undefined);
      this.flushPromise = null;
    }
    this.inFlightBallIds.clear();
    this.flushingBallIds.clear();
    this.orderedBuffers.clear();
    this.recentlySavedBallIds.clear();
    this.matchContextCache.clear();
    this.latestPendingBalls = [];
    this.retryState.clear();
    this.globalCooldownUntilMs = 0;
    this.globalRateLimitHits = 0;
    this.idlePaused = false;
  }
}
