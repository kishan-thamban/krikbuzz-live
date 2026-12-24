import http, { type Server as HttpServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appendNextBall, MatchStatus } from "@krikbuzz/db";
import {
  getBallEventKey,
  getMatchEventsChannel,
  type BallStreamEvent,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../app.js";
import { createRedisClient } from "../lib/redis.js";
import { MatchWebSocketHub, type MatchWebSocketHubOptions } from "../ws/hub.js";
import { createTestContext, type TestContext } from "./clients.js";

interface ReceivedWsMsg {
  type: string;
  seq?: number;
  matchId?: string;
  eventId?: string;
  code?: string;
  message?: string;
  nextSince?: number;
}

function openWs(url: string): Promise<{
  ws: WebSocket;
  messages: ReceivedWsMsg[];
  waitForCount: (count: number, timeoutMs?: number) => Promise<ReceivedWsMsg[]>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: ReceivedWsMsg[] = [];
    const closePromise = new Promise<{ code: number; reason: string }>((res) => {
      ws.on("close", (code, reason) => res({ code, reason: reason.toString() }));
    });

    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString()) as ReceivedWsMsg);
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
                  `Timed out waiting for ${count} WS messages (got ${messages.length}: ${JSON.stringify(messages.map((m) => m.seq ?? m.code))})`,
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
        waitForClose(timeoutMs = 4000) {
          return Promise.race([
            closePromise,
            new Promise<{ code: number; reason: string }>((_, rej) =>
              setTimeout(() => rej(new Error("Timed out waiting for WS close")), timeoutMs),
            ),
          ]);
        },
      });
    });

    ws.once("error", reject);
  });
}

