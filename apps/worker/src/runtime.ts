import {
  createPrismaClient,
  pruneOldCycleBalls,
  reconcileUnsettledOvers,
  type PrismaClient,
} from "@krikbuzz/db";
import { createOpenAiCompatibleLlmClient, type LlmClient } from "@krikbuzz/shared";
import { Redis } from "ioredis";
import { CommentaryWorker, type CommentaryMetricsSnapshot } from "./commentary.js";
import type { WorkerEnv } from "./env.js";
import { GeminiLiveSessionPool } from "./geminiLiveCommentary.js";
import { OutboxRelay } from "./outboxRelay.js";
import {
  createWebPushSender,
  WicketPushWorker,
  type WicketPushSender,
} from "./pushNotifications.js";
import { DemoMatchSimulator, type SimulatorMetrics } from "./simulator.js";

export const BALL_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export type WorkerComponent =
  | "simulator"
  | "outbox"
  | "commentary"
  | "push"
  | "reconciliation"
  | "retention";

export interface WorkerRuntimeMetrics extends SimulatorMetrics {
  outboxPolls: number;
  outboxPublished: number;
  reconcileRuns: number;
}

export interface WorkerRuntimeStatus {
  running: boolean;
  paused: boolean;
  isSimulatorLeader: boolean;
  commentaryEnabled: boolean;
  lastError: { component: WorkerComponent; message: string; at: string } | null;
  lastBallSeq: number | null;
  startedAt: string;
  metrics: WorkerRuntimeMetrics;
  commentary?: CommentaryMetricsSnapshot;
}

export interface WorkerRuntime {
  readonly status: () => WorkerRuntimeStatus;
  readonly notifyActivity: () => void;
  readonly stop: () => Promise<void>;
}

export interface StartWorkerRuntimeOptions {
  env: WorkerEnv;
  /** Optional shared Prisma client (e.g., embedded free-tier mode). If omitted, created & closed by runtime. */
  prisma?: PrismaClient;
  /** Optional shared Redis command client (must NOT be a subscriber connection). */
  redis?: Redis;
  /** Optional shared LLM client (legacy openai-compatible commentary provider). */
  llmClient?: LlmClient | null;
  /** Optional custom Gemini Live commentary session pool (used in tests). */
  liveCommentaryPool?: GeminiLiveSessionPool | null;
  /** Optional custom push sender (used in tests). */
  pushSender?: WicketPushSender | null;
  /** Returns true when active viewers (e.g., WebSocket clients) are connected. */
  hasActiveViewers?: () => boolean;
  reconcileIntervalMs?: number;
  onError?: (component: WorkerComponent, error: unknown) => void;
}

function createWorkerRedisClient(redisUrl: string): Redis {
  const useTls = redisUrl.trim().toLowerCase().startsWith("rediss://");
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    ...(useTls ? { tls: {} } : {}),
  });
  client.on("error", (err: Error) => {
    console.error("Worker Redis error:", err.message);
  });
  return client;
}

/**
 * Starts the Krikbuzz Live background runtime (demo simulator, transactional
 * outbox relay, optional AI commentary worker, and prediction settlement sweep).
 * Can run standalone (`apps/worker/src/index.ts`) or embedded inside the API
 * process on free-tier single-service deployments.
 */
