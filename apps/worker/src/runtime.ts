import { createPrismaClient, reconcileUnsettledOvers, type PrismaClient } from "@krikbuzz/db";
import { createOpenAiCompatibleLlmClient, type LlmClient } from "@krikbuzz/shared";
import { Redis } from "ioredis";
import { CommentaryWorker } from "./commentary.js";
import type { WorkerEnv } from "./env.js";
import { OutboxRelay } from "./outboxRelay.js";
import { DemoMatchSimulator } from "./simulator.js";

export type WorkerComponent =
  | "simulator"
  | "outbox"
  | "commentary"
  | "reconciliation";

export interface WorkerRuntimeStatus {
  running: boolean;
  isSimulatorLeader: boolean;
  commentaryEnabled: boolean;
  lastError: { component: WorkerComponent; message: string; at: string } | null;
  lastBallSeq: number | null;
  startedAt: string;
}

export interface WorkerRuntime {
  readonly status: () => WorkerRuntimeStatus;
  readonly stop: () => Promise<void>;
}

export interface StartWorkerRuntimeOptions {
  env: WorkerEnv;
  /** Optional shared Prisma client (e.g., embedded free-tier mode). If omitted, created & closed by runtime. */
  prisma?: PrismaClient;
  /** Optional shared Redis command client (must NOT be a subscriber connection). */
  redis?: Redis;
  /** Optional shared LLM client. */
  llmClient?: LlmClient | null;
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
  const llmClient: LlmClient | null =
    options.llmClient !== undefined
      ? env.commentary.enabled
        ? options.llmClient
        : null
      : env.commentary.enabled && env.llm
        ? createOpenAiCompatibleLlmClient(env.llm)
        : null;

  let running = true;
  let lastError: WorkerRuntimeStatus["lastError"] = null;
  let lastBallSeq: number | null = null;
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
      console.log(
        `[outbox] published ${event.eventType} seq=${event.seq ?? "null"} -> ${channel}`,
      );
    },
    onError: (err, event) => {
      const detail = event
        ? `id=${event.id} seq=${event.seq ?? "null"}: ${err instanceof Error ? err.message : String(err)}`
        : err;
      recordError("outbox", detail);
    },
  });

  const commentaryWorker = llmClient
    ? new CommentaryWorker({
        prisma,
        llm: llmClient,
        pollIntervalMs: env.commentary.pollIntervalMs,
        batchSize: env.commentary.batchSize,
        retryBaseMs: env.commentary.retryBaseMs,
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

  const simulator = new DemoMatchSimulator({
    prisma,
    redis,
    matchId: env.demoMatchId,
    intervalMs: env.simulatorIntervalMs,
    lockTtlMs: env.simulatorLockTtlMs,
    onBallAppended: ({ ball, scoreboard }) => {
      lastBallSeq = ball.seq;
      const score =
        scoreboard.currentInnings === 1
          ? scoreboard.innings1
          : scoreboard.innings2;
      console.log(
        `[sim:${ball.matchId}] seq=${ball.seq} cycle=${ball.cycle} inn=${ball.innings} ${ball.over}.${ball.ball}${ball.legalBall ? "" : "*"} runs=${ball.totalRuns}${ball.wicket ? " W" : ""} -> ${score.runs}/${score.wickets} (${score.overs})`,
      );
      relay.nudge();
      commentaryWorker?.nudge();
    },
    onError: (err) => {
      recordError("simulator", err);
    },
  });

  let reconciling = false;
  const runReconciliation = async (): Promise<void> => {
    if (!running || reconciling) return;
    reconciling = true;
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

  void runReconciliation();
  const reconcileInterval = setInterval(() => {
    void runReconciliation();
  }, options.reconcileIntervalMs ?? 30_000);

  relay.start();
  commentaryWorker?.start();
  simulator.start();
  console.log(
    `Krikbuzz Live Worker started (demo match "${env.demoMatchId}", interval ${env.simulatorIntervalMs}ms, outbox poll ${env.outboxPollIntervalMs}ms, commentary ${commentaryWorker ? "enabled" : "disabled"}).`,
  );

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    running = false;
    clearInterval(reconcileInterval);
    await simulator.stop();
    await commentaryWorker?.stop();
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
    status: () => ({
      running,
      isSimulatorLeader: simulator.leader,
      commentaryEnabled: Boolean(commentaryWorker),
      lastError,
      lastBallSeq,
      startedAt,
    }),
    stop,
  };
}
