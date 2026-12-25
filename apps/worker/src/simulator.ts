import {
  appendNextBall,
  MatchNotFoundError,
  MatchStatus,
  type AppendDeliveryResult,
  type PrismaClient,
} from "@krikbuzz/db";
import type { Redis } from "ioredis";
import { RedisLeaderLock } from "./leaderLock.js";

export interface DemoMatchSimulatorOptions {
  prisma: PrismaClient;
  redis: Redis;
  matchId: string;
  intervalMs: number;
  lockTtlMs: number;
  /** Renew leadership lease after this interval (defaults to floor(lockTtlMs / 2)). */
  lockRenewIntervalMs?: number;
  /** Pause ticks when no viewers/activity exist for this many ms (0 = disabled). */
  idlePauseMs?: number;
  /** Returns true if active viewers (e.g., connected WS clients) are present. */
  hasActiveViewers?: () => boolean;
  /** Enqueues WICKET_PUSH outbox events on genuine wickets only when true (default: false). */
  wicketPushEnabled?: boolean;
  ownerId?: string;
  rng?: () => number;
  now?: () => number;
  onBallAppended?: (result: AppendDeliveryResult) => void;
  onError?: (error: unknown) => void;
}

export interface SimulatorMetrics {
  ballsAppended: number;
  lockAcquires: number;
  lockRenewals: number;
  idlePauses: number;
  idleResumes: number;
  matchRecoveries: number;
  /** Duration of the most recent tick execution (ms). */
  lastTickDurationMs: number | null;
  /** Wall-clock gap between consecutive tick starts (ms). */
  lastTickStartIntervalMs: number | null;
  /** Wall-clock gap between consecutive committed ball timestamps (ms). */
  lastCommittedIntervalMs: number | null;
  /** Count of ticks whose execution duration met or exceeded `intervalMs`. */
  slowTicks: number;
}

/**
 * Persistent always-live cricket simulator.
 * - Keeps match state strictly in PostgreSQL (no memory-only state).
 * - Resumes seamlessly after worker restarts without resetting nextSeq/cycle.
 * - Coordinates via Redis leader lease lock renewed at ~TTL/2 to prevent
 *   duplicate instances while minimizing Redis EVAL commands on free tiers.
 * - Initializes the demo match once on leadership acquisition and recovers
 *   automatically if the row is unexpectedly missing.
 * - Supports optional idle-viewer pause so Neon can scale to zero when idle.
 */
