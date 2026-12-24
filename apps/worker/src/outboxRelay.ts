import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  claimBallOutboxEvents,
  claimNonBallOutboxEvents,
  markOutboxFailed,
  markOutboxPublished,
  prunePublishedOutboxEvents,
  type ClaimedOutboxEvent,
  type PrismaClient,
} from "@krikbuzz/db";
import { getMatchEventsChannel } from "@krikbuzz/shared";
import type { Redis } from "ioredis";

export interface OutboxRelayOptions {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish">;
  workerId?: string;
  pollIntervalMs?: number;
  leaseSeconds?: number;
  batchSize?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  retentionDays?: number;
  pruneEveryMs?: number;
  onPublished?: (event: ClaimedOutboxEvent, channel: string) => void;
  onError?: (error: unknown, event?: ClaimedOutboxEvent) => void;
}

export interface RelayTickStats {
  ballClaimed: number;
  nonBallClaimed: number;
  published: number;
  failed: number;
  staleLeaseIgnored: number;
}

/**
 * Publishes committed OutboxEvents to Redis pub/sub (`match:<id>:events`).
 * - Strict per-match ordering for ball events (seq IS NOT NULL).
 * - Independent FIFO delivery for non-ball events (seq IS NULL).
 * - Never marks an event PUBLISHED before redis.publish() succeeds.
 * - Uses lease owner + attempt fencing so stale workers cannot overwrite newer state.
 */
export class OutboxRelay {
  public readonly workerId: string;
  private readonly prisma: PrismaClient;
  private readonly redis: Pick<Redis, "publish">;
  private readonly pollIntervalMs: number;
  private readonly leaseSeconds: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly retentionDays: number;
  private readonly pruneEveryMs: number;
  private readonly onPublished?: (event: ClaimedOutboxEvent, channel: string) => void;
  private readonly onError?: (error: unknown, event?: ClaimedOutboxEvent) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private pendingNudge = false;
  private lastPruneAt = 0;
  private pollsCount = 0;
  private publishedTotal = 0;

  constructor(options: OutboxRelayOptions) {
    this.prisma = options.prisma;
    this.redis = options.redis;
    this.workerId = options.workerId ?? `${hostname()}-${process.pid}-${randomUUID()}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.batchSize = options.batchSize ?? 25;
    this.maxAttempts = options.maxAttempts ?? 10;
    this.baseBackoffMs = options.baseBackoffMs ?? 2000;
    this.retentionDays = options.retentionDays ?? 7;
    this.pruneEveryMs = options.pruneEveryMs ?? 60 * 60 * 1000;
    this.onPublished = options.onPublished;
    this.onError = options.onError;
  }

  public get metrics(): { polls: number; published: number } {
    return { polls: this.pollsCount, published: this.publishedTotal };
  }

  private async recordFailure(
    event: ClaimedOutboxEvent,
    fence: { id: string; leaseOwner: string; attempts: number },
    error: unknown,
    stats: RelayTickStats,
    permanent: boolean,
  ): Promise<void> {
    stats.failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    try {
      const marked = await markOutboxFailed(this.prisma, fence, {
        errorMessage: message,
        maxAttempts: this.maxAttempts,
        baseBackoffMs: this.baseBackoffMs,
        permanent,
      });
      if (!marked) {
        stats.staleLeaseIgnored += 1;
      } else if (permanent || fence.attempts >= this.maxAttempts) {
        // Structured operational log for permanently FAILED events (never discarded).
        console.error(
          JSON.stringify({
            level: "error",
            event: "outbox_event_failed",
            outboxId: event.id,
            matchId: event.matchId,
            eventType: event.eventType,
            seq: event.seq,
            attempts: event.attempts,
            permanent,
            lastError: message.slice(0, 1000),
          }),
        );
      }
    } catch (markErr) {
      this.onError?.(markErr, event);
    }
    this.onError?.(error, event);
  }

  private async publishOne(
    event: ClaimedOutboxEvent,
    stats: RelayTickStats,
  ): Promise<void> {
    const channel = getMatchEventsChannel(event.matchId);
    const fence = {
      id: event.id,
      leaseOwner: event.leaseOwner,
      attempts: event.attempts,
    };

    // Deterministic payload / serialization validation: fail fast without
    // burning the extended retry budget reserved for transient outages.
    if (
      typeof event.payload !== "object" ||
      event.payload === null ||
      Array.isArray(event.payload)
    ) {
      await this.recordFailure(
        event,
        fence,
        new Error("Malformed outbox event payload: expected JSON object"),
        stats,
        true,
      );
      return;
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(event.payload);
    } catch (error) {
      await this.recordFailure(event, fence, error, stats, true);
      return;
    }

    try {
      // Only mark PUBLISHED AFTER Redis publish resolves cleanly.
      await this.redis.publish(channel, serialized);

      const marked = await markOutboxPublished(this.prisma, fence);
      if (marked) {
        stats.published += 1;
        this.publishedTotal += 1;
        this.onPublished?.(event, channel);
      } else {
        stats.staleLeaseIgnored += 1;
      }
    } catch (error) {
      // Treat Redis transport/publish errors and unknown failures as retryable.
      await this.recordFailure(event, fence, error, stats, false);
    }
  }

  async tick(): Promise<RelayTickStats> {
    const stats: RelayTickStats = {
      ballClaimed: 0,
      nonBallClaimed: 0,
      published: 0,
      failed: 0,
      staleLeaseIgnored: 0,
    };

    if (this.ticking) return stats;
    this.ticking = true;
    this.pollsCount += 1;

    try {
      const claimOpts = {
        workerId: this.workerId,
        leaseSeconds: this.leaseSeconds,
        limit: this.batchSize,
      };

      const ballEvents = await claimBallOutboxEvents(this.prisma, claimOpts);
      stats.ballClaimed = ballEvents.length;
      for (const event of ballEvents) {
        await this.publishOne(event, stats);
      }

      const nonBallEvents = await claimNonBallOutboxEvents(this.prisma, claimOpts);
      stats.nonBallClaimed = nonBallEvents.length;
      for (const event of nonBallEvents) {
        await this.publishOne(event, stats);
      }

      const now = Date.now();
      if (now - this.lastPruneAt >= this.pruneEveryMs) {
        this.lastPruneAt = now;
        await prunePublishedOutboxEvents(this.prisma, {
          retentionDays: this.retentionDays,
          batchSize: 1000,
        });
      }
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.ticking = false;
      if (this.pendingNudge && this.running) {
        this.pendingNudge = false;
        void this.tick();
      }
    }

    return stats;
  }

  nudge(): void {
    if (!this.running) return;
    if (this.ticking) {
      // Never drop a nudge that arrives during an in-flight tick — crucial with
      // longer fallback poll intervals (e.g., 10s on free tier).
      this.pendingNudge = true;
      return;
    }
    void this.tick();
  }

  start(options: { enableTimer?: boolean } = {}): void {
    if (this.running) return;
    this.running = true;

    if (options.enableTimer === false) {
      return;
    }

    const scheduleNext = () => {
      if (!this.running) return;
      this.timer = setTimeout(() => {
        void this.tick().finally(scheduleNext);
      }, this.pollIntervalMs);
    };

    void this.tick().finally(scheduleNext);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pendingNudge = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
