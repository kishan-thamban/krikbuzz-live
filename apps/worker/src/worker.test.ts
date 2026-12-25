import { config as loadDotenv } from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendNextBall,
  claimBallOutboxEvents,
  claimNonBallOutboxEvents,
  computeOutboxBackoffSeconds,
  createPrismaClient,
  markOutboxFailed,
  markOutboxPublished,
  MAX_OUTBOX_BACKOFF_SECONDS,
  MatchStatus,
  OutboxStatus,
  prunePublishedOutboxEvents,
  type PrismaClient,
} from "@krikbuzz/db";
import { getBallEventKey, getMatchEventsChannel } from "@krikbuzz/shared";
import { Redis } from "ioredis";
import { loadWorkerEnv } from "./env.js";
import { OutboxRelay } from "./outboxRelay.js";
import { DemoMatchSimulator } from "./simulator.js";

function assertIsolatedTestEnv(): { dbUrl: string; redisUrl: string } {
  loadDotenv({ override: false });
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error('NODE_ENV must be "test"');
  }
  const dbUrl = process.env["TEST_DATABASE_URL"];
  const redisUrl = process.env["TEST_REDIS_URL"];
  if (!dbUrl || !redisUrl) {
    throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required");
  }
  const dbName = new URL(dbUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL db "${dbName}" must end with "_test"`);
  }
  if (process.env["DATABASE_URL"] && process.env["DATABASE_URL"] === dbUrl) {
    throw new Error("TEST_DATABASE_URL must differ from DATABASE_URL");
  }
  if (process.env["REDIS_URL"]) {
    const devR = new URL(process.env["REDIS_URL"]);
    const testR = new URL(redisUrl);
    const devId = `${devR.hostname}:${devR.port || "6379"}/${devR.pathname.replace(/^\//, "") || "0"}`;
    const testId = `${testR.hostname}:${testR.port || "6379"}/${testR.pathname.replace(/^\//, "") || "0"}`;
    if (devId === testId) {
      throw new Error("TEST_REDIS_URL must be isolated from REDIS_URL");
    }
  }
  return { dbUrl, redisUrl };
}

describe("demo simulator and transactional outbox relay", () => {
  let prisma: PrismaClient;
  let redis: Redis;
  let redisSub: Redis;
  const matchId = "demo";

  beforeAll(() => {
    const { dbUrl, redisUrl } = assertIsolatedTestEnv();
    prisma = createPrismaClient(dbUrl);
    redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    redisSub = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
  });

  beforeEach(async () => {
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await redis.flushdb();
  });

  afterAll(async () => {
    await redisSub.quit();
    await redis.quit();
    await prisma.$disconnect();
  });

  it("resumes simulator from PostgreSQL state across restarts without resetting nextSeq", async () => {
    const sim1 = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 1000,
      lockTtlMs: 5000,
      ownerId: "worker-1",
      rng: () => 0.1,
    });

    const b1 = await sim1.tick();
    const b2 = await sim1.tick();
    const b3 = await sim1.tick();
    await sim1.stop();

    expect([b1?.ball.seq, b2?.ball.seq, b3?.ball.seq]).toEqual([1, 2, 3]);

    // Brand-new simulator instance simulates full worker process restart
    const sim2 = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 1000,
      lockTtlMs: 5000,
      ownerId: "worker-2",
      rng: () => 0.1,
    });
    const b4 = await sim2.tick();
    await sim2.stop();

    expect(b4?.ball.seq).toBe(4);
    expect(b4?.ball.cycle).toBe(1);
    expect(await prisma.ball.count({ where: { matchId } })).toBe(4);
  });

  it("prevents duplicate simulator instances via Redis leader lock and fails over cleanly", async () => {
    const sim1 = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 1000,
      lockTtlMs: 5000,
      ownerId: "leader-1",
      rng: () => 0.1,
    });
    const sim2 = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 1000,
      lockTtlMs: 5000,
      ownerId: "standby-2",
      rng: () => 0.1,
    });

    const first = await sim1.tick();
    const blocked = await sim2.tick();
    expect(first?.ball.seq).toBe(1);
    expect(blocked).toBeNull();
    expect(sim1.leader).toBe(true);
    expect(sim2.leader).toBe(false);

    // Stop leader -> standby acquires lock and continues at seq 2
    await sim1.stop();
    const takeover = await sim2.tick();
    expect(takeover?.ball.seq).toBe(2);
    expect(sim2.leader).toBe(true);
    await sim2.stop();
    expect(sim2.leader).toBe(false);
  });

  it("prevents duplicate claims across simultaneous relay workers", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    const [claimA, claimB] = await Promise.all([
      claimBallOutboxEvents(prisma, {
        workerId: "relay-a",
        leaseSeconds: 30,
        limit: 10,
      }),
      claimBallOutboxEvents(prisma, {
        workerId: "relay-b",
        leaseSeconds: 30,
        limit: 10,
      }),
    ]);

    const totalClaims = claimA.length + claimB.length;
    expect(totalClaims).toBe(1);
    const claimed = [...claimA, ...claimB][0]!;
    expect(claimed.seq).toBe(1);
  });

  it("recovers expired leases and fences stale workers from overwriting newer state", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    const [claimA] = await claimBallOutboxEvents(prisma, {
      workerId: "worker-a",
      leaseSeconds: 30,
      limit: 5,
    });
    expect(claimA?.attempts).toBe(1);

    // Simulate worker-a crash -> lease expires
    await prisma.outboxEvent.update({
      where: { id: claimA!.id },
      data: { leaseExpiresAt: new Date(Date.now() - 5000) },
    });

    const [claimB] = await claimBallOutboxEvents(prisma, {
      workerId: "worker-b",
      leaseSeconds: 30,
      limit: 5,
    });
    expect(claimB?.leaseOwner).toBe("worker-b");
    expect(claimB?.attempts).toBe(2);

    // Stale worker-a tries to publish/fail -> MUST update 0 rows!
    const stalePublish = await markOutboxPublished(prisma, {
      id: claimA!.id,
      leaseOwner: claimA!.leaseOwner,
      attempts: claimA!.attempts,
    });
    const staleFail = await markOutboxFailed(
      prisma,
      {
        id: claimA!.id,
        leaseOwner: claimA!.leaseOwner,
        attempts: claimA!.attempts,
      },
      { errorMessage: "stale error", maxAttempts: 5, baseBackoffMs: 100 },
    );
    expect(stalePublish).toBe(false);
    expect(staleFail).toBe(false);

    // Current lease holder worker-b succeeds cleanly
    const validPublish = await markOutboxPublished(prisma, {
      id: claimB!.id,
      leaseOwner: claimB!.leaseOwner,
      attempts: claimB!.attempts,
    });
    expect(validPublish).toBe(true);
  });

  it("blocks later ball seq events while an earlier seq fails, yet publishes non-ball events", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    const ball1 = await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    // Non-ball event (seq IS NULL) must NOT be blocked by ball seq 1 failure
    await prisma.outboxEvent.create({
      data: {
        matchId,
        eventType: "CHAT_APPROVED",
        aggregateId: "chat-1",
        seq: null,
        payload: { type: "chat", text: "Hello!" },
        status: OutboxStatus.PENDING,
      },
    });

    const publishedPayloads: string[] = [];
    const flakyRedis = {
      async publish(_channel: string, message: string): Promise<number> {
        const parsed = JSON.parse(message) as { type: string; seq?: number };
        if (parsed.type === "ball" && parsed.seq === 1) {
          throw new Error("Transient Redis outage for seq 1");
        }
        publishedPayloads.push(message);
        return 1;
      },
    };

    const relay = new OutboxRelay({
      prisma,
      redis: flakyRedis,
      maxAttempts: 2,
      baseBackoffMs: 10,
      pollIntervalMs: 50,
    });

    // Attempt 1 fails -> seq 1 back to PENDING with backoff; seq 2 NOT published; chat IS published!
    await relay.tick();
    const seq1After1 = await prisma.outboxEvent.findUnique({
      where: { id: ball1.outboxEventId },
    });
    expect(seq1After1?.status).toBe(OutboxStatus.PENDING);
    expect(seq1After1?.attempts).toBe(1);
    expect(publishedPayloads).toHaveLength(1);
    expect(JSON.parse(publishedPayloads[0]!).type).toBe("chat");

    // Force backoff elapsed -> attempt 2 exhausts maxAttempts -> seq 1 becomes FAILED
    await prisma.outboxEvent.update({
      where: { id: ball1.outboxEventId },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    await relay.tick();

    const seq1Failed = await prisma.outboxEvent.findUnique({
      where: { id: ball1.outboxEventId },
    });
    expect(seq1Failed?.status).toBe(OutboxStatus.FAILED);

    // Next tick: seq 2 MUST still remain PENDING & blocked behind FAILED seq 1!
    const blockedClaim = await claimBallOutboxEvents(prisma, {
      workerId: "checker",
      leaseSeconds: 30,
      limit: 10,
    });
    expect(blockedClaim).toHaveLength(0);

    // Verify independent non-ball claimer returns empty since chat was already published
    expect(
      await claimNonBallOutboxEvents(prisma, {
        workerId: "checker",
        leaseSeconds: 30,
        limit: 10,
      }),
    ).toHaveLength(0);
  });

  it("publishes events to Redis channel in strict seq order and marks PUBLISHED only after publish", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    const channel = getMatchEventsChannel(matchId);
    const received: Array<{ type: string; seq: number }> = [];
    await redisSub.subscribe(channel);
    redisSub.on("message", (_ch, msg) => {
      received.push(JSON.parse(msg) as { type: string; seq: number });
    });

    const relay = new OutboxRelay({
      prisma,
      redis,
      pollIntervalMs: 50,
    });

    await relay.tick(); // Publishes seq 1
    await relay.tick(); // Publishes seq 2

    await new Promise((r) => setTimeout(r, 100));
    expect(received.map((e) => e.seq)).toEqual([1, 2]);
    expect(received.every((e) => e.type === "ball")).toBe(true);

    const remaining = await prisma.outboxEvent.count({
      where: { matchId, status: { not: OutboxStatus.PUBLISHED } },
    });
    expect(remaining).toBe(0);
    await redisSub.unsubscribe(channel);
  });

  it("never prunes PENDING, PROCESSING, FAILED, or recent PUBLISHED outbox events", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    await prisma.outboxEvent.createMany({
      data: [
        {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "b1",
          seq: 1,
          payload: {},
          status: OutboxStatus.PUBLISHED,
          publishedAt: tenDaysAgo,
        },
        {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "b2",
          seq: 2,
          payload: {},
          status: OutboxStatus.PUBLISHED,
          publishedAt: oneDayAgo,
        },
        {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "b3",
          seq: 3,
          payload: {},
          status: OutboxStatus.PENDING,
          createdAt: tenDaysAgo,
        },
        {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "b4",
          seq: 4,
          payload: {},
          status: OutboxStatus.FAILED,
          createdAt: tenDaysAgo,
        },
        {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "b5",
          seq: 5,
          payload: {},
          status: OutboxStatus.PROCESSING,
          leaseOwner: "active-worker",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          createdAt: tenDaysAgo,
        },
      ],
    });

    const deleted = await prunePublishedOutboxEvents(prisma, {
      retentionDays: 7,
      batchSize: 1000,
    });
    expect(deleted).toBe(1);

    const remainingSeqs = (
      await prisma.outboxEvent.findMany({ orderBy: { seq: "asc" } })
    ).map((r) => r.seq);
    expect(remainingSeqs).toEqual([2, 3, 4, 5]);
  });

  it("handles publish-before-crash duplicate retry safely with stable event identity", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    const appended = await appendNextBall(prisma, {
      matchId,
      autoLoop: true,
      rng: () => 0.1,
    });

    const channel = getMatchEventsChannel(matchId);
    const rawPublished: Array<{ eventId?: string; matchId: string; seq: number }> = [];
    await redisSub.subscribe(channel);
    redisSub.on("message", (_ch, msg) => {
      rawPublished.push(
        JSON.parse(msg) as { eventId?: string; matchId: string; seq: number },
      );
    });

    // Worker 1 claims seq=1, publishes to Redis, then CRASHES before markOutboxPublished
    const [claim1] = await claimBallOutboxEvents(prisma, {
      workerId: "crash-worker-1",
      leaseSeconds: 30,
      limit: 5,
    });
    await redis.publish(channel, JSON.stringify(claim1!.payload));

    // Simulate lease expiry without acknowledgement
    await prisma.outboxEvent.update({
      where: { id: claim1!.id },
      data: { leaseExpiresAt: new Date(Date.now() - 5000) },
    });

    // Worker 2 reclaims and republishes via OutboxRelay -> succeeds and marks PUBLISHED
    const relay2 = new OutboxRelay({
      prisma,
      redis,
      workerId: "recovery-worker-2",
    });
    await relay2.tick();
    await new Promise((r) => setTimeout(r, 100));

    // Redis received 2 publications, both carrying the identical stable identity
    expect(rawPublished).toHaveLength(2);
    const expectedKey = getBallEventKey(matchId, 1);
    expect(rawPublished[0]?.eventId).toBe(expectedKey);
    expect(rawPublished[1]?.eventId).toBe(expectedKey);

    // Consumer deduplicating by (matchId, seq) delivers strictly once
    const deliveredKeys = new Set<string>();
    const deliveredSeqs: number[] = [];
    for (const evt of rawPublished) {
      const key = evt.eventId ?? getBallEventKey(evt.matchId, evt.seq);
      if (!deliveredKeys.has(key)) {
        deliveredKeys.add(key);
        deliveredSeqs.push(evt.seq);
      }
    }
    expect(deliveredSeqs).toEqual([1]);

    const finalRow = await prisma.outboxEvent.findUnique({
      where: { id: appended.outboxEventId },
    });
    expect(finalRow?.status).toBe(OutboxStatus.PUBLISHED);
    expect(finalRow?.attempts).toBe(2);

    await redisSub.unsubscribe(channel);
  });

  it("renews simulator lock at ~TTL/2 and drops leadership cleanly if lock is lost", async () => {
    let fakeNow = 1_000_000;
    const sim = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 3000,
      lockTtlMs: 30_000,
      lockRenewIntervalMs: 15_000,
      ownerId: "leader-renew-test",
      now: () => fakeNow,
      rng: () => 0.1,
    });

    // Tick 1 (t=0): acquires lock, does not renew yet
    expect((await sim.tick())?.ball.seq).toBe(1);
    expect(sim.metrics.lockAcquires).toBe(1);
    expect(sim.metrics.lockRenewals).toBe(0);

    // Ticks at t=3s, t=6s, t=12s: skip Redis renew!
    fakeNow += 3_000;
    expect((await sim.tick())?.ball.seq).toBe(2);
    fakeNow += 9_000;
    expect((await sim.tick())?.ball.seq).toBe(3);
    expect(sim.metrics.lockRenewals).toBe(0);

    // Tick at t=15s: crosses TTL/2, renews lock once
    fakeNow += 3_000;
    expect((await sim.tick())?.ball.seq).toBe(4);
    expect(sim.metrics.lockRenewals).toBe(1);

    // Simulate another worker taking over the lock after expiry
    await redis.set(`sim:lock:${matchId}`, "other-leader", "PX", 30_000);
    fakeNow += 15_000;
    const aborted = await sim.tick();
    expect(aborted).toBeNull();
    expect(sim.leader).toBe(false);
    expect(await prisma.ball.count({ where: { matchId } })).toBe(4);

    // Original leader cannot re-acquire while other-leader holds it
    expect(await sim.tick()).toBeNull();

    // Once other-leader lock expires/clears, takeover succeeds seamlessly
    await redis.del(`sim:lock:${matchId}`);
    expect((await sim.tick())?.ball.seq).toBe(5);
    expect(sim.leader).toBe(true);
    await sim.stop();
  });

  it("initializes demo match once on leadership and recovers if match row is removed", async () => {
    const sim = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 3000,
      lockTtlMs: 30_000,
      ownerId: "leader-recover",
      rng: () => 0.1,
    });

    let upsertCalls = 0;
    const origEnsure = sim.ensureDemoMatchExists.bind(sim);
    sim.ensureDemoMatchExists = async () => {
      upsertCalls += 1;
      await origEnsure();
    };

    expect((await sim.tick())?.ball.seq).toBe(1);
    expect((await sim.tick())?.ball.seq).toBe(2);
    expect((await sim.tick())?.ball.seq).toBe(3);
    expect(upsertCalls).toBe(1);

    // Unexpectedly delete match row; simulator detects MatchNotFoundError and recovers
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.delete({ where: { id: matchId } });

    const recovered = await sim.tick();
    expect(recovered?.ball.seq).toBe(1);
    expect(upsertCalls).toBe(2);
    expect(sim.metrics.matchRecoveries).toBe(1);
    await sim.stop();
  });

  it("pauses after idle timeout releasing lock, keeps running with viewers, and resumes on activity", async () => {
    let fakeNow = 2_000_000;
    let viewers = 0;
    const sim = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 3000,
      lockTtlMs: 30_000,
      idlePauseMs: 300_000,
      hasActiveViewers: () => viewers > 0,
      now: () => fakeNow,
      ownerId: "leader-idle",
      rng: () => 0.1,
    });

    expect((await sim.tick())?.ball.seq).toBe(1);
    expect(sim.isPaused).toBe(false);
    expect(sim.leader).toBe(true);

    // Active viewer present past 5 min -> keeps ticking!
    viewers = 1;
    fakeNow += 310_000;
    expect((await sim.tick())?.ball.seq).toBe(2);
    expect(sim.isPaused).toBe(false);

    // Viewer disconnects; after 5 min idle -> pauses & releases lock cleanly
    viewers = 0;
    fakeNow += 300_000;
    expect(await sim.tick()).toBeNull();
    expect(sim.isPaused).toBe(true);
    expect(sim.leader).toBe(false);
    expect(await redis.get(`sim:lock:${matchId}`)).toBeNull();
    expect(sim.metrics.idlePauses).toBe(1);

    // Subsequent ticks while paused do nothing (zero DB/Redis work)
    fakeNow += 60_000;
    expect(await sim.tick()).toBeNull();
    expect(await prisma.ball.count({ where: { matchId } })).toBe(2);

    // New viewer/API activity resumes cleanly without resetting seq
    sim.notifyActivity();
    expect(sim.isPaused).toBe(false);
    expect(sim.metrics.idleResumes).toBe(1);
    expect((await sim.tick())?.ball.seq).toBe(3);
    await sim.stop();
  });

  it("queues a follow-up outbox tick when nudge() arrives during an in-flight tick", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        nextSeq: 1,
        cycle: 1,
      },
    });
    const b1 = await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    let publishCount = 0;
    let triggerNudgeDuringFirstPublish = true;
    let b2Created = false;
    const relayRef: { current: OutboxRelay | null } = { current: null };

    const relay = new OutboxRelay({
      prisma,
      redis: {
        async publish() {
          publishCount += 1;
          if (triggerNudgeDuringFirstPublish) {
            triggerNudgeDuringFirstPublish = false;
            await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.2 });
            b2Created = true;
            // Nudge arrives WHILE tick() is in flight!
            relayRef.current?.nudge();
          }
          return 1;
        },
      },
      pollIntervalMs: 10_000,
      workerId: "nudge-test-worker",
    });
    relayRef.current = relay;
    relay.start({ enableTimer: false });

    await relay.tick();
    // Wait briefly for the queued follow-up tick (far less than 10s fallback poll!)
    await new Promise((r) => setTimeout(r, 150));
    await relay.stop();

    expect(b2Created).toBe(true);
    expect(publishCount).toBe(2);
    const remaining = await prisma.outboxEvent.count({
      where: { matchId, status: { not: OutboxStatus.PUBLISHED } },
    });
    expect(remaining).toBe(0);
    expect(b1.ball.seq).toBe(1);
  });

  it("defaults outbox retry config to 10 attempts and 2000ms base backoff with 300s cap and supports env overrides", () => {
    const defaults = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
    });
    expect(defaults.outboxMaxAttempts).toBe(10);
    expect(defaults.outboxBackoffBaseMs).toBe(2000);
    expect(MAX_OUTBOX_BACKOFF_SECONDS).toBe(300);

    const overridden = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
      OUTBOX_MAX_ATTEMPTS: "7",
      OUTBOX_BACKOFF_BASE_MS: "1500",
    });
    expect(overridden.outboxMaxAttempts).toBe(7);
    expect(overridden.outboxBackoffBaseMs).toBe(1500);

    const schedule = Array.from({ length: 9 }, (_, i) =>
      computeOutboxBackoffSeconds(i + 1, defaults.outboxBackoffBaseMs),
    );
    expect(schedule).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300]);
    expect(schedule.reduce((sum, s) => sum + s, 0)).toBe(810);
  });

  it("retries transient Redis failures with exponential backoff before succeeding, and transitions to FAILED on attempt 10", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
    const b1 = await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    // 1) Transient failure on attempt 1 -> PENDING with ~2s backoff, succeeds on attempt 2
    let shouldFail = true;
    const published: string[] = [];
    const relay = new OutboxRelay({
      prisma,
      redis: {
        async publish(_ch, msg) {
          if (shouldFail) {
            shouldFail = false;
            throw new Error("Transient Redis TLS reset");
          }
          published.push(String(msg));
          return 1;
        },
      },
      pollIntervalMs: 10_000,
    });

    const beforeTick = Date.now();
    await relay.tick();
    const afterAttempt1 = await prisma.outboxEvent.findUnique({
      where: { id: b1.outboxEventId },
    });
    expect(afterAttempt1?.status).toBe(OutboxStatus.PENDING);
    expect(afterAttempt1?.attempts).toBe(1);
    const delayMs = afterAttempt1!.availableAt.getTime() - beforeTick;
    expect(delayMs).toBeGreaterThanOrEqual(1500);
    expect(delayMs).toBeLessThanOrEqual(5000);

    // Move past backoff window -> attempt 2 succeeds with identical eventId
    await prisma.outboxEvent.update({
      where: { id: b1.outboxEventId },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    await relay.tick();
    const afterAttempt2 = await prisma.outboxEvent.findUnique({
      where: { id: b1.outboxEventId },
    });
    expect(afterAttempt2?.status).toBe(OutboxStatus.PUBLISHED);
    expect(afterAttempt2?.attempts).toBe(2);
    expect(published).toHaveLength(1);
    expect(JSON.parse(published[0]!).eventId).toBe(getBallEventKey(matchId, 1));

    // 2) Verify default maxAttempts = 10 stays PENDING through attempt 9 and becomes FAILED at attempt 10
    const b2 = await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });
    const alwaysFailRelay = new OutboxRelay({
      prisma,
      redis: {
        async publish() {
          throw new Error("Sustained Redis outage");
        },
      },
      pollIntervalMs: 10_000,
    });

    for (let attempt = 1; attempt <= 9; attempt++) {
      await prisma.outboxEvent.update({
        where: { id: b2.outboxEventId },
        data: { availableAt: new Date(Date.now() - 1000) },
      });
      await alwaysFailRelay.tick();
      const row = await prisma.outboxEvent.findUnique({ where: { id: b2.outboxEventId } });
      expect(row?.attempts).toBe(attempt);
      expect(row?.status).toBe(OutboxStatus.PENDING);
    }

    await prisma.outboxEvent.update({
      where: { id: b2.outboxEventId },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    await alwaysFailRelay.tick();
    const finalRow = await prisma.outboxEvent.findUnique({ where: { id: b2.outboxEventId } });
    expect(finalRow?.attempts).toBe(10);
    expect(finalRow?.status).toBe(OutboxStatus.FAILED);
  });

  it("fails fast to FAILED on malformed payload without consuming extended retry budget, while preserving fencing and head-of-line order", async () => {
    await prisma.match.create({
      data: {
        id: matchId,
        name: "Demo",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 2,
        cycle: 1,
      },
    });
    const bad = await prisma.outboxEvent.create({
      data: {
        matchId,
        eventType: "BALL_COMMITTED",
        aggregateId: "bad-ball",
        seq: 1,
        payload: ["not", "an", "object"],
        status: OutboxStatus.PENDING,
      },
    });
    await appendNextBall(prisma, { matchId, autoLoop: true, rng: () => 0.1 });

    let publishCalls = 0;
    const relay = new OutboxRelay({
      prisma,
      redis: {
        async publish() {
          publishCalls += 1;
          return 1;
        },
      },
      maxAttempts: 10,
      baseBackoffMs: 2000,
    });

    await relay.tick();
    expect(publishCalls).toBe(0);

    const badAfter = await prisma.outboxEvent.findUnique({ where: { id: bad.id } });
    expect(badAfter?.status).toBe(OutboxStatus.FAILED);
    expect(badAfter?.attempts).toBe(1);
    expect(badAfter?.lastError).toContain("Malformed outbox event payload");

    // Stale fence cannot overwrite a permanent failure either
    const staleOverwrite = await markOutboxFailed(
      prisma,
      { id: bad.id, leaseOwner: "wrong-worker", attempts: 1 },
      { errorMessage: "stale", maxAttempts: 10, baseBackoffMs: 2000, permanent: true },
    );
    expect(staleOverwrite).toBe(false);

    // Later seq 2 stays strictly blocked behind FAILED seq 1
    expect(
      await claimBallOutboxEvents(prisma, {
        workerId: "checker",
        leaseSeconds: 30,
        limit: 10,
      }),
    ).toHaveLength(0);

    // Deterministic JSON.stringify throw (circular reference) also fails fast on attempt 1
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const circRow = await prisma.outboxEvent.create({
      data: {
        matchId,
        eventType: "CHAT_APPROVED",
        aggregateId: "circ-chat",
        seq: null,
        payload: {},
        status: OutboxStatus.PROCESSING,
        leaseOwner: "circ-worker",
        leaseExpiresAt: new Date(Date.now() + 30_000),
        attempts: 1,
      },
    });
    const fakePrisma = {
      ...prisma,
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join(" ");
        if (sql.includes(`"seq" IS NULL`)) {
          return [
            {
              id: circRow.id,
              matchId,
              eventType: "CHAT_APPROVED",
              aggregateId: "circ-chat",
              seq: null,
              payload: circular,
              status: "PROCESSING",
              attempts: 1,
              leaseOwner: "circ-worker",
              leaseExpiresAt: circRow.leaseExpiresAt,
              createdAt: circRow.createdAt,
            },
          ];
        }
        if (sql.includes(`"seq" IS NOT NULL`)) {
          return [];
        }
        return prisma.$queryRaw(strings, ...values);
      },
      $executeRaw: prisma.$executeRaw.bind(prisma),
    } as unknown as PrismaClient;

    let circPublishCalls = 0;
    const circRelay = new OutboxRelay({
      prisma: fakePrisma,
      redis: {
        async publish() {
          circPublishCalls += 1;
          return 1;
        },
      },
      maxAttempts: 10,
      baseBackoffMs: 2000,
    });
    await circRelay.tick();
    expect(circPublishCalls).toBe(0);
    const circAfter = await prisma.outboxEvent.findUnique({ where: { id: circRow.id } });
    expect(circAfter?.status).toBe(OutboxStatus.FAILED);
    expect(circAfter?.attempts).toBe(1);
    expect(circAfter?.lastError).toMatch(/circular/i);
  });

  it("tracks lastCommittedIntervalMs across real persisted sequential ticks", async () => {
    const sim = new DemoMatchSimulator({
      prisma,
      redis,
      matchId,
      intervalMs: 1000,
      lockTtlMs: 30_000,
      idlePauseMs: 0,
      ownerId: "commit-metrics-test",
      rng: () => 0.1,
    });

    const first = await sim.tick();
    await new Promise((r) => setTimeout(r, 40));
    const second = await sim.tick();
    await sim.stop();

    expect(first?.ball.seq).toBe(1);
    expect(second?.ball.seq).toBe(2);
    expect(sim.metrics.lastCommittedIntervalMs).not.toBeNull();
    expect(sim.metrics.lastCommittedIntervalMs!).toBeGreaterThanOrEqual(30);
    expect(sim.metrics.idlePauses).toBe(0);
  });
});
