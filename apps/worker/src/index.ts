import { createPrismaClient, reconcileUnsettledOvers } from "@krikbuzz/db";
import { createOpenAiCompatibleLlmClient, type LlmClient } from "@krikbuzz/shared";
import { Redis } from "ioredis";
import { CommentaryWorker } from "./commentary.js";
import { loadWorkerEnv } from "./env.js";
import { OutboxRelay } from "./outboxRelay.js";
import { DemoMatchSimulator } from "./simulator.js";

function main(): void {
  const env = loadWorkerEnv();
  const prisma = createPrismaClient(env.databaseUrl);
  const redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
  });

  redis.on("error", (err: Error) => {
    console.error("Worker Redis error:", err.message);
  });

  const llmClient: LlmClient | null =
    env.commentary.enabled && env.llm
      ? createOpenAiCompatibleLlmClient(env.llm)
      : null;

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
      console.error(
        `[outbox] error${event ? ` (id=${event.id} seq=${event.seq ?? "null"})` : ""}:`,
        err instanceof Error ? err.message : err,
      );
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
          console.error(
            `[commentary] error${ball ? ` (match=${ball.matchId} seq=${ball.seq})` : ""}:`,
            err instanceof Error ? err.message : err,
          );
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
      const score =
        scoreboard.currentInnings === 1
          ? scoreboard.innings1
          : scoreboard.innings2;
      console.log(
        `[sim:${ball.matchId}] seq=${ball.seq} cycle=${ball.cycle} inn=${ball.innings} ${ball.over}.${ball.ball}${ball.legalBall ? "" : "*"} runs=${ball.totalRuns}${ball.wicket ? " W" : ""} -> ${score.runs}/${score.wickets} (${score.overs})`,
      );
      // Prompt immediate outbox flush for low delivery latency.
      relay.nudge();
      commentaryWorker?.nudge();
    },
    onError: (err) => {
      console.error("[sim] error:", err);
    },
  });

  // Restart-safe + periodic settlement sweep so transient DB glitches never leave
  // completed overs permanently unsettled until the next worker restart.
  let reconciling = false;
  const runReconciliation = async (): Promise<void> => {
    if (reconciling) return;
    reconciling = true;
    try {
      const res = await reconcileUnsettledOvers(prisma, undefined, {
        onError: (err, group) => {
          console.error(
            `[predictions] reconciliation failed for ${group.matchId} c${group.cycle} i${group.innings} o${group.over}:`,
            err,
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
      console.error("[predictions] reconciliation sweep error:", err);
    } finally {
      reconciling = false;
    }
  };

  void runReconciliation();
  const reconcileInterval = setInterval(() => {
    void runReconciliation();
  }, 30_000);

  relay.start();
  commentaryWorker?.start();
  simulator.start();
  console.log(
    `Krikbuzz Live Worker started (demo match "${env.demoMatchId}", interval ${env.simulatorIntervalMs}ms, outbox poll ${env.outboxPollIntervalMs}ms, commentary ${commentaryWorker ? "enabled" : "disabled"}).`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Worker received ${signal}, shutting down...`);
    clearInterval(reconcileInterval);
    await simulator.stop();
    await commentaryWorker?.stop();
    await llmClient?.close?.();
    await relay.stop();
    await redis.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main();