function expectUpgradeRejected(url: string, expectedStatus: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("unexpected-response", (_req, res) => {
      try {
        expect(res.statusCode).toBe(expectedStatus);
        res.resume();
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected upgrade rejection ${expectedStatus}, but opened`));
    });
    ws.once("error", () => {
      // handled via unexpected-response
    });
  });
}

async function publishBall(
  redis: Redis,
  matchId: string,
  ball: Omit<BallStreamEvent, "type" | "eventId"> & { eventId?: string },
): Promise<void> {
  const payload: BallStreamEvent = {
    type: "ball",
    eventId: ball.eventId ?? getBallEventKey(matchId, ball.seq),
    ...ball,
  };
  await redis.publish(getMatchEventsChannel(matchId), JSON.stringify(payload));
}

describe("WebSocket match event hub, replay, and recovery", () => {
  let ctx: TestContext;
  let redisSub: Redis;
  let server: HttpServer;
  let hub: MatchWebSocketHub | null = null;
  let port = 0;

  async function startServer(
    hubOverrides: Partial<Omit<MatchWebSocketHubOptions, "server" | "prisma" | "redisSub">> = {},
    prismaOverride?: typeof ctx.prisma,
  ): Promise<MatchWebSocketHub> {
    const app = createApp(ctx);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    port = addr.port;
    hub = new MatchWebSocketHub({
      server,
      prisma: prismaOverride ?? ctx.prisma,
      redisSub,
      heartbeatIntervalMs: 0,
      ...hubOverrides,
    });
    return hub;
  }

  beforeAll(() => {
    ctx = createTestContext();
    redisSub = createRedisClient(ctx.env.redisUrl);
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
          teamB: "South Africa",
          status: MatchStatus.LIVE,
          oversLimit: 20,
          nextSeq: 1,
          cycle: 1,
        },
      ],
    });
  });

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  afterAll(async () => {
    await redisSub.quit();
    await ctx.cleanup();
  });

  it("delivers live balls to multiple clients and isolates rooms across matches", async () => {
    await startServer();
    const demo1 = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const demo2 = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const other1 = await openWs(`ws://127.0.0.1:${port}/ws?matchId=other&since=0`);

    await new Promise((r) => setTimeout(r, 80));

    const b1 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    const b2 = await appendNextBall(ctx.prisma, {
      matchId: "other",
      autoLoop: true,
      rng: () => 0.1,
    });
    await publishBall(ctx.redis, "demo", b1.ball);
    await publishBall(ctx.redis, "other", b2.ball);

    const [d1Msgs, d2Msgs, o1Msgs] = await Promise.all([
      demo1.waitForCount(1),
      demo2.waitForCount(1),
      other1.waitForCount(1),
    ]);

    expect(d1Msgs[0]).toMatchObject({ type: "ball", matchId: "demo", seq: 1 });
    expect(d2Msgs[0]).toMatchObject({ type: "ball", matchId: "demo", seq: 1 });
    expect(o1Msgs[0]).toMatchObject({ type: "ball", matchId: "other", seq: 1 });

    await new Promise((r) => setTimeout(r, 60));
    expect(demo1.messages).toHaveLength(1);
    expect(other1.messages).toHaveLength(1);

    demo1.ws.close();
    demo2.ws.close();
    other1.ws.close();
  });

  it("replays missed balls strictly in order on reconnect with since=N", async () => {
    await startServer();
    for (let i = 0; i < 4; i++) {
      await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    }

    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=2`);
    const replayed = await client.waitForCount(2);
    expect(replayed.map((m) => m.seq)).toEqual([3, 4]);

    const b5 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    await publishBall(ctx.redis, "demo", b5.ball);

    const withLive = await client.waitForCount(3);
    expect(withLive.map((m) => m.seq)).toEqual([3, 4, 5]);
    client.ws.close();
  });

  it("handles a live ball published during replay without gaps or duplicates", async () => {
    const b1 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    let injected = false;

    await startServer({
      onBeforeReplayQuery: async (matchId) => {
        if (injected) return;
        injected = true;
        // Ball 2 commits AND publishes via Redis BEFORE the replay DB query runs
        const b2 = await appendNextBall(ctx.prisma, {
          matchId,
          autoLoop: true,
          rng: () => 0.1,
        });
        await publishBall(ctx.redis, matchId, b2.ball);
        await new Promise((r) => setTimeout(r, 40));
      },
    });

    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const msgs = await client.waitForCount(2);
    expect(msgs.map((m) => m.seq)).toEqual([b1.ball.seq, 2]);

    await new Promise((r) => setTimeout(r, 100));
    expect(client.messages.map((m) => m.seq)).toEqual([1, 2]);
    client.ws.close();
  });

  it("deduplicates duplicate Redis publications and ignores malformed payloads", async () => {
    const invalidLog: string[] = [];
    await startServer({
      onInvalidPayload: (_ch, reason) => {
        invalidLog.push(reason);
      },
    });

    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    const b1 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    const b2 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

    // Malformed JSON and invalid schema must not crash hub
    await ctx.redis.publish(getMatchEventsChannel("demo"), "{not-json");
    await ctx.redis.publish(
      getMatchEventsChannel("demo"),
      JSON.stringify({ type: "ball", seq: "bad" }),
    );

    // Publish seq 1 twice (simulating publish-before-crash outbox retry), then seq 2
    await publishBall(ctx.redis, "demo", b1.ball);
    await publishBall(ctx.redis, "demo", b1.ball);
    await publishBall(ctx.redis, "demo", b2.ball);

    const msgs = await client.waitForCount(2);
    expect(msgs.map((m) => m.seq)).toEqual([1, 2]);
    await new Promise((r) => setTimeout(r, 80));
    expect(client.messages).toHaveLength(2);
    expect(invalidLog.length).toBeGreaterThanOrEqual(2);
    client.ws.close();
  });

  it("recovers sequence gaps when Redis delivers an out-of-order higher seq", async () => {
    await startServer({ gapRetryMs: 50 });
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    const b1 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    const b2 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    const b3 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

    await publishBall(ctx.redis, "demo", b1.ball);
    await client.waitForCount(1);

    // Deliver seq 3 BEFORE seq 2 -> hub must recover seq 2 from PostgreSQL first!
    await publishBall(ctx.redis, "demo", b3.ball);
    const msgs = await client.waitForCount(3);
    expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3]);

    // Late duplicate seq 2 is ignored
    await publishBall(ctx.redis, "demo", b2.ball);
    await new Promise((r) => setTimeout(r, 60));
    expect(client.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    client.ws.close();
  });

  it("catches up missed balls from PostgreSQL after Redis reconnect", async () => {
    const activeHub = await startServer();
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    const b1 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
    await publishBall(ctx.redis, "demo", b1.ball);
    await client.waitForCount(1);

    // Ball 2 committed while Redis pub/sub missed publishing
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

    // Simulate Redis resubscribe/ready reconnect recovery
    await activeHub.handleRedisReconnect();
    const msgs = await client.waitForCount(2);
    expect(msgs.map((m) => m.seq)).toEqual([1, 2]);
    client.ws.close();
  });

  it("recovers automatically after a real Redis subscriber TCP disconnect (CLIENT KILL)", async () => {
    // Use a dedicated subscriber socket for this test so we can terminate its real TCP connection
    const dedicatedSub = createRedisClient(ctx.env.redisUrl);
    await new Promise<void>((resolve, reject) => {
      if (dedicatedSub.status === "ready") return resolve();
      dedicatedSub.once("ready", resolve);
      dedicatedSub.once("error", reject);
    });
    const subClientId = String(await dedicatedSub.client("ID"));

    const app = createApp(ctx);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    port = addr.port;
    hub = new MatchWebSocketHub({
      server,
      prisma: ctx.prisma,
      redisSub: dedicatedSub,
      heartbeatIntervalMs: 0,
    });

    try {
      const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
      await new Promise((r) => setTimeout(r, 100));

      // Live delivery before disconnect
      const b1 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
      await publishBall(ctx.redis, "demo", b1.ball);
      await client.waitForCount(1);

      const reconnected = new Promise<void>((resolve) => {
        dedicatedSub.once("ready", () => resolve());
      });

      // Server-side kill of ONLY this subscriber's real TCP socket (never touches dev Redis!)
      await ctx.redis.client("KILL", "ID", subClientId);

      // Commit balls 2 and 3 while subscriber is disconnected/reconnecting
      const b2 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
      await publishBall(ctx.redis, "demo", b2.ball);
      await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

      // Wait for real automatic reconnect & PostgreSQL catch-up
      await Promise.race([
        reconnected,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("Redis subscriber did not reconnect in time")), 5000),
        ),
      ]);

      const recovered = await client.waitForCount(3, 5000);
      expect(recovered.map((m) => m.seq)).toEqual([1, 2, 3]);

      // Verify live delivery resumes normally with zero duplicates
      await new Promise((r) => setTimeout(r, 100));
      const b4 = await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });
      await publishBall(ctx.redis, "demo", b4.ball);

      const afterResume = await client.waitForCount(4, 4000);
      expect(afterResume.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
      await new Promise((r) => setTimeout(r, 80));
      expect(client.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);

      client.ws.close();
    } finally {
      await hub.close();
      hub = null;
      await dedicatedSub.quit();
    }
  });

  it("sends REPLAY_FAILED error and closes cleanly when DB fails during replay", async () => {
    const failingPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "ball") {
          return {
            findMany: vi.fn().mockRejectedValue(new Error("DB offline")),
          };
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    await startServer({}, failingPrisma);
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const closed = await client.waitForClose();

    expect(closed.code).toBe(1011);
    expect(client.messages[0]).toMatchObject({
      type: "error",
      code: "REPLAY_FAILED",
    });
  });

  it("evicts slow clients exceeding buffer limit and cleans up room state", async () => {
    let releaseReplay = (): void => undefined;
    const replayGate = new Promise<void>((res) => {
      releaseReplay = res;
    });

    const activeHub = await startServer({
      maxBufferSize: 2,
      onBeforeReplayQuery: async () => {
        await replayGate;
      },
    });

    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    // Push 3 distinct live balls while client is stuck replaying (buffer cap = 2)
    for (let i = 0; i < 3; i++) {
      const b = await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        rng: () => 0.1,
      });
      await publishBall(ctx.redis, "demo", b.ball);
    }

    const closed = await client.waitForClose();
    expect(closed.code).toBe(1013);
    expect(client.messages[0]).toMatchObject({
      type: "error",
      code: "SLOW_CLIENT",
    });
    expect(activeHub.getActiveClientCount("demo")).toBe(0);
    releaseReplay();
  });

  it("rejects invalid parameters, unknown matches, and wrong paths on upgrade", async () => {
    await startServer();
    await expectUpgradeRejected(`ws://127.0.0.1:${port}/ws`, 400);
    await expectUpgradeRejected(`ws://127.0.0.1:${port}/ws?matchId=demo&since=-1`, 400);
    await expectUpgradeRejected(`ws://127.0.0.1:${port}/ws?matchId=demo&since=abc`, 400);
    await expectUpgradeRejected(`ws://127.0.0.1:${port}/ws?matchId=nonexistent&since=0`, 404);
    await expectUpgradeRejected(`ws://127.0.0.1:${port}/wrong-path?matchId=demo`, 404);
  });

  it("replays >300 missed balls across bounded pages in strict seq order without duplicates", async () => {
    const total = 305;
    await ctx.prisma.ball.createMany({
      data: Array.from({ length: total }, (_, idx) => {
        const seq = idx + 1;
        const over = Math.floor(idx / 6);
        const ball = (idx % 6) + 1;
        return {
          matchId: "demo",
          seq,
          cycle: Math.floor(idx / 120) + 1,
          innings: 1,
          over,
          ball,
          battingTeam: "India",
          bowlingTeam: "Australia",
          batter: "Batter A",
          bowler: "Bowler B",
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
        };
      }),
    });
    await ctx.prisma.match.update({
      where: { id: "demo" },
      data: { nextSeq: total + 1, cycle: 3 },
    });

    await startServer();
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const received = await client.waitForCount(total, 10_000);
    expect(received.map((b) => b.seq)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1),
    );
  });

  it("enforces maxReplayPages with REPLAY_LIMIT_REACHED and completes cleanly on reconnect from nextSince", async () => {
    const total = 305;
    await ctx.prisma.ball.createMany({
      data: Array.from({ length: total }, (_, idx) => {
        const seq = idx + 1;
        const over = Math.floor(idx / 6);
        const ball = (idx % 6) + 1;
        return {
          matchId: "demo",
          seq,
          cycle: Math.floor(idx / 120) + 1,
          innings: 1,
          over,
          ball,
          battingTeam: "India",
          bowlingTeam: "Australia",
          batter: "Batter A",
          bowler: "Bowler B",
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
        };
      }),
    });
    await ctx.prisma.match.update({
      where: { id: "demo" },
      data: { nextSeq: total + 1, cycle: 3 },
    });

    await startServer({ maxReplayPages: 1 });

    // First pass delivers exactly one 300-ball page, then closes with 1013 + nextSince: 300
    const first = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const firstMsgs = await first.waitForCount(301, 10_000);
    const firstClosed = await first.waitForClose(5_000);

    const firstBalls = firstMsgs.slice(0, 300);
    expect(firstBalls.map((b) => b.seq)).toEqual(
      Array.from({ length: 300 }, (_, i) => i + 1),
    );
    expect(firstMsgs[300]).toMatchObject({
      type: "error",
      code: "REPLAY_LIMIT_REACHED",
      nextSince: 300,
    });
    expect(firstClosed.code).toBe(1013);

    // Second pass resumes strictly from nextSince=300 and finishes remaining 5 balls with no gaps or duplicates
    const second = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=300`);
    const secondMsgs = await second.waitForCount(5, 5_000);
    expect(secondMsgs.map((b) => b.seq)).toEqual([301, 302, 303, 304, 305]);

    await new Promise((r) => setTimeout(r, 80));
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
    expect(second.messages).toHaveLength(5);
    second.ws.close();
  });

  it("delivers a live Redis ball published during paged (>300) replay without gaps or duplicates", async () => {
    const total = 305;
    await ctx.prisma.ball.createMany({
      data: Array.from({ length: total }, (_, idx) => {
        const seq = idx + 1;
        const over = Math.floor(idx / 6);
        const ball = (idx % 6) + 1;
        return {
          matchId: "demo",
          seq,
          cycle: Math.floor(idx / 120) + 1,
          innings: 1,
          over,
          ball,
          battingTeam: "India",
          bowlingTeam: "Australia",
          batter: "Batter A",
          bowler: "Bowler B",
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
        };
      }),
    });
    await ctx.prisma.match.update({
      where: { id: "demo" },
      data: { nextSeq: total + 1, cycle: 3 },
    });

    // Hook the second DB replay page so ball 306 is committed & published via Redis
    // while replayInFlight === true and NOT present in page 2's DB result, proving
    // buffered live handoff delivers [1..306] contiguously with zero duplicates.
    let findManyCalls = 0;
    let injected = false;
    const hookedPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "ball") {
          return new Proxy(target.ball, {
            get(ballTarget, ballProp) {
              if (ballProp === "findMany") {
                return async (...args: Parameters<typeof target.ball.findMany>) => {
                  const rows = await target.ball.findMany(...args);
                  findManyCalls += 1;
                  if (findManyCalls === 2 && !injected) {
                    injected = true;
                    const b306 = await appendNextBall(ctx.prisma, {
                      matchId: "demo",
                      autoLoop: true,
                      rng: () => 0.1,
                    });
                    await publishBall(ctx.redis, "demo", b306.ball);
                    await new Promise((r) => setTimeout(r, 40));
                  }
                  return rows;
                };
              }
              return Reflect.get(ballTarget, ballProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    await startServer({}, hookedPrisma);
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const received = await client.waitForCount(306, 10_000);
    expect(received.map((b) => b.seq)).toEqual(
      Array.from({ length: 306 }, (_, i) => i + 1),
    );

    await new Promise((r) => setTimeout(r, 80));
    expect(client.messages).toHaveLength(306);
    client.ws.close();
  });

  it("bounds Redis reconnect DB recovery concurrency to 2, coalesces duplicate triggers, and handles queued disconnects", async () => {
    let activeCalls = 0;
    let peakConcurrent = 0;
    const meteredPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "ball") {
          return new Proxy(target.ball, {
            get(ballTarget, ballProp) {
              if (ballProp === "findMany") {
                return async (...args: Parameters<typeof target.ball.findMany>) => {
                  activeCalls += 1;
                  if (activeCalls > peakConcurrent) peakConcurrent = activeCalls;
                  try {
                    await new Promise((r) => setTimeout(r, 25));
                    return await target.ball.findMany(...args);
                  } finally {
                    activeCalls -= 1;
                  }
                };
              }
              return Reflect.get(ballTarget, ballProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    const activeHub = await startServer({}, meteredPrisma);
    const clients = await Promise.all(
      Array.from({ length: 6 }, () =>
        openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));
    peakConcurrent = 0;

    // Commit a missed ball while Redis pub/sub did not publish it.
    await appendNextBall(ctx.prisma, { matchId: "demo", autoLoop: true, rng: () => 0.1 });

    // Trigger two overlapping reconnect notifications AND disconnect one queued client immediately.
    const reconnectPromise = Promise.all([
      activeHub.handleRedisReconnect(),
      activeHub.handleRedisReconnect(),
    ]);
    clients[5]!.ws.close();
    await reconnectPromise;

    const remaining = clients.slice(0, 5);
    const results = await Promise.all(remaining.map((c) => c.waitForCount(1, 5_000)));
    for (const msgs of results) {
      expect(msgs.map((m) => m.seq)).toEqual([1]);
    }
    expect(peakConcurrent).toBeGreaterThanOrEqual(1);
    expect(peakConcurrent).toBeLessThanOrEqual(2);

    await new Promise((r) => setTimeout(r, 80));
    for (const c of remaining) {
      expect(c.messages).toHaveLength(1);
      c.ws.close();
    }
  });

  it("skips redundant match existence checks on pages 2+ during multi-page WebSocket replay", async () => {
    const total = 305;
    await ctx.prisma.ball.createMany({
      data: Array.from({ length: total }, (_, idx) => {
        const seq = idx + 1;
        return {
          matchId: "demo",
          seq,
          cycle: Math.floor(idx / 120) + 1,
          innings: 1,
          over: Math.floor(idx / 6),
          ball: (idx % 6) + 1,
          battingTeam: "India",
          bowlingTeam: "Australia",
          batter: "Batter A",
          bowler: "Bowler B",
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
        };
      }),
    });
    await ctx.prisma.match.update({
      where: { id: "demo" },
      data: { nextSeq: total + 1, cycle: 3 },
    });

    let matchFindCalls = 0;
    let ballFindCalls = 0;
    const countedPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "match") {
          return new Proxy(target.match, {
            get(matchTarget, matchProp) {
              if (matchProp === "findUnique") {
                return (...args: Parameters<typeof target.match.findUnique>) => {
                  matchFindCalls += 1;
                  return target.match.findUnique(...args);
                };
              }
              return Reflect.get(matchTarget, matchProp);
            },
          });
        }
        if (prop === "ball") {
          return new Proxy(target.ball, {
            get(ballTarget, ballProp) {
              if (ballProp === "findMany") {
                return (...args: Parameters<typeof target.ball.findMany>) => {
                  ballFindCalls += 1;
                  return target.ball.findMany(...args);
                };
              }
              return Reflect.get(ballTarget, ballProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    await startServer({}, countedPrisma);
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const received = await client.waitForCount(total, 10_000);
    expect(received.map((b) => b.seq)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1),
    );
    // 2 DB ball pages, yet match.findUnique ran only 2 times total:
    // 1 during handleUpgrade + 1 on replay page 1 (skipped on page 2).
    expect(ballFindCalls).toBe(2);
    expect(matchFindCalls).toBe(2);
    client.ws.close();
  });

  it("closes with 1013 for transient SUBSCRIPTION_UNAVAILABLE and preserves 1008 for MATCH_NOT_FOUND during replay", async () => {
    // 1) Transient Redis subscribe failure -> 1013 (Try Again Later)
    const failingSub = new Proxy(redisSub, {
      get(target, prop) {
        if (prop === "subscribe") {
          return () => Promise.reject(new Error("Redis temporarily unavailable"));
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as typeof redisSub;

    const app = createApp(ctx);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    port = addr.port;
    hub = new MatchWebSocketHub({
      server,
      prisma: ctx.prisma,
      redisSub: failingSub,
      heartbeatIntervalMs: 0,
    });

    const subFailClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const subFailClose = await subFailClient.waitForClose();
    expect(subFailClose.code).toBe(1013);
    expect(subFailClient.messages[0]).toMatchObject({
      type: "error",
      code: "SUBSCRIPTION_UNAVAILABLE",
    });

    await hub.close();
    hub = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // 2) Match disappears between upgrade check and replay page 1 -> 1008 (policy)
    let findCalls = 0;
    const vanishPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "match") {
          return new Proxy(target.match, {
            get(matchTarget, matchProp) {
              if (matchProp === "findUnique") {
                return (...args: Parameters<typeof target.match.findUnique>) => {
                  findCalls += 1;
                  if (findCalls >= 2) return Promise.resolve(null);
                  return target.match.findUnique(...args);
                };
              }
              return Reflect.get(matchTarget, matchProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    await startServer({}, vanishPrisma);
    const vanishedClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const vanishedClose = await vanishedClient.waitForClose();
    expect(vanishedClose.code).toBe(1008);
    expect(vanishedClient.messages[0]).toMatchObject({
      type: "error",
      code: "MATCH_NOT_FOUND",
    });
  });

  it("queues one coalesced follow-up recovery when Redis reconnects during an in-flight DB replay", async () => {
    const b1 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });

    let resolveFirstReplayEntered!: () => void;
    const firstReplayEntered = new Promise<void>((res) => {
      resolveFirstReplayEntered = res;
    });
    let releaseFirstReplay!: () => void;
    const firstReplayGate = new Promise<void>((res) => {
      releaseFirstReplay = res;
    });

    let findManyCalls = 0;
    const controlledPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "ball") {
          return new Proxy(target.ball, {
            get(ballTarget, ballProp) {
              if (ballProp === "findMany") {
                return async (...args: Parameters<typeof target.ball.findMany>) => {
                  findManyCalls += 1;
                  const rows = await target.ball.findMany(...args);
                  if (findManyCalls === 1) {
                    // Snapshot already read ONLY ball 1; pause right before completing replay.
                    resolveFirstReplayEntered();
                    await firstReplayGate;
                  }
                  return rows;
                };
              }
              return Reflect.get(ballTarget, ballProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    const activeHub = await startServer({}, controlledPrisma);
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);

    // Wait deterministically until replay #1 has read [ball 1] and is paused with replayInFlight = true.
    await firstReplayEntered;

    // Commit ball 2 during the simulated outage (NOT published to Redis) and fire TWO reconnect notifications.
    const b2 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    expect(b1.ball.seq).toBe(1);
    expect(b2.ball.seq).toBe(2);

    await activeHub.handleRedisReconnect();
    await activeHub.handleRedisReconnect();

    // Release replay #1 -> it finishes delivering ball 1, then triggers EXACTLY ONE coalesced follow-up for ball 2.
    releaseFirstReplay();

    const msgs = await client.waitForCount(2, 5_000);
    expect(msgs.map((m) => m.seq)).toEqual([1, 2]);
    // Both reconnect notifications coalesced into a single follow-up query (1 initial + 1 follow-up).
    expect(findManyCalls).toBe(2);

    // Client cleanly left both queued and replay-in-flight states and has no duplicates.
    const internalState = activeHub as unknown as {
      rooms: Map<string, Set<{ stream: { replayInFlight: boolean }; needsReconnectRecovery: boolean }>>;
      queuedForRecovery: Set<unknown>;
      recoveryQueue: unknown[];
    };
    const internalClient = Array.from(internalState.rooms.get("demo") ?? [])[0];
    expect(internalClient?.stream.replayInFlight).toBe(false);
    expect(internalClient?.needsReconnectRecovery).toBe(false);
    expect(internalState.queuedForRecovery.size).toBe(0);
    expect(internalState.recoveryQueue).toHaveLength(0);
    expect(client.messages.map((m) => m.seq)).toEqual([1, 2]);

    // Verify disconnecting before a follow-up runs prevents the follow-up from executing.
    client.ws.close();
    await client.waitForClose(5_000);
    await activeHub.close();
    hub = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    let resolveSecondEntered!: () => void;
    const secondEntered = new Promise<void>((res) => {
      resolveSecondEntered = res;
    });
    let releaseSecondGate!: () => void;
    const secondGate = new Promise<void>((res) => {
      releaseSecondGate = res;
    });

    let disconnectTestCalls = 0;
    const disconnectPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "ball") {
          return new Proxy(target.ball, {
            get(ballTarget, ballProp) {
              if (ballProp === "findMany") {
                return async (...args: Parameters<typeof target.ball.findMany>) => {
                  disconnectTestCalls += 1;
                  const rows = await target.ball.findMany(...args);
                  if (disconnectTestCalls === 1) {
                    resolveSecondEntered();
                    await secondGate;
                  }
                  return rows;
                };
              }
              return Reflect.get(ballTarget, ballProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;

    const disconnectHub = await startServer({}, disconnectPrisma);
    const client2 = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await secondEntered;

    await disconnectHub.handleRedisReconnect();
    const closedPromise = client2.waitForClose(5_000);
    client2.ws.close();
    await closedPromise;

    releaseSecondGate();
    await new Promise<void>((res) => setImmediate(res));
    await new Promise<void>((res) => setImmediate(res));

    // No follow-up DB query ran for the disconnected client.
    expect(disconnectTestCalls).toBe(1);
    expect(disconnectHub.getActiveClientCount("demo")).toBe(0);
  });

  it("closes active clients cleanly on server shutdown", async () => {
    const activeHub = await startServer();
    const client = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 60));
    expect(activeHub.getActiveClientCount("demo")).toBe(1);

    await activeHub.close();
    hub = null;
    const closed = await client.waitForClose();
    expect(closed.code).toBe(1001);
    expect(activeHub.getActiveClientCount()).toBe(0);
  });

  it("delivers live balls to 50 simultaneous clients within 1 second", async () => {
    await startServer();
    const clients = await Promise.all(
      Array.from({ length: 50 }, () =>
        openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));

    const start = Date.now();
    const b1 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    await publishBall(ctx.redis, "demo", b1.ball);

    const allReceived = await Promise.all(
      clients.map((c) => c.waitForCount(1, 2000)),
    );
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    for (const msgs of allReceived) {
      expect(msgs[0]).toMatchObject({ type: "ball", matchId: "demo", seq: 1 });
    }
    for (const c of clients) {
      c.ws.close();
    }
  });
});
