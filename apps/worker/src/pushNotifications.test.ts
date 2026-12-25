import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadDotenv } from "dotenv";
import { generateVAPIDKeys } from "web-push";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendNextBall,
  claimNonBallOutboxEvents,
  claimWicketPushDelivery,
  createPrismaClient,
  markWicketPushDeliverySent,
  MatchStatus,
  OutboxStatus,
  PushDeliveryStatus,
  releaseWicketPushDelivery,
  upsertPushSubscription,
  type PrismaClient,
} from "@krikbuzz/db";
import { OUTBOX_EVENT_TYPES } from "@krikbuzz/shared";
import { loadWorkerEnv } from "./env.js";
import {
  createWebPushSender,
  WicketPushWorker,
  type WicketPushMessage,
  type WicketPushSender,
} from "./pushNotifications.js";

function getTestDbUrl(): string {
  loadDotenv({ override: false });
  const dbUrl = process.env["TEST_DATABASE_URL"];
  if (!dbUrl) throw new Error("TEST_DATABASE_URL is required");
  const dbName = new URL(dbUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL db "${dbName}" must end with "_test"`);
  }
  return dbUrl;
}

describe("WicketPushWorker and WICKET_PUSH outbox pipeline", () => {
  let prisma: PrismaClient;
  let userId: string;

  beforeAll(async () => {
    prisma = createPrismaClient(getTestDbUrl());
    await prisma.pushDelivery.deleteMany({});
    await prisma.pushSubscription.deleteMany({});
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await prisma.user.deleteMany({ where: { email: "push-worker@test.local" } });
    const user = await prisma.user.create({
      data: {
        name: "Push Fan",
        email: "push-worker@test.local",
        passwordHash: "hash",
        role: "FAN",
      },
    });
    userId = user.id;
  });

  beforeEach(async () => {
    await prisma.pushDelivery.deleteMany({});
    await prisma.pushSubscription.deleteMany({});
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await prisma.match.create({
      data: {
        id: "demo",
        name: "IND vs AUS",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it("validates WEB_PUSH_* env configuration strictly and defaults to disabled", () => {
    const def = loadWorkerEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
      REDIS_URL: "redis://localhost:6379/1",
    });
    expect(def.webPush.enabled).toBe(false);
    expect(def.webPush.publicKey).toBeNull();

    expect(() =>
      loadWorkerEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        REDIS_URL: "redis://localhost:6379/1",
        WEB_PUSH_ENABLED: "true",
      }),
    ).toThrow(/VAPID_PUBLIC_KEY/);

    expect(() =>
      loadWorkerEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        REDIS_URL: "redis://localhost:6379/1",
        WEB_PUSH_ENABLED: "true",
        VAPID_PUBLIC_KEY: "pub",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "http://not-allowed.example",
      }),
    ).toThrow(/VAPID_SUBJECT/);
  });

  it("enqueues WICKET_PUSH only on genuine wickets when enabled, and keeps it out of Redis non-ball claims", async () => {
    // Disabled (default) + wicket -> 0 WICKET_PUSH events
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: false,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: "Shubman Gill",
      },
    });
    expect(
      await prisma.outboxEvent.count({
        where: { matchId: "demo", eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH },
      }),
    ).toBe(0);

    // Enabled + non-wicket ball -> 0 WICKET_PUSH events
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: true,
      draft: {
        runs: 4,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: false,
        dismissalType: null,
        dismissedBatter: null,
      },
    });
    expect(
      await prisma.outboxEvent.count({
        where: { matchId: "demo", eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH },
      }),
    ).toBe(0);

    // Enabled + wicket ball -> exactly 1 WICKET_PUSH event (excluded from Redis non-ball claimer)
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: "Rohit Sharma",
      },
    });

    const nonBallForRedis = await claimNonBallOutboxEvents(prisma, {
      workerId: "redis-relay",
      leaseSeconds: 30,
      limit: 10,
    });
    expect(nonBallForRedis).toHaveLength(0);

    const pushRow = await prisma.outboxEvent.findFirst({
      where: { matchId: "demo", eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH },
    });
    expect(pushRow).not.toBeNull();
    expect(pushRow?.seq).toBeNull();
  });

  it("deduplicates across retries, cleans up expired 410 subscriptions, and retries only failed subscribers", async () => {
    const { subscription: subOk } = await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/ok",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });
    await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/gone",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });
    await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/flaky",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });

    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "CAUGHT",
        dismissedBatter: "Virat Kohli",
      },
    });

    let failFlaky = true;
    const sentEndpoints: string[] = [];
    const receivedMessages: WicketPushMessage[] = [];
    const sender: WicketPushSender = {
      send: vi.fn(async (sub, msg) => {
        if (sub.endpoint.endsWith("/gone")) {
          const err = new Error("Gone") as Error & { statusCode: number };
          err.statusCode = 410;
          throw err;
        }
        if (sub.endpoint.endsWith("/flaky") && failFlaky) {
          failFlaky = false;
          const err = new Error("Temporary 503") as Error & { statusCode: number };
          err.statusCode = 503;
          throw err;
        }
        sentEndpoints.push(sub.endpoint);
        receivedMessages.push(msg);
      }),
    };

    const worker = new WicketPushWorker({
      prisma,
      sender,
      maxAttempts: 5,
      baseBackoffMs: 10,
    });

    // Tick 1: subOk succeeds, subGone deleted (410), subFlaky fails (503) -> outbox PENDING
    const t1 = await worker.tick();
    expect(t1.claimed).toBe(1);
    expect(t1.sent).toBe(1);
    expect(t1.expiredRemoved).toBe(1);
    expect(t1.transientFailures).toBe(1);
    expect(t1.published).toBe(0);

    // Dead 410 subscription removed automatically
    expect(
      await prisma.pushSubscription.findFirst({
        where: { endpoint: "https://push.example/gone" },
      }),
    ).toBeNull();

    // Force retry window elapsed -> Tick 2 sends ONLY to subFlaky (NO duplicate to subOk!)
    await prisma.outboxEvent.updateMany({
      where: { eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    const t2 = await worker.tick();
    expect(t2.sent).toBe(1);
    expect(t2.skippedDuplicate).toBe(1);
    expect(t2.published).toBe(1);

    expect(sentEndpoints).toEqual([
      "https://push.example/ok",
      "https://push.example/flaky",
    ]);
    expect(receivedMessages[0]?.title).toContain("WICKET!");
    expect(receivedMessages[0]?.url).toBe("/matches/demo");

    // Verify subOk delivery row persisted as SENT with cleared lease
    const okDelivery = await prisma.pushDelivery.findFirst({
      where: { subscriptionId: subOk.id },
    });
    expect(okDelivery?.status).toBe(PushDeliveryStatus.SENT);
    expect(okDelivery?.sentAt).not.toBeNull();
    expect(okDelivery?.leaseOwner).toBeNull();
    expect(okDelivery?.leaseExpiresAt).toBeNull();
  });

  it("prevents simultaneous claims, recovers abandoned PROCESSING leases after crash, and fences stale workers", async () => {
    const { subscription } = await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/crash-recovery",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });

    // 1) Simultaneous claims -> strictly ONE worker wins
    const [claim1, claim2] = await Promise.all([
      claimWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: "worker-a",
        leaseSeconds: 30,
      }),
      claimWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: "worker-b",
        leaseSeconds: 30,
      }),
    ]);
    expect(Number(claim1) + Number(claim2)).toBe(1);
    const firstOwner = claim1 ? "worker-a" : "worker-b";
    const otherOwner = claim1 ? "worker-b" : "worker-a";

    // Active lease blocks reclaim by otherOwner
    expect(
      await claimWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: otherOwner,
        leaseSeconds: 30,
      }),
    ).toBe(false);

    // 2) Simulate firstOwner crashing before sending -> lease expires
    await prisma.pushDelivery.updateMany({
      where: { matchId: "demo", seq: 1, subscriptionId: subscription.id },
      data: { leaseExpiresAt: new Date(Date.now() - 5000) },
    });

    // otherOwner atomically reclaims the abandoned delivery
    expect(
      await claimWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: otherOwner,
        leaseSeconds: 30,
      }),
    ).toBe(true);

    // Stale firstOwner waking up late CANNOT complete or release otherOwner's claim
    expect(
      await markWicketPushDeliverySent(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: firstOwner,
      }),
    ).toBe(false);
    expect(
      await releaseWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: firstOwner,
      }),
    ).toBe(false);

    // Current owner marks SENT -> future claims are permanently deduplicated
    expect(
      await markWicketPushDeliverySent(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: otherOwner,
      }),
    ).toBe(true);
    expect(
      await claimWicketPushDelivery(prisma, {
        matchId: "demo",
        seq: 1,
        subscriptionId: subscription.id,
        workerId: "worker-c",
        leaseSeconds: 30,
      }),
    ).toBe(false);
  });

  it("handles permanent 400 subscription failure without blocking others, and fails fast on 401 VAPID mismatch", async () => {
    const { subscription: badSub } = await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/bad-400",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });
    const { subscription: goodSub } = await upsertPushSubscription(prisma, {
      userId,
      matchId: "demo",
      endpoint: "https://push.example/good",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    });

    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "LBW",
        dismissedBatter: "KL Rahul",
      },
    });

    const worker400 = new WicketPushWorker({
      prisma,
      sender: {
        async send(sub) {
          if (sub.endpoint.endsWith("/bad-400")) {
            const err = new Error("Bad push request") as Error & { statusCode: number };
            err.statusCode = 400;
            throw err;
          }
        },
      },
    });
    const stats = await worker400.tick();
    expect(stats.permanentFailures).toBe(1);
    expect(stats.sent).toBe(1);
    expect(stats.published).toBe(1);

    const badRow = await prisma.pushDelivery.findFirst({
      where: { subscriptionId: badSub.id },
    });
    const goodRow = await prisma.pushDelivery.findFirst({
      where: { subscriptionId: goodSub.id },
    });
    expect(badRow?.status).toBe(PushDeliveryStatus.FAILED);
    expect(goodRow?.status).toBe(PushDeliveryStatus.SENT);

    // 401 VAPID auth error fails outbox fast (permanent: true) and releases delivery claim
    await prisma.pushDelivery.deleteMany({});
    const evt = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      wicketPushEnabled: true,
      draft: {
        runs: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        penaltyRuns: 0,
        wicket: true,
        dismissalType: "BOWLED",
        dismissedBatter: "Rishabh Pant",
      },
    });
    const worker401 = new WicketPushWorker({
      prisma,
      sender: {
        async send() {
          const err = new Error("Invalid VAPID auth") as Error & { statusCode: number };
          err.statusCode = 401;
          throw err;
        },
      },
    });
    await worker401.tick();
    const outbox401 = await prisma.outboxEvent.findFirst({
      where: { matchId: "demo", eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH, aggregateId: evt.ball.id },
    });
    expect(outbox401?.status).toBe(OutboxStatus.FAILED);
    expect(outbox401?.attempts).toBe(1);
    expect(await prisma.pushDelivery.count({ where: { seq: evt.ball.seq } })).toBe(0);
  });

  it("fails fast to FAILED on malformed WICKET_PUSH payload", async () => {
    const bad = await prisma.outboxEvent.create({
      data: {
        matchId: "demo",
        eventType: OUTBOX_EVENT_TYPES.WICKET_PUSH,
        aggregateId: "bad-wicket",
        seq: null,
        payload: { type: "wrong" },
        status: OutboxStatus.PENDING,
      },
    });

    const sendSpy = vi.fn();
    const worker = new WicketPushWorker({
      prisma,
      sender: { send: sendSpy },
      maxAttempts: 10,
      baseBackoffMs: 2000,
    });
    const stats = await worker.tick();
    expect(stats.permanentFailures).toBe(1);
    expect(sendSpy).not.toHaveBeenCalled();

    const row = await prisma.outboxEvent.findUnique({ where: { id: bad.id } });
    expect(row?.status).toBe(OutboxStatus.FAILED);
    expect(row?.attempts).toBe(1);
  });

  it("loads pushNotifications via native Node ESM and initializes createWebPushSender with named web-push exports", () => {
    const keys = generateVAPIDKeys();
    const sender = createWebPushSender({
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: "mailto:test@krikbuzz.example",
    });
    expect(typeof sender.send).toBe("function");

    const distEntry = pathToFileURL(
      path.resolve(process.cwd(), "dist/pushNotifications.js"),
    ).href;
    const output = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(distEntry)}); if (typeof mod.createWebPushSender !== "function" || typeof mod.WicketPushWorker !== "function") { process.exit(1); } console.log("ok");`,
      ],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("ok");
  });
});