export function startWorkerRuntime(
  options: StartWorkerRuntimeOptions,
): WorkerRuntime {
  const { env } = options;
  const ownsPrisma = !options.prisma;
  const ownsRedis = !options.redis;
  const prisma = options.prisma ?? createPrismaClient(env.databaseUrl);
  const redis = options.redis ?? createWorkerRedisClient(env.redisUrl);

  const ownsLlm = options.llmClient === undefined;
  const useGeminiLiveCommentary =
    env.commentary.enabled && env.commentary.provider === "gemini-live";

  const liveCommentaryPool: GeminiLiveSessionPool | null =
    options.liveCommentaryPool !== undefined
      ? env.commentary.enabled
        ? options.liveCommentaryPool
        : null
      : useGeminiLiveCommentary && env.commentary.live.apiKey
        ? new GeminiLiveSessionPool({
            apiKey: env.commentary.live.apiKey,
            model: env.commentary.live.model,
            poolSize: env.commentary.live.poolSize,
            rotateAfterDeliveries: env.commentary.live.rotateAfterDeliveries,
            generationTimeoutMs: env.commentary.live.timeoutMs,
            retryBaseMs: env.commentary.retryBaseMs,
            onSessionEvent: (evt) => {
              console.log(
                JSON.stringify({
                  level: evt.type === "error" ? "warn" : "info",
                  event: "commentary_live_session",
                  sessionId: evt.sessionId,
                  type: evt.type,
                  ...(evt.detail ? { detail: evt.detail } : {}),
                }),
              );
            },
          })
        : null;

  const llmClient: LlmClient | null = useGeminiLiveCommentary
    ? null
    : options.llmClient !== undefined
      ? env.commentary.enabled
        ? options.llmClient
        : null
      : env.commentary.enabled && env.llm
        ? createOpenAiCompatibleLlmClient(env.llm)
        : null;

  let running = true;
  let lastError: WorkerRuntimeStatus["lastError"] = null;
  let lastBallSeq: number | null = null;
  let reconcileRuns = 0;
  const startedAt = new Date().toISOString();

  const recordError = (component: WorkerComponent, err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    lastError = {
      component,
      message: message.slice(0, 500),
      at: new Date().toISOString(),
    };
    console.error(
      JSON.stringify({
        level: "error",
        event: "worker_error",
        component,
        error: lastError.message,
      }),
    );
    options.onError?.(component, err);
  };

  const relay = new OutboxRelay({
    prisma,
    redis,
    pollIntervalMs: env.outboxPollIntervalMs,
    leaseSeconds: env.outboxLeaseSeconds,
    maxAttempts: env.outboxMaxAttempts,
    baseBackoffMs: env.outboxBackoffBaseMs,
    retentionDays: env.outboxRetentionDays,
    onPublished: (event, channel) => {
      const payloadSeq =
        event.payload &&
        typeof event.payload === "object" &&
        !Array.isArray(event.payload) &&
        typeof (event.payload as { seq?: unknown }).seq === "number"
          ? (event.payload as { seq: number }).seq
          : null;
      const seqLabel = event.seq ?? payloadSeq ?? "null";
      console.log(
        `[outbox] published ${event.eventType} seq=${seqLabel} -> ${channel}`,
      );
    },
    onError: (err, event) => {
      const detail = event
        ? `id=${event.id} seq=${event.seq ?? "null"}: ${err instanceof Error ? err.message : String(err)}`
        : err;
      recordError("outbox", detail);
    },
  });

  const commentaryWorker =
    liveCommentaryPool || llmClient
      ? new CommentaryWorker({
          prisma,
          llm: llmClient,
          livePool: liveCommentaryPool,
          pollIntervalMs: env.commentary.pollIntervalMs,
          batchSize: env.commentary.batchSize,
          retryBaseMs: env.commentary.retryBaseMs,
          shouldPoll: () => !isIdle(),
          onCommentarySaved: (saved) => {
            console.log(
              `[commentary] saved match=${saved.matchId} seq=${saved.seq}`,
            );
            relay.nudge();
          },
          onError: (err, ball) => {
            const detail = ball
              ? `match=${ball.matchId} seq=${ball.seq}: ${err instanceof Error ? err.message : String(err)}`
              : err;
            recordError("commentary", detail);
          },
        })
      : null;

  const pushWorker =
    env.webPush.enabled &&
    env.webPush.publicKey &&
    env.webPush.privateKey &&
    env.webPush.subject
      ? new WicketPushWorker({
          prisma,
          sender:
            options.pushSender ??
            createWebPushSender({
              publicKey: env.webPush.publicKey,
              privateKey: env.webPush.privateKey,
              subject: env.webPush.subject,
            }),
          pollIntervalMs: env.outboxPollIntervalMs,
          leaseSeconds: env.outboxLeaseSeconds,
          maxAttempts: env.outboxMaxAttempts,
          baseBackoffMs: env.outboxBackoffBaseMs,
          shouldPoll: () => !isIdle(),
          onSent: (evt, sentCount, expiredCount) => {
            console.log(
              `[push] wicket match=${evt.matchId} seq=${evt.seq} sent=${sentCount} expiredRemoved=${expiredCount}`,
            );
          },
          onError: (err, evt) => {
            const detail = evt
              ? `id=${evt.id}: ${err instanceof Error ? err.message : String(err)}`
              : err;
            recordError("push", detail);
          },
        })
      : null;

  const simulator = new DemoMatchSimulator({
    prisma,
    redis,
    matchId: env.demoMatchId,
    intervalMs: env.simulatorIntervalMs,
    lockTtlMs: env.simulatorLockTtlMs,
    idlePauseMs: env.simulatorIdlePauseMs,
    hasActiveViewers: options.hasActiveViewers,
    wicketPushEnabled: Boolean(pushWorker),
    onBallAppended: ({ ball, scoreboard }) => {
      lastBallSeq = ball.seq;
      const score =
        scoreboard.currentInnings === 1
          ? scoreboard.innings1
          : scoreboard.innings2;
      const simMetrics = simulator.metrics;
      console.log(
        `[sim:${ball.matchId}] seq=${ball.seq} cycle=${ball.cycle} inn=${ball.innings} ${ball.over}.${ball.ball}${ball.legalBall ? "" : "*"} runs=${ball.totalRuns}${ball.wicket ? " W" : ""} -> ${score.runs}/${score.wickets} (${score.overs}) [startDt=${simMetrics.lastTickStartIntervalMs ?? "n/a"}ms commitDt=${simMetrics.lastCommittedIntervalMs ?? "n/a"}ms prevTick=${simMetrics.lastTickDurationMs ?? "n/a"}ms]`,
      );
      relay.nudge();
      commentaryWorker?.recordSimulatorBall(ball.seq);
      commentaryWorker?.nudge();
      if (ball.wicket) {
        pushWorker?.nudge();
      }
    },
    onError: (err) => {
      recordError("simulator", err);
    },
  });

  const isIdle = (): boolean =>
    simulator.isPaused && !(options.hasActiveViewers?.() ?? false);

  // Wrap background relay timer: skip idle SQL polling while paused with no viewers
  // so Neon can scale to zero cleanly. Any write or activity triggers `relay.nudge()`.
  let relayTimer: NodeJS.Timeout | null = null;
  const startRelayLoop = (): void => {
    const schedule = () => {
      if (!running) return;
      relayTimer = setTimeout(() => {
        if (!running) return;
        if (isIdle()) {
          schedule();
          return;
        }
        void relay.tick().finally(schedule);
      }, env.outboxPollIntervalMs);
    };
    void relay.tick().finally(schedule);
  };

  let reconciling = false;
  const runReconciliation = async (force = false): Promise<void> => {
    if (!running || reconciling) return;
    if (!force && isIdle()) return;
    reconciling = true;
    reconcileRuns += 1;
    try {
      const res = await reconcileUnsettledOvers(prisma, undefined, {
        onError: (err, group) => {
          recordError(
            "reconciliation",
            `match=${group.matchId} c${group.cycle} i${group.innings} o${group.over}: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      });
      if (res.predictionsSettled > 0) {
        console.log(
          `[predictions] reconciled ${res.predictionsSettled} predictions across ${res.oversSettled} completed over(s).`,
        );
        relay.nudge();
      }
    } catch (err) {
      recordError("reconciliation", err);
    } finally {
      reconciling = false;
    }
  };

  void runReconciliation(true);
  const reconcileIntervalMs = options.reconcileIntervalMs ?? env.reconcileIntervalMs;
  const reconcileInterval = setInterval(() => {
    void runReconciliation();
  }, reconcileIntervalMs);

  let pruningBalls = false;
  let ballRetentionInterval: NodeJS.Timeout | null = null;
  if (env.ballRetention.enabled) {
    const runBallRetentionSweep = async (): Promise<void> => {
      if (!running || pruningBalls || isIdle()) return;
      pruningBalls = true;
      try {
        const deletedCount = await pruneOldCycleBalls(prisma, {
          retentionDays: env.ballRetention.retentionDays,
          keepCompletedCycles: env.ballRetention.keepCompletedCycles,
          batchSize: env.ballRetention.batchSize,
        });
        if (deletedCount > 0) {
          console.log(
            JSON.stringify({
              level: "info",
              event: "balls_pruned",
              deletedCount,
              retentionDays: env.ballRetention.retentionDays,
              keepCompletedCycles: env.ballRetention.keepCompletedCycles,
              batchSize: env.ballRetention.batchSize,
            }),
          );
        }
      } catch (err) {
        recordError("retention", err);
      } finally {
        pruningBalls = false;
      }
    };

    ballRetentionInterval = setInterval(() => {
      void runBallRetentionSweep();
    }, BALL_RETENTION_SWEEP_INTERVAL_MS);
  }

  // Emit concise structured commentary telemetry every 30s while active.
  let commentaryMetricsInterval: NodeJS.Timeout | null = null;
  if (commentaryWorker) {
    commentaryMetricsInterval = setInterval(() => {
      if (!running || isIdle()) return;
      console.log(
        JSON.stringify({
          level: "info",
          event: "commentary_metrics",
          ...commentaryWorker.metrics,
        }),
      );
    }, 30_000);
  }

  // Enable relay.nudge() while driving the fallback timer ourselves so idle
  // polling pauses cleanly when zero viewers are connected.
  relay.start({ enableTimer: false });
  startRelayLoop();
  commentaryWorker?.start();
  pushWorker?.start();
  simulator.start();
  console.log(
    `Krikbuzz Live Worker started (demo="${env.demoMatchId}", sim=${env.simulatorIntervalMs}ms, lockTtl=${env.simulatorLockTtlMs}ms, idlePause=${env.simulatorIdlePauseMs}ms, outboxPoll=${env.outboxPollIntervalMs}ms, reconcile=${reconcileIntervalMs}ms, commentary=${commentaryWorker ? "enabled" : "disabled"}, wicketPush=${pushWorker ? "enabled" : "disabled"}, ballRetention=${env.ballRetention.enabled ? "enabled" : "disabled"}).`,
  );

  const notifyActivity = (): void => {
    const wasPaused = simulator.isPaused;
    simulator.notifyActivity();
    if (wasPaused) {
      relay.nudge();
      commentaryWorker?.resume();
      commentaryWorker?.nudge();
      pushWorker?.nudge();
      void runReconciliation(true);
    }
  };

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    running = false;
    clearInterval(reconcileInterval);
    if (ballRetentionInterval) {
      clearInterval(ballRetentionInterval);
      ballRetentionInterval = null;
    }
    if (commentaryMetricsInterval) {
      clearInterval(commentaryMetricsInterval);
      commentaryMetricsInterval = null;
    }
    if (relayTimer) {
      clearTimeout(relayTimer);
      relayTimer = null;
    }
    await simulator.stop();
    await commentaryWorker?.stop();
    await pushWorker?.stop();
    await relay.stop();
    if (ownsLlm) {
      await llmClient?.close?.().catch(() => undefined);
    }
    if (ownsRedis) {
      await redis.quit().catch(() => undefined);
    }
    if (ownsPrisma) {
      await prisma.$disconnect().catch(() => undefined);
    }
  };

  return {
    status: () => {
      const simMetrics = simulator.metrics;
      const relayMetrics = relay.metrics;
      return {
        running,
        paused: simulator.isPaused,
        isSimulatorLeader: simulator.leader,
        commentaryEnabled: Boolean(commentaryWorker),
        lastError,
        lastBallSeq,
        startedAt,
        metrics: {
          ...simMetrics,
          outboxPolls: relayMetrics.polls,
          outboxPublished: relayMetrics.published,
          reconcileRuns,
        },
        ...(commentaryWorker ? { commentary: commentaryWorker.metrics } : {}),
      };
    },
    notifyActivity,
    stop,
  };
}
