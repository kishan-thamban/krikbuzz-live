import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { sendNotification, setVapidDetails } from "web-push";
import {
  claimWicketPushDelivery,
  claimWicketPushOutboxEvents,
  deletePushSubscriptionById,
  listMatchPushSubscriptions,
  markOutboxFailed,
  markOutboxPublished,
  markWicketPushDeliveryFailed,
  markWicketPushDeliverySent,
  releaseWicketPushDelivery,
  type ClaimedOutboxEvent,
  type PrismaClient,
  type PushSubscriptionRecord,
} from "@krikbuzz/db";
import {
  wicketPushPayloadSchema,
  type WicketPushPayload,
} from "@krikbuzz/shared";

export interface WicketPushMessage {
  title: string;
  body: string;
  url: string;
  tag: string;
  matchId: string;
  seq: number;
}

export interface WicketPushSender {
  send(
    subscription: Pick<PushSubscriptionRecord, "endpoint" | "p256dh" | "auth">,
    message: WicketPushMessage,
  ): Promise<void>;
}

export function buildWicketNotificationMessage(
  payload: WicketPushPayload,
): WicketPushMessage {
  const dismissal = payload.dismissalType
    ? payload.dismissalType.replace(/_/g, " ").toLowerCase()
    : "out";
  const batter = payload.dismissedBatter ?? payload.batter;
  return {
    title: `WICKET! ${payload.matchName}`,
    body: `${batter} (${dismissal}) off ${payload.bowler} · ${payload.battingTeam} ${payload.score}`,
    url: `/matches/${encodeURIComponent(payload.matchId)}`,
    tag: payload.eventId,
    matchId: payload.matchId,
    seq: payload.seq,
  };
}

export function createWebPushSender(vapid: {
  publicKey: string;
  privateKey: string;
  subject: string;
}): WicketPushSender {
  setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  return {
    async send(subscription, message) {
      await sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: {
            p256dh: subscription.p256dh,
            auth: subscription.auth,
          },
        },
        JSON.stringify(message),
        { TTL: 300 },
      );
    },
  };
}

function getPushErrorStatusCode(error: unknown): number | null {
  if (typeof error === "object" && error !== null) {
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === "number") return status;
  }
  return null;
}

export interface WicketPushWorkerOptions {
  prisma: PrismaClient;
  sender: WicketPushSender;
  workerId?: string;
  pollIntervalMs?: number;
  leaseSeconds?: number;
  batchSize?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  shouldPoll?: () => boolean;
  onSent?: (event: WicketPushPayload, sentCount: number, expiredCount: number) => void;
  onError?: (error: unknown, event?: ClaimedOutboxEvent) => void;
}

export interface WicketPushTickStats {
  claimed: number;
  published: number;
  sent: number;
  skippedDuplicate: number;
  expiredRemoved: number;
  transientFailures: number;
  permanentFailures: number;
}

/**
 * Drains `WICKET_PUSH` outbox events and sends standard VAPID Web Push
 * notifications strictly for genuine wicket deliveries.
 * - Off the critical ball persistence / WebSocket / Redis pub/sub path.
 * - Uses `PushDelivery` claim-before-send keyed by `(matchId, seq, subscriptionId)`
 *   so outbox retries or concurrent workers never send duplicate notifications.
 * - Cleans up expired/gone (`404`/`410`) push subscriptions automatically.
 * - Releases per-subscription claim only on transient send errors so retries
 *   target only the failed subscription(s).
 */
export class WicketPushWorker {
  public readonly workerId: string;
  private readonly prisma: PrismaClient;
  private readonly sender: WicketPushSender;
  private readonly pollIntervalMs: number;
  private readonly leaseSeconds: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly shouldPoll?: () => boolean;
  private readonly onSent?: (
    event: WicketPushPayload,
    sentCount: number,
    expiredCount: number,
  ) => void;
  private readonly onError?: (error: unknown, event?: ClaimedOutboxEvent) => void;

  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<WicketPushTickStats> | null = null;
  private running = false;
  private ticking = false;
  private pendingNudge = false;

