import http, { type Server as HttpServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendNextBall,
  claimBallOutboxEvents,
  createPrismaClient,
  markOutboxPublished,
  MatchStatus,
  type PrismaClient,
} from "@krikbuzz/db";
import { getMatchEventsChannel } from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../app.js";
import { createRedisClient } from "../lib/redis.js";
import { MatchWebSocketHub } from "../ws/hub.js";
import { createTestContext, type TestContext } from "./clients.js";

interface ReceivedMsg {
  type: string;
  eventId?: string;
  matchId?: string;
  seq?: number;
}

function connectClient(url: string): Promise<{
  ws: WebSocket;
  messages: ReceivedMsg[];
  waitForCount: (count: number, timeoutMs?: number) => Promise<ReceivedMsg[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: ReceivedMsg[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString()) as ReceivedMsg);
    });
    ws.once("open", () => {
      resolve({
        ws,
        messages,
        waitForCount(count, timeoutMs = 4000) {
          return new Promise((res, rej) => {
            if (messages.length >= count) {
              res(messages.slice(0, count));
              return;
            }
            const timer = setTimeout(() => {
              ws.off("message", onMsg);
              rej(
                new Error(
                  `Timed out waiting for ${count} messages (got ${messages.length}: ${JSON.stringify(messages.map((m) => m.seq))})`,
                ),
              );
            }, timeoutMs);
            const onMsg = () => {
              if (messages.length >= count) {
                clearTimeout(timer);
                ws.off("message", onMsg);
                res(messages.slice(0, count));
              }
            };
            ws.on("message", onMsg);
          });
        },
        close() {
          ws.close();
        },
      });
    });
    ws.once("error", reject);
  });
}

interface HubInstance {
  prisma: PrismaClient;
  redis: Redis;
  redisSub: Redis;
  server: HttpServer;
  hub: MatchWebSocketHub;
  port: number;
  shutdown: () => Promise<void>;
}

async function startIndependentInstance(ctx: TestContext): Promise<HubInstance> {
  const prisma = createPrismaClient(ctx.env.databaseUrl);
  const redis = createRedisClient(ctx.env.redisUrl);
  const redisSub = createRedisClient(ctx.env.redisUrl);
  const app = createApp({ env: ctx.env, prisma, redis });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP port");
  }
  const hub = new MatchWebSocketHub({
    server,
    prisma,
    redisSub,
    heartbeatIntervalMs: 0,
  });

  return {
    prisma,
    redis,
    redisSub,
    server,
    hub,
    port: addr.port,
    async shutdown() {
      await hub.close();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await redisSub.quit();
      await redis.quit();
      await prisma.$disconnect();
    },
  };
}

/**
 * Publishes pending ball outbox events via the real claim -> publish -> ack flow.
 */
async function flushOneOutboxEvent(
  prisma: PrismaClient,
  redis: Redis,
  duplicatePublish = false,
): Promise<void> {
  const [claimed] = await claimBallOutboxEvents(prisma, {
    workerId: "multi-instance-relay",
    leaseSeconds: 30,
    limit: 1,
  });
  if (!claimed) {
    throw new Error("Expected a pending outbox event to publish");
  }
  const channel = getMatchEventsChannel(claimed.matchId);
  const serialized = JSON.stringify(claimed.payload);
  await redis.publish(channel, serialized);
  if (duplicatePublish) {
    await redis.publish(channel, serialized);
  }
  const ok = await markOutboxPublished(prisma, {
    id: claimed.id,
    leaseOwner: claimed.leaseOwner,
    attempts: claimed.attempts,
  });
  expect(ok).toBe(true);
}

describe("two-instance WebSocket scaling via Redis pub/sub", () => {
  let ctx: TestContext;
  let instances: HubInstance[] = [];

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.redis.flushdb();

    await ctx.prisma.match.createMany({
      data: [
        {
          id: "demo",
          name: "Demo",
          teamA: "India",
          teamB: "Australia",
          status: MatchStatus.LIVE,
          oversLimit: 20,
          nextSeq: 1,
          cycle: 1,
        },
        {
          id: "other",
          name: "Other",
          teamA: "England",
          teamB: "Pakistan",
          status: MatchStatus.LIVE,
          oversLimit: 20,
          nextSeq: 1,
          cycle: 1,
        },
      ],
    });
  });

  afterEach(async () => {
    for (const inst of instances) {
      await inst.shutdown();
    }
    instances = [];
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("fans out ordered outbox events across two independent hubs with isolation, deduplication, and fault tolerance", async () => {
    const instA = await startIndependentInstance(ctx);
    const instB = await startIndependentInstance(ctx);
    instances.push(instA, instB);

    const clientA = await connectClient(`ws://127.0.0.1:${instA.port}/ws?matchId=demo&since=0`);
    const clientB = await connectClient(`ws://127.0.0.1:${instB.port}/ws?matchId=demo&since=0`);
    const otherB = await connectClient(`ws://127.0.0.1:${instB.port}/ws?matchId=other&since=0`);
    await new Promise((r) => setTimeout(r, 120));

    // Ball 1 (demo) published twice via outbox flow -> both instances emit strictly once
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    await flushOneOutboxEvent(ctx.prisma, ctx.redis, true);

    const [a1, b1] = await Promise.all([clientA.waitForCount(1), clientB.waitForCount(1)]);
    expect(a1[0]).toMatchObject({ type: "ball", matchId: "demo", seq: 1, eventId: "ball:demo:1" });
    expect(b1[0]).toMatchObject({ type: "ball", matchId: "demo", seq: 1, eventId: "ball:demo:1" });

    // Ball for "other" -> only otherB receives it
    await appendNextBall(ctx.prisma, { matchId: "other", autoLoop: true, rng: () => 0.1 });
    await flushOneOutboxEvent(ctx.prisma, ctx.redis, false);
    const [o1] = await otherB.waitForCount(1);
    expect(o1).toMatchObject({ type: "ball", matchId: "other", seq: 1, eventId: "ball:other:1" });

    // Verify no bleed or duplicate on demo clients
    await new Promise((r) => setTimeout(r, 80));
    expect(clientA.messages).toHaveLength(1);
    expect(clientB.messages).toHaveLength(1);

    // Shut down Instance A -> Instance B keeps serving unaffected
    await instA.shutdown();
    instances = [instB];

    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    await flushOneOutboxEvent(ctx.prisma, ctx.redis, false);
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    await flushOneOutboxEvent(ctx.prisma, ctx.redis, false);

    const bAll = await clientB.waitForCount(3);
    expect(bAll.map((m) => m.seq)).toEqual([1, 2, 3]);

    // Restart a fresh Instance A -> reconnecting client catches up missed balls [2, 3]
    const instARestarted = await startIndependentInstance(ctx);
    instances.push(instARestarted);
    const reconnectedA = await connectClient(
      `ws://127.0.0.1:${instARestarted.port}/ws?matchId=demo&since=1`,
    );
    const caughtUp = await reconnectedA.waitForCount(2);
    expect(caughtUp.map((m) => m.seq)).toEqual([2, 3]);

    clientB.close();
    otherB.close();
    reconnectedA.close();
  });
});