export class DemoMatchSimulator {
  public readonly lock: RedisLeaderLock;
  private readonly prisma: PrismaClient;
  private readonly matchId: string;
  private readonly intervalMs: number;
  private readonly lockTtlMs: number;
  private readonly lockRenewIntervalMs: number;
  private readonly idlePauseMs: number;
  private readonly hasActiveViewers?: () => boolean;
  private readonly wicketPushEnabled: boolean;
  private readonly rng?: () => number;
  private readonly now: () => number;
  private readonly onBallAppended?: (result: AppendDeliveryResult) => void;
  private readonly onError?: (error: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private isLeader = false;
  private matchInitialized = false;
  private paused = false;
  private lastLockRenewAtMs = 0;
  private lastActivityAtMs: number;

  private ballsAppended = 0;
  private lockAcquires = 0;
  private lockRenewals = 0;
  private idlePauses = 0;
  private idleResumes = 0;
  private matchRecoveries = 0;
  private lastTickStartedAtMs: number | null = null;
  private lastTickDurationMs: number | null = null;
  private lastTickStartIntervalMs: number | null = null;
  private lastCommittedTimestampMs: number | null = null;
  private lastCommittedIntervalMs: number | null = null;
  private slowTicks = 0;

  constructor(options: DemoMatchSimulatorOptions) {
    this.prisma = options.prisma;
    this.matchId = options.matchId;
    this.intervalMs = options.intervalMs;
    this.lockTtlMs = options.lockTtlMs;
    this.lockRenewIntervalMs =
      options.lockRenewIntervalMs ?? Math.max(1000, Math.floor(options.lockTtlMs / 2));
    this.idlePauseMs = options.idlePauseMs ?? 0;
    this.hasActiveViewers = options.hasActiveViewers;
    this.wicketPushEnabled = options.wicketPushEnabled ?? false;
    this.rng = options.rng;
    this.now = options.now ?? (() => Date.now());
    this.onBallAppended = options.onBallAppended;
    this.onError = options.onError;
    this.lastActivityAtMs = this.now();
    this.lock = new RedisLeaderLock({
      redis: options.redis,
      key: `sim:lock:${options.matchId}`,
      ttlMs: options.lockTtlMs,
      ownerId: options.ownerId,
    });
  }

  public get leader(): boolean {
    return this.isLeader;
  }

  public get isPaused(): boolean {
    return this.paused;
  }

  public get lastActivityAt(): number {
    return this.lastActivityAtMs;
  }

  public get metrics(): SimulatorMetrics {
    return {
      ballsAppended: this.ballsAppended,
      lockAcquires: this.lockAcquires,
      lockRenewals: this.lockRenewals,
      idlePauses: this.idlePauses,
      idleResumes: this.idleResumes,
      matchRecoveries: this.matchRecoveries,
      lastTickDurationMs: this.lastTickDurationMs,
      lastTickStartIntervalMs: this.lastTickStartIntervalMs,
      lastCommittedIntervalMs: this.lastCommittedIntervalMs,
      slowTicks: this.slowTicks,
    };
  }

  async ensureDemoMatchExists(): Promise<void> {
    await this.prisma.match.upsert({
      where: { id: this.matchId },
      create: {
        id: this.matchId,
        name: "IND vs AUS — Live Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        competition: "Krikbuzz Live Demo",
        externalId: this.matchId,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
      update: {},
    });
  }

  private async releaseLeadership(): Promise<void> {
    const wasLeader = this.isLeader;
    this.isLeader = false;
    this.matchInitialized = false;
    this.lastLockRenewAtMs = 0;
    if (wasLeader) {
      try {
        await this.lock.release();
      } catch (error) {
        this.onError?.(error);
      }
    }
  }

  /**
   * Marks recent viewer/API activity and resumes simulation immediately if paused.
   */
  notifyActivity(): void {
    this.lastActivityAtMs = this.now();
    if (!this.paused) return;

    this.paused = false;
    this.idleResumes += 1;
    console.log(
      JSON.stringify({
        level: "info",
        event: "simulator_resumed",
        matchId: this.matchId,
      }),
    );

    if (this.running && !this.ticking) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.launchScheduledTick();
    }
  }

  /**
   * Schedules the next tick using a start-to-start deadline (`intervalMs` measured
   * from when the current tick started, NOT when it finished), while guaranteeing
   * strictly sequential execution with zero overlapping ticks.
   *
   * If a tick takes longer than `intervalMs`, the next tick runs immediately on the
   * next macrotask (`delay = 0`) without building up a burst catch-up backlog.
   */
  private launchScheduledTick(): void {
    const tickStartedAtMs = this.now();
    if (this.lastTickStartedAtMs !== null) {
      this.lastTickStartIntervalMs = tickStartedAtMs - this.lastTickStartedAtMs;
    }
    this.lastTickStartedAtMs = tickStartedAtMs;

    void this.tick().finally(() => {
      const durationMs = Math.max(0, this.now() - tickStartedAtMs);
      this.lastTickDurationMs = durationMs;
      if (durationMs >= this.intervalMs) {
        this.slowTicks += 1;
      }
      if (!this.running) return;
      const delayMs = Math.max(0, this.intervalMs - durationMs);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.running) return;
        this.launchScheduledTick();
      }, delayMs);
    });
  }

  async tick(): Promise<AppendDeliveryResult | null> {
    if (this.ticking) return null;
    this.ticking = true;

    try {
      const currentMs = this.now();

      if (this.idlePauseMs > 0) {
        if (this.hasActiveViewers?.()) {
          this.lastActivityAtMs = currentMs;
        }
        if (currentMs - this.lastActivityAtMs >= this.idlePauseMs) {
          if (!this.paused) {
            this.paused = true;
            this.idlePauses += 1;
            console.log(
              JSON.stringify({
                level: "info",
                event: "simulator_paused_idle",
                matchId: this.matchId,
                idleMs: currentMs - this.lastActivityAtMs,
              }),
            );
            await this.releaseLeadership();
          }
          return null;
        }
        if (this.paused) {
          this.paused = false;
          this.idleResumes += 1;
          console.log(
            JSON.stringify({
              level: "info",
              event: "simulator_resumed",
              matchId: this.matchId,
            }),
          );
        }
      }

      if (!this.isLeader) {
        const acquired = await this.lock.tryAcquire();
        if (!acquired) {
          return null;
        }
        this.isLeader = true;
        this.lockAcquires += 1;
        this.lastLockRenewAtMs = currentMs;
        this.matchInitialized = false;
      } else {
        const elapsedSinceRenew = currentMs - this.lastLockRenewAtMs;
        if (elapsedSinceRenew >= this.lockRenewIntervalMs || elapsedSinceRenew >= this.lockTtlMs) {
          this.lockRenewals += 1;
          const renewed = await this.lock.renew();
          if (!renewed) {
            this.isLeader = false;
            this.matchInitialized = false;
            this.lastLockRenewAtMs = 0;
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "simulator_leadership_lost",
                matchId: this.matchId,
              }),
            );
            return null;
          }
          this.lastLockRenewAtMs = currentMs;
        }
      }

      // Initialize once on leadership acquisition (avoids redundant per-tick upserts).
      if (!this.matchInitialized) {
        await this.ensureDemoMatchExists();
        this.matchInitialized = true;
      }

      let result: AppendDeliveryResult;
      try {
        result = await appendNextBall(this.prisma, {
          matchId: this.matchId,
          autoLoop: true,
          wicketPushEnabled: this.wicketPushEnabled,
          rng: this.rng,
        });
      } catch (err) {
        if (err instanceof MatchNotFoundError) {
          // Recover automatically if the demo match row was unexpectedly removed.
          this.matchInitialized = false;
          this.matchRecoveries += 1;
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "simulator_match_recovered",
              matchId: this.matchId,
            }),
          );
          await this.ensureDemoMatchExists();
          this.matchInitialized = true;
          result = await appendNextBall(this.prisma, {
            matchId: this.matchId,
            autoLoop: true,
            wicketPushEnabled: this.wicketPushEnabled,
            rng: this.rng,
          });
        } else {
          throw err;
        }
      }

      this.ballsAppended += 1;
      const committedMs = Date.parse(result.ball.timestamp);
      if (Number.isFinite(committedMs)) {
        if (this.lastCommittedTimestampMs !== null) {
          this.lastCommittedIntervalMs = committedMs - this.lastCommittedTimestampMs;
        }
        this.lastCommittedTimestampMs = committedMs;
      }
      this.onBallAppended?.(result);
      return result;
    } catch (error) {
      this.onError?.(error);
      return null;
    } finally {
      this.ticking = false;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastActivityAtMs = this.now();
    // Emit promptly on start, then maintain start-to-start intervalMs cadence.
    this.launchScheduledTick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.releaseLeadership();
  }
}
