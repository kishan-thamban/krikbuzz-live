import { config as loadDotenv } from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendNextBall,
  createPrismaClient,
  MatchStatus,
  ModerationStatus,
  OutboxStatus,
  PredictionBucket,
  pruneOldCycleBalls,
  UserRole,
  type PrismaClient,
} from "@krikbuzz/db";
import { loadWorkerEnv } from "./env.js";
import { BALL_RETENTION_SWEEP_INTERVAL_MS, startWorkerRuntime } from "./runtime.js";

function assertIsolatedTestDbUrl(): string {
  loadDotenv({ override: false });
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error('NODE_ENV must be "test"');
  }
  const dbUrl = process.env["TEST_DATABASE_URL"];
  if (!dbUrl) {
    throw new Error("TEST_DATABASE_URL is required");
  }
  const dbName = new URL(dbUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL db "${dbName}" must end with "_test"`);
  }
  if (process.env["DATABASE_URL"] && process.env["DATABASE_URL"] === dbUrl) {
    throw new Error("TEST_DATABASE_URL must differ from DATABASE_URL");
  }
  return dbUrl;
}

describe("safe historical ball retention (pruneOldCycleBalls)", () => {
  let prisma: PrismaClient;
  const oldDate = () => new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const recentDate = () => new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

  function makeBallRow(matchId: string, seq: number, cycle: number, timestamp: Date) {
    return {
      matchId,
      seq,
      cycle,
      innings: 1,
      over: 0,
      ball: ((seq - 1) % 6) + 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      batter: "A. Sharma",
      bowler: "K. Singh",
      runs: 1,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      extras: 0,
      totalRuns: 1,
      wicket: false,
      legalBall: true,
      timestamp,
    };
  }

  beforeAll(() => {
    prisma = createPrismaClient(assertIsolatedTestDbUrl());
  });

  beforeEach(async () => {
    await prisma.outboxEvent.deleteMany({});
    await prisma.prediction.deleteMany({});
    await prisma.chatMessage.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await prisma.user.deleteMany({});
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("defaults ball retention to disabled with conservative settings and supports explicit env overrides", () => {
    const defaults = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
    });
    expect(defaults.ballRetention).toEqual({
      enabled: false,
      retentionDays: 7,
      keepCompletedCycles: 1,
      batchSize: 500,
    });

    const enabled = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
      BALL_RETENTION_ENABLED: "true",
      BALL_RETENTION_DAYS: "14",
      BALL_RETENTION_KEEP_COMPLETED_CYCLES: "2",
      BALL_RETENTION_BATCH_SIZE: "250",
    });
    expect(enabled.ballRetention).toEqual({
      enabled: true,
      retentionDays: 14,
      keepCompletedCycles: 2,
      batchSize: 250,
    });
    expect(BALL_RETENTION_SWEEP_INTERVAL_MS).toBeGreaterThanOrEqual(60 * 60 * 1000);
  });

  it("performs zero deletions when worker retention is disabled", async () => {
    await prisma.match.create({
      data: {
        id: "demo",
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 10,
        cycle: 4,
      },
    });
    await prisma.ball.create({ data: makeBallRow("demo", 1, 1, oldDate()) });

    vi.useFakeTimers();
    try {
      const env = loadWorkerEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        REDIS_URL: "redis://localhost:6379/1",
        BALL_RETENTION_ENABLED: "false",
      });
      const fakeRedis = {
        publish: vi.fn().mockResolvedValue(1),
        set: vi.fn().mockResolvedValue(null),
        eval: vi.fn().mockResolvedValue(1),
        quit: vi.fn().mockResolvedValue("OK"),
      } as unknown as Parameters<typeof startWorkerRuntime>[0]["redis"];

      const runtime = startWorkerRuntime({
        env,
        prisma,
        redis: fakeRedis,
        llmClient: null,
        hasActiveViewers: () => false,
      });

      await vi.advanceTimersByTimeAsync(BALL_RETENTION_SWEEP_INTERVAL_MS + 1000);
      await runtime.stop();

      expect(await prisma.ball.count({ where: { matchId: "demo" } })).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes only eligible old settled published balls and protects active/previous cycles, recent balls, predictions, outbox events, and related tables", async () => {
    const user = await prisma.user.create({
      data: {
        email: "ret-fan@test.local",
        name: "Retention Fan",
        passwordHash: "hash-not-used",
        role: UserRole.FAN,
      },
    });

    await prisma.match.create({
      data: {
        id: "demo",
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 20,
        cycle: 5, // active=5, previous=4 -> eligible cycles are <= 3
      },
    });

    // Cycle 1: eligible old balls (seq 1 has only PUBLISHED outbox; seq 2 has settled prediction)
    const b1 = await prisma.ball.create({ data: makeBallRow("demo", 1, 1, oldDate()) });
    const b2 = await prisma.ball.create({ data: makeBallRow("demo", 2, 1, oldDate()) });
    // Cycle 1: recent ball (retained due to age threshold)
    await prisma.ball.create({ data: makeBallRow("demo", 3, 1, recentDate()) });
    // Cycle 1: referenced by PENDING, PROCESSING, and FAILED outbox events (all retained)
    const bPending = await prisma.ball.create({ data: makeBallRow("demo", 4, 1, oldDate()) });
    const bProcessing = await prisma.ball.create({ data: makeBallRow("demo", 5, 1, oldDate()) });
    const bFailed = await prisma.ball.create({ data: makeBallRow("demo", 6, 1, oldDate()) });
    const bCommentaryPending = await prisma.ball.create({
      data: makeBallRow("demo", 7, 1, oldDate()),
    });
    // Cycle 2: has an UNSETTLED prediction -> entire cycle 2 retained
    await prisma.ball.create({ data: makeBallRow("demo", 8, 2, oldDate()) });
    // Cycle 4 (previous) and cycle 5 (active): old timestamps still retained
    await prisma.ball.create({ data: makeBallRow("demo", 9, 4, oldDate()) });
    await prisma.ball.create({ data: makeBallRow("demo", 10, 5, oldDate()) });

    await prisma.prediction.createMany({
      data: [
        {
          userId: user.id,
          matchId: "demo",
          cycle: 1,
          innings: 1,
          over: 0,
          bucket: PredictionBucket.ZERO_TO_FIVE,
          points: 10,
          actualRuns: 2,
          actualBucket: PredictionBucket.ZERO_TO_FIVE,
          settledAt: oldDate(),
        },
        {
          userId: user.id,
          matchId: "demo",
          cycle: 2,
          innings: 1,
          over: 0,
          bucket: PredictionBucket.SIX_TO_TEN,
          points: 0,
          settledAt: null,
        },
      ],
    });

    await prisma.chatMessage.create({
      data: {
        userId: user.id,
        matchId: "demo",
        text: "Great over!",
        moderation: ModerationStatus.APPROVED,
      },
    });

    await prisma.outboxEvent.createMany({
      data: [
        {
          matchId: "demo",
          eventType: "BALL_COMMITTED",
          aggregateId: b1.id,
          seq: b1.seq,
          payload: {},
          status: OutboxStatus.PUBLISHED,
          publishedAt: oldDate(),
        },
        {
          matchId: "demo",
          eventType: "BALL_COMMITTED",
          aggregateId: bPending.id,
          seq: bPending.seq,
          payload: {},
          status: OutboxStatus.PENDING,
        },
        {
          matchId: "demo",
          eventType: "BALL_COMMITTED",
          aggregateId: bProcessing.id,
          seq: bProcessing.seq,
          payload: {},
          status: OutboxStatus.PROCESSING,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
        {
          matchId: "demo",
          eventType: "BALL_COMMITTED",
          aggregateId: bFailed.id,
          seq: bFailed.seq,
          payload: {},
          status: OutboxStatus.FAILED,
          attempts: 10,
        },
        {
          matchId: "demo",
          eventType: "COMMENTARY_UPDATED",
          aggregateId: bCommentaryPending.id,
          seq: null,
          payload: {},
          status: OutboxStatus.PENDING,
        },
      ],
    });

    const deleted = await pruneOldCycleBalls(prisma, {
      retentionDays: 7,
      keepCompletedCycles: 1,
      batchSize: 500,
    });
    expect(deleted).toBe(2); // Only b1 and b2 deleted!

    const remainingSeqs = (
      await prisma.ball.findMany({ where: { matchId: "demo" }, orderBy: { seq: "asc" } })
    ).map((b) => b.seq);
    expect(remainingSeqs).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    // Idempotent second run deletes nothing.
    expect(
      await pruneOldCycleBalls(prisma, {
        retentionDays: 7,
        keepCompletedCycles: 1,
        batchSize: 500,
      }),
    ).toBe(0);

    // Match counters, predictions, chat messages, and outbox events are completely untouched.
    const match = await prisma.match.findUnique({ where: { id: "demo" } });
    expect(match?.cycle).toBe(5);
    expect(match?.nextSeq).toBe(20);
    expect(await prisma.prediction.count()).toBe(2);
    expect(await prisma.chatMessage.count()).toBe(1);
    expect(await prisma.outboxEvent.count()).toBe(5);
    expect(b2.seq).toBe(2);
  });

  it("respects batchSize, handles concurrent sweeps via advisory lock, and does not interfere with concurrent live appends", async () => {
    await prisma.match.create({
      data: {
        id: "demo",
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 10,
        cycle: 4,
      },
    });

    // Insert 5 eligible old cycle-1 balls.
    await prisma.ball.createMany({
      data: [1, 2, 3, 4, 5].map((seq) => makeBallRow("demo", seq, 1, oldDate())),
    });

    // 1) Deterministic advisory lock test: while another transaction holds the lock,
    // pruneOldCycleBalls returns 0 immediately without blocking or deleting rows.
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((res) => {
      releaseLock = res;
    });
    let markLockHeld!: () => void;
    const lockHeld = new Promise<void>((res) => {
      markLockHeld = res;
    });

    const lockHolder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtext('krikbuzz:prune_old_cycle_balls')) AS locked`;
      markLockHeld();
      await lockGate;
    });

    await lockHeld;
    const skippedWhileLocked = await pruneOldCycleBalls(prisma, {
      retentionDays: 7,
      keepCompletedCycles: 1,
      batchSize: 2,
    });
    expect(skippedWhileLocked).toBe(0);
    expect(await prisma.ball.count({ where: { matchId: "demo", cycle: 1 } })).toBe(5);
    releaseLock();
    await lockHolder;

    // 2) Concurrent sweep + live append on cycle 4: batchSize=2 strictly respected
    // and newly appended live-cycle ball is completely untouched.
    const [deleted, appended] = await Promise.all([
      pruneOldCycleBalls(prisma, {
        retentionDays: 7,
        keepCompletedCycles: 1,
        batchSize: 2,
      }),
      appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 }),
    ]);

    expect(deleted).toBe(2);
    expect(appended.ball.cycle).toBe(4);
    expect(appended.ball.seq).toBe(10);

    expect(await prisma.ball.count({ where: { matchId: "demo", cycle: 1 } })).toBe(3);
    const liveBall = await prisma.ball.findUnique({ where: { id: appended.ball.id } });
    expect(liveBall?.seq).toBe(10);
    expect(liveBall?.cycle).toBe(4);

    // Subsequent batches drain cleanly: 2 more, then 1, then 0 (idempotent).
    expect(
      await pruneOldCycleBalls(prisma, { retentionDays: 7, keepCompletedCycles: 1, batchSize: 2 }),
    ).toBe(2);
    expect(
      await pruneOldCycleBalls(prisma, { retentionDays: 7, keepCompletedCycles: 1, batchSize: 2 }),
    ).toBe(1);
    expect(
      await pruneOldCycleBalls(prisma, { retentionDays: 7, keepCompletedCycles: 1, batchSize: 2 }),
    ).toBe(0);
  });
});
