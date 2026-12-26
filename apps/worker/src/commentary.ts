import {
  buildCommentaryMatchContext,
  listBallsNeedingCommentary,
  saveBallCommentary,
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
} from "./geminiLiveCommentary.js";

const COMMENTARY_SYSTEM_PROMPT = [
  "You are a concise cricket commentator.",
  "Write EXACTLY ONE short sentence describing the single delivery inside <delivery> JSON.",
  "Use ONLY the fields present in <delivery>.",
  "NEVER invent match totals, team scores, partnerships, milestones, player history, venues, weather, or events not in the JSON.",
  "Respond with plain text only — one sentence, no quotes, no markdown, no bullets.",
].join(" ");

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

/**
 * Asynchronous background worker generating 1-line AI commentary for persisted balls.
 * - Completely off the critical ball persistence / simulator / WebSocket delivery path.
 * - Deduplicates via conditional DB update (`WHERE commentary IS NULL`).
 * - Applies per-ball exponential backoff on temporary provider failures.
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
  private readonly maxRetryAfterMs = 60 * 60 * 1000;
  private readonly shouldPoll?: () => boolean;
  private readonly onCommentarySaved?: (result: SaveCommentaryResult) => void;
  private readonly onError?: (error: unknown, ball?: BallEvent) => void;

  private readonly retryState = new Map<string, { failures: number; nextAt: number }>();
  private readonly inFlightBallIds = new Set<string>();
  /**
   * Bounded per-match:cycle buffer ensuring concurrent Live completions are
   * persisted and emitted to the outbox strictly in ascending `seq` order.
   * Buffered entries remain `commentary IS NULL` in PostgreSQL until flushed,
   * so crashes/restarts safely recover them.
   * If an earlier delivery repeatedly fails (>= maxOrderWaitFailures) or stalls
   * (>= orderStallTimeoutMs), newer buffered deliveries are released in ascending
   * order so one rejected ball can never freeze the entire live match feed.
   */
  private readonly orderedBuffers = new Map<
    string,
    Map<number, { ball: BallEvent; text: string; bufferedAtMs: number }>
  >();
  private globalCooldownUntilMs = 0;
  private globalRateLimitHits = 0;
  private lastTickHadPendingWork = false;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<CommentaryTickStats> | null = null;
  private running = false;
  private ticking = false;
  private idlePaused = false;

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
    this.shouldPoll = options.shouldPoll;
    this.onCommentarySaved = options.onCommentarySaved;
    this.onError = options.onError;
  }

  private applyRateLimitCooldown(nowMs: number, err: LlmProviderError): void {
    this.globalRateLimitHits += 1;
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
    this.onError?.(err, ball);
  }

  private getOrderedBuffer(
    matchKey: string,
  ): Map<number, { ball: BallEvent; text: string; bufferedAtMs: number }> {
    let buf = this.orderedBuffers.get(matchKey);
    if (!buf) {
      buf = new Map();
      this.orderedBuffers.set(matchKey, buf);
    }
    return buf;
  }

  private async flushOrderedBuffer(
    matchKey: string,
    pendingBallsAsc: BallEvent[],
    nowMs: number,
    stats: CommentaryTickStats,
  ): Promise<Set<string>> {
    const flushedIds = new Set<string>();
    const buf = this.orderedBuffers.get(matchKey);
    if (!buf || buf.size === 0) return flushedIds;

    // Persist strictly in ascending sequence order starting at the earliest still-pending ball.
    // Only bypass a missing earlier seq if it has repeatedly failed (>= maxOrderWaitFailures)
    // or buffered entries have waited >= orderStallTimeoutMs — preventing permanent head-of-line blockage.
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
      try {
        const saved = await saveBallCommentary(this.prisma, {
          ballId: entry.ball.id,
          commentary: entry.text,
        });
        buf.delete(ball.seq);
        this.retryState.delete(entry.ball.id);
        flushedIds.add(entry.ball.id);
        if (saved) {
          stats.generated += 1;
          this.onCommentarySaved?.(saved);
        } else {
          stats.skippedDuplicate += 1;
        }
      } catch (err) {
        buf.delete(ball.seq);
        stats.failed += 1;
        this.recordBallFailure(
          entry.ball,
          nowMs,
          this.retryState.get(entry.ball.id)?.failures ?? 0,
          err,
        );
        break;
      }
    }

    if (buf.size === 0) {
      this.orderedBuffers.delete(matchKey);
    }
    return flushedIds;
  }

  private async runLiveBatch(
    balls: BallEvent[],
    nowMs: number,
    stats: CommentaryTickStats,
  ): Promise<void> {
    const livePool = this.livePool!;
    const ballsByMatchCycle = new Map<string, BallEvent[]>();
    for (const ball of balls) {
      const key = `${ball.matchId}:${ball.cycle}`;
      const list = ballsByMatchCycle.get(key);
      if (list) list.push(ball);
      else ballsByMatchCycle.set(key, [ball]);
    }

    // Evict stale cycle buffers when a match advances to a new active cycle.
    const activeMatchIds = new Set(balls.map((b) => b.matchId));
    for (const key of Array.from(this.orderedBuffers.keys())) {
      const sep = key.lastIndexOf(":");
      const mId = sep >= 0 ? key.slice(0, sep) : key;
      if (activeMatchIds.has(mId) && !ballsByMatchCycle.has(key)) {
        this.orderedBuffers.delete(key);
      }
    }

    // Flush any previously buffered entries that are now unblocked in strict ascending order.
    const flushedBallIds = new Set<string>();
    for (const [matchKey, matchBalls] of ballsByMatchCycle) {
      const pendingBallsAsc = [...matchBalls].sort((a, b) => a.seq - b.seq);
      const flushed = await this.flushOrderedBuffer(matchKey, pendingBallsAsc, nowMs, stats);
      for (const id of flushed) flushedBallIds.add(id);
    }

    const readyBalls: Array<{ ball: BallEvent; prevFailures: number; matchKey: string }> = [];

    for (const ball of balls) {
      const matchKey = `${ball.matchId}:${ball.cycle}`;
      const buf = this.orderedBuffers.get(matchKey);
      if (this.inFlightBallIds.has(ball.id)) continue;
      if (flushedBallIds.has(ball.id)) continue; // Already persisted during pre-dispatch flush.
      if (buf?.has(ball.seq)) continue; // Already generated and awaiting earlier seq flush.
      const retry = this.retryState.get(ball.id);
      if (retry && retry.nextAt > nowMs) {
        stats.backoffSkipped += 1;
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
      readyBalls.push({ ball, prevFailures: retry?.failures ?? 0, matchKey });
      if (readyBalls.length >= livePool.poolSize) break;
    }

    this.lastTickHadPendingWork =
      balls.length > readyBalls.length && readyBalls.length > 0;

    if (readyBalls.length === 0) return;

    // Fetch authoritative grounded match context once per distinct match.
    const matchContexts = new Map<string, CommentaryMatchContext | null>();
    const uniqueMatchIds = Array.from(new Set(readyBalls.map((entry) => entry.ball.matchId)));
    await Promise.all(
      uniqueMatchIds.map(async (matchId) => {
        const ctx = await buildCommentaryMatchContext(this.prisma, matchId);
        matchContexts.set(matchId, ctx);
      }),
    );

    let rateLimitedInTick = false;

    const tasks = readyBalls.map(async ({ ball, prevFailures, matchKey }) => {
      this.inFlightBallIds.add(ball.id);
      try {
        const ctx = matchContexts.get(ball.matchId) ?? null;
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
            const refreshed = await buildCommentaryMatchContext(this.prisma, ball.matchId);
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

        // Buffer completion for strict ascending `seq` persistence & outbox emission.
        this.getOrderedBuffer(matchKey).set(ball.seq, {
          ball,
          text: generated.text,
          bufferedAtMs: nowMs,
        });
        this.retryState.delete(ball.id);
        if (!rateLimitedInTick && nowMs >= this.globalCooldownUntilMs) {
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
        stats.failed += 1;
        if (err instanceof LlmProviderError && err.statusCode === 429) {
          rateLimitedInTick = true;
          this.applyRateLimitCooldown(nowMs, err);
          stats.rateLimitPaused = true;
          this.onError?.(err, ball);
          return;
        }
        this.recordBallFailure(ball, nowMs, prevFailures, err);
      } finally {
        this.inFlightBallIds.delete(ball.id);
      }
    });

    await Promise.allSettled(tasks);

    // Flush completed results strictly in ascending `seq` order per match.
    for (const [matchKey, matchBalls] of ballsByMatchCycle) {
      const pendingBallsAsc = [...matchBalls].sort((a, b) => a.seq - b.seq);
      await this.flushOrderedBuffer(matchKey, pendingBallsAsc, nowMs, stats);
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
      // Scan a wider window for Live pool mode so balls in backoff or ordered
      // buffer never starve newer ready deliveries when batchSize is small (e.g. 3).
      const queryLimit = this.livePool
        ? Math.min(50, Math.max(this.batchSize, this.livePool.poolSize * 4, this.maxOrderedBufferSize))
        : this.batchSize;
      const balls = await listBallsNeedingCommentary(this.prisma, {
        limit: queryLimit,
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

          const saved = await saveBallCommentary(this.prisma, {
            ballId: ball.id,
            commentary: line,
          });

          this.retryState.delete(ball.id);
          this.globalRateLimitHits = 0;
          this.globalCooldownUntilMs = 0;
          if (saved) {
            stats.generated += 1;
            this.onCommentarySaved?.(saved);
          } else {
            stats.skippedDuplicate += 1;
          }
        } catch (err) {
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
    if (!this.running || this.ticking) return;
    if (this.idlePaused) {
      this.resume();
    }
    if (Date.now() < this.globalCooldownUntilMs) return;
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
      void this.runTick().finally(scheduleNext);
    };

    const scheduleNext = () => {
      if (!this.running) return;
      // Drain active backlogs promptly instead of sleeping pollIntervalMs between full batches.
      const delayMs =
        this.livePool &&
        this.lastTickHadPendingWork &&
        Date.now() >= this.globalCooldownUntilMs
          ? 50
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
    this.inFlightBallIds.clear();
    this.orderedBuffers.clear();
    this.retryState.clear();
    this.globalCooldownUntilMs = 0;
    this.globalRateLimitHits = 0;
    this.idlePaused = false;
  }
}