  constructor(options: WicketPushWorkerOptions) {
    this.prisma = options.prisma;
    this.sender = options.sender;
    this.workerId = options.workerId ?? `${hostname()}-${process.pid}-${randomUUID()}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.batchSize = options.batchSize ?? 10;
    this.maxAttempts = options.maxAttempts ?? 10;
    this.baseBackoffMs = options.baseBackoffMs ?? 2000;
    this.shouldPoll = options.shouldPoll;
    this.onSent = options.onSent;
    this.onError = options.onError;
  }

  private async processEvent(
    event: ClaimedOutboxEvent,
    stats: WicketPushTickStats,
  ): Promise<void> {
    const fence = {
      id: event.id,
      leaseOwner: event.leaseOwner,
      attempts: event.attempts,
    };

    const parsed = wicketPushPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      stats.permanentFailures += 1;
      await markOutboxFailed(this.prisma, fence, {
        errorMessage: "Malformed WICKET_PUSH outbox payload",
        maxAttempts: this.maxAttempts,
        baseBackoffMs: this.baseBackoffMs,
        permanent: true,
      });
      this.onError?.(new Error("Malformed WICKET_PUSH outbox payload"), event);
      return;
    }

    const payload = parsed.data;
    const message = buildWicketNotificationMessage(payload);
    const subscriptions = await listMatchPushSubscriptions(
      this.prisma,
      payload.matchId,
    );

    let sentForEvent = 0;
    let expiredForEvent = 0;
    let transientError: unknown = null;
    let permanentConfigError: unknown = null;

    for (const sub of subscriptions) {
      const claimed = await claimWicketPushDelivery(this.prisma, {
        matchId: payload.matchId,
        seq: payload.seq,
        subscriptionId: sub.id,
        workerId: this.workerId,
        leaseSeconds: this.leaseSeconds,
      });
      if (!claimed) {
        stats.skippedDuplicate += 1;
        continue;
      }

      try {
        await this.sender.send(sub, message);
        await markWicketPushDeliverySent(this.prisma, {
          matchId: payload.matchId,
          seq: payload.seq,
          subscriptionId: sub.id,
          workerId: this.workerId,
        });
        stats.sent += 1;
        sentForEvent += 1;
      } catch (err) {
        const statusCode = getPushErrorStatusCode(err);
        if (statusCode === 404 || statusCode === 410) {
          // Subscription is permanently expired/unsubscribed at the browser push service.
          await deletePushSubscriptionById(this.prisma, sub.id);
          stats.expiredRemoved += 1;
          expiredForEvent += 1;
          continue;
        }
        if (statusCode === 400 || statusCode === 413) {
          // Permanent per-subscription/payload error: record FAILED so it never loops forever
          // and never blocks other healthy subscribers.
          await markWicketPushDeliveryFailed(this.prisma, {
            matchId: payload.matchId,
            seq: payload.seq,
            subscriptionId: sub.id,
            workerId: this.workerId,
          }).catch(() => undefined);
          stats.permanentFailures += 1;
          this.onError?.(err, event);
          continue;
        }
        // Release claim ONLY if this worker still owns the PROCESSING lease.
        await releaseWicketPushDelivery(this.prisma, {
          matchId: payload.matchId,
          seq: payload.seq,
          subscriptionId: sub.id,
          workerId: this.workerId,
        }).catch(() => undefined);

        if (statusCode === 401 || statusCode === 403) {
          // Permanent VAPID auth/configuration mismatch: fail outbox fast without burning retries.
          permanentConfigError = err;
          stats.permanentFailures += 1;
          this.onError?.(err, event);
          break;
        }

        transientError = err;
        stats.transientFailures += 1;
        this.onError?.(err, event);
      }
    }

    if (permanentConfigError !== null) {
      const msg =
        permanentConfigError instanceof Error
          ? permanentConfigError.message
          : String(permanentConfigError);
      await markOutboxFailed(this.prisma, fence, {
        errorMessage: msg.slice(0, 500),
        maxAttempts: this.maxAttempts,
        baseBackoffMs: this.baseBackoffMs,
        permanent: true,
      });
      return;
    }

    if (transientError !== null) {
      const msg =
        transientError instanceof Error
          ? transientError.message
          : String(transientError);
      await markOutboxFailed(this.prisma, fence, {
        errorMessage: msg.slice(0, 500),
        maxAttempts: this.maxAttempts,
        baseBackoffMs: this.baseBackoffMs,
        permanent: false,
      });
      return;
    }

    const marked = await markOutboxPublished(this.prisma, fence);
    if (marked) {
      stats.published += 1;
      this.onSent?.(payload, sentForEvent, expiredForEvent);
    }
  }

  async tick(): Promise<WicketPushTickStats> {
    const stats: WicketPushTickStats = {
      claimed: 0,
      published: 0,
      sent: 0,
      skippedDuplicate: 0,
      expiredRemoved: 0,
      transientFailures: 0,
      permanentFailures: 0,
    };

    if (this.ticking) return stats;
    this.ticking = true;

    try {
      const events = await claimWicketPushOutboxEvents(this.prisma, {
        workerId: this.workerId,
        leaseSeconds: this.leaseSeconds,
        limit: this.batchSize,
      });
      stats.claimed = events.length;

      for (const event of events) {
        await this.processEvent(event, stats);
      }
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.ticking = false;
      if (this.pendingNudge && this.running) {
        this.pendingNudge = false;
        void this.runTick();
      }
    }

    return stats;
  }

  private runTick(): Promise<WicketPushTickStats> {
    const promise = this.tick();
    this.activeTick = promise;
    void promise.finally(() => {
      if (this.activeTick === promise) {
        this.activeTick = null;
      }
    });
    return promise;
  }

  nudge(): void {
    if (!this.running) return;
    if (this.ticking) {
      this.pendingNudge = true;
      return;
    }
    void this.runTick();
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const scheduleNext = () => {
      if (!this.running) return;
      this.timer = setTimeout(() => {
        if (!this.running) return;
        if (this.shouldPoll && !this.shouldPoll()) {
          scheduleNext();
          return;
        }
        void this.runTick().finally(scheduleNext);
      }, this.pollIntervalMs);
    };

    if (!this.shouldPoll || this.shouldPoll()) {
      void this.runTick().finally(scheduleNext);
    } else {
      scheduleNext();
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pendingNudge = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeTick) {
      await this.activeTick.catch(() => undefined);
      this.activeTick = null;
    }
  }
}
