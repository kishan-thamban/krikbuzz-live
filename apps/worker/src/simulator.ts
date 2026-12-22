import {
  appendNextBall,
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
  ownerId?: string;
  rng?: () => number;
  onBallAppended?: (result: AppendDeliveryResult) => void;
  onError?: (error: unknown) => void;
}

/**
 * Persistent always-live cricket simulator.
 * - Keeps match state strictly in PostgreSQL (no memory-only state).
 * - Resumes seamlessly after worker restarts without resetting nextSeq/cycle.
 * - Coordinates via Redis leader lease lock to prevent duplicate instances.
 */
export class DemoMatchSimulator {
  public readonly lock: RedisLeaderLock;
  private readonly prisma: PrismaClient;
  private readonly matchId: string;
  private readonly intervalMs: number;
  private readonly rng?: () => number;
  private readonly onBallAppended?: (result: AppendDeliveryResult) => void;
  private readonly onError?: (error: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private isLeader = false;

  constructor(options: DemoMatchSimulatorOptions) {
    this.prisma = options.prisma;
    this.matchId = options.matchId;
    this.intervalMs = options.intervalMs;
    this.rng = options.rng;
    this.onBallAppended = options.onBallAppended;
    this.onError = options.onError;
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

  async tick(): Promise<AppendDeliveryResult | null> {
    if (this.ticking) return null;
    this.ticking = true;

    try {
      if (!this.isLeader) {
        const acquired = await this.lock.tryAcquire();
        if (!acquired) {
          return null;
        }
        this.isLeader = true;
      } else {
        const renewed = await this.lock.renew();
        if (!renewed) {
          this.isLeader = false;
          return null;
        }
      }

      await this.ensureDemoMatchExists();

      const result = await appendNextBall(this.prisma, {
        matchId: this.matchId,
        autoLoop: true,
        rng: this.rng,
      });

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

    const scheduleNext = () => {
      if (!this.running) return;
      this.timer = setTimeout(() => {
        void this.tick().finally(scheduleNext);
      }, this.intervalMs);
    };

    // Emit promptly on start, then continue on the configured interval.
    void this.tick().finally(scheduleNext);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.isLeader) {
      this.isLeader = false;
      try {
        await this.lock.release();
      } catch (error) {
        this.onError?.(error);
      }
    }
  }
}
