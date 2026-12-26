import http, { type Server as HttpServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  appendNextBall,
  claimNonBallOutboxEvents,
  createPrismaClient,
  markOutboxPublished,
  MatchStatus,
  ModerationStatus,
  OutboxStatus,
  UserRole,
} from "@krikbuzz/db";
import { getMatchEventsChannel } from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { WebSocket } from "ws";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createRedisClient } from "../lib/redis.js";
import {
  UnconfiguredModerationProvider,
  type ModerationProvider,
} from "../services/moderation.js";
import { MatchWebSocketHub } from "../ws/hub.js";
import { createTestContext, type TestContext } from "./clients.js";

const allowModeration: ModerationProvider = {
  name: "fake-allow",
  async moderate() {
    return { status: "allowed" };
  },
};

const blockModeration: ModerationProvider = {
  name: "fake-block",
  async moderate() {
    return { status: "blocked", reason: "Abusive language" };
  },
};

const unavailableModeration: ModerationProvider = {
  name: "fake-unavailable",
  async moderate() {
    return { status: "unavailable", reason: "Provider down" };
  },
};

const throwingModeration: ModerationProvider = {
  name: "fake-throw",
  async moderate() {
    throw new Error("Network failure");
  },
};

function openWs(url: string): Promise<{
  ws: WebSocket;
  messages: Array<{ type: string; id?: string; seq?: number; text?: string; matchId?: string }>;
  waitForCount: (
    count: number,
    timeoutMs?: number,
  ) => Promise<Array<{ type: string; id?: string; seq?: number; text?: string; matchId?: string }>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<{
      type: string;
      id?: string;
      seq?: number;
      text?: string;
      matchId?: string;
    }> = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString()));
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
              rej(new Error(`Timed out waiting for ${count} messages (got ${messages.length})`));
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
      });
    });
    ws.once("error", reject);
  });
}

describe("moderated realtime fan chat", () => {
  let ctx: TestContext;
  let fanToken: string;
  let adminToken: string;
  let fanId: string;
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.chatMessage.deleteMany({});
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.user.deleteMany({});
    await ctx.redis.flushdb();

    await ctx.prisma.match.createMany({
      data: [
        { id: "demo", name: "Demo", teamA: "India", teamB: "Australia", status: MatchStatus.LIVE, nextSeq: 1, cycle: 1 },
        { id: "other", name: "Other", teamA: "England", teamB: "SA", status: MatchStatus.LIVE, nextSeq: 1, cycle: 1 },
      ],
    });

    const jwtHelpers = createJwtHelpers(ctx.env);
    const pw = await hashPassword("Password123!");
    const fan = await ctx.prisma.user.create({
      data: { email: "fan@chat.local", name: "Rohan", passwordHash: pw, role: UserRole.FAN },
    });
    const admin = await ctx.prisma.user.create({
      data: { email: "admin@chat.local", name: "Admin", passwordHash: pw, role: UserRole.ADMIN },
    });

    fanId = fan.id;
    fanToken = jwtHelpers.signAccessToken({ sub: fan.id, role: "fan", tokenVersion: 0 });
    adminToken = jwtHelpers.signAccessToken({ sub: admin.id, role: "admin", tokenVersion: 0 });
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("enforces FAN auth, input validation, and match existence", async () => {
    const app = createApp({ ...ctx, moderationProvider: allowModeration });

    expect(
      (await request(app).post("/api/matches/demo/chat").send({ text: "Hi!" })).status,
    ).toBe(401);

    expect(
      (
        await request(app)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ text: "Hi!" })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "   " })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "x".repeat(501) })
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .post("/api/matches/missing/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "Hello" })
      ).status,
    ).toBe(404);
  });

  it("blocks abusive messages with 422 and fails closed (503) without persisting or broadcasting", async () => {
    const redisSub = createRedisClient(ctx.env.redisUrl);
    const server: HttpServer = http.createServer(
      createApp({ ...ctx, moderationProvider: blockModeration }),
    );
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    const hub = new MatchWebSocketHub({
      server,
      prisma: ctx.prisma,
      redisSub,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(async () => {
      await hub.close();
      await new Promise<void>((res) => server.close(() => res()));
      await redisSub.quit();
    });

    const wsClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    // Blocked -> 422
    const blockedRes = await request(server)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "bad message" });
    expect(blockedRes.status).toBe(422);

    // Unavailable provider -> 503
    const unavailApp = createApp({ ...ctx, moderationProvider: unavailableModeration });
    expect(
      (
        await request(unavailApp)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "hello" })
      ).status,
    ).toBe(503);

    // Throwing provider -> 503
    const throwingApp = createApp({ ...ctx, moderationProvider: throwingModeration });
    expect(
      (
        await request(throwingApp)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "hello" })
      ).status,
    ).toBe(503);

    // Default UnconfiguredModerationProvider -> 503 (fail closed!)
    const defaultApp = createApp({
      ...ctx,
      moderationProvider: new UnconfiguredModerationProvider(),
    });
    expect(
      (
        await request(defaultApp)
          .post("/api/matches/demo/chat")
          .set("Authorization", `Bearer ${fanToken}`)
          .send({ text: "hello" })
      ).status,
    ).toBe(503);

    // Nothing persisted, nothing broadcast!
    await new Promise((r) => setTimeout(r, 100));
    expect(await ctx.prisma.chatMessage.count()).toBe(0);
    expect(await ctx.prisma.outboxEvent.count()).toBe(0);
    expect(wsClient.messages).toHaveLength(0);

    wsClient.ws.close();
  });

  it("enforces 5 messages per user per 10 seconds across two API instances", async () => {
    const appA = createApp({ ...ctx, moderationProvider: allowModeration });
    const appB = createApp({ ...ctx, moderationProvider: allowModeration });

    // Alternate across two independent Express instances sharing Redis DB /1
    for (let i = 1; i <= 5; i++) {
      const target = i % 2 === 1 ? appA : appB;
      const res = await request(target)
        .post("/api/matches/demo/chat")
        .set("Authorization", `Bearer ${fanToken}`)
        .send({ text: `Message ${i}` });
      expect(res.status).toBe(201);
    }

    const sixth = await request(appB)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "Message 6" });
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThan(0);

    expect(await ctx.prisma.chatMessage.count()).toBe(5);
  });

  it("persists, broadcasts across instances with match isolation, dedupes, and does not affect ball seq", async () => {
    const prismaA = createPrismaClient(ctx.env.databaseUrl);
    const prismaB = createPrismaClient(ctx.env.databaseUrl);
    const redisA: Redis = createRedisClient(ctx.env.redisUrl);
    const redisB: Redis = createRedisClient(ctx.env.redisUrl);
    const redisSubB: Redis = createRedisClient(ctx.env.redisUrl);

    const serverA = http.createServer(
      createApp({ env: ctx.env, prisma: prismaA, redis: redisA, moderationProvider: allowModeration }),
    );
    const serverB = http.createServer(
      createApp({ env: ctx.env, prisma: prismaB, redis: redisB, moderationProvider: allowModeration }),
    );
    await Promise.all([
      new Promise<void>((res) => serverA.listen(0, "127.0.0.1", res)),
      new Promise<void>((res) => serverB.listen(0, "127.0.0.1", res)),
    ]);
    const portB = (serverB.address() as { port: number }).port;
    const hubB = new MatchWebSocketHub({
      server: serverB,
      prisma: prismaB,
      redisSub: redisSubB,
      heartbeatIntervalMs: 0,
    });

    cleanups.push(async () => {
      await hubB.close();
      await Promise.all([
        new Promise<void>((res) => serverA.close(() => res())),
        new Promise<void>((res) => serverB.close(() => res())),
      ]);
      await redisSubB.quit();
      await redisA.quit();
      await redisB.quit();
      await prismaA.$disconnect();
      await prismaB.$disconnect();
    });

    const demoClientB = await openWs(`ws://127.0.0.1:${portB}/ws?matchId=demo&since=0`);
    const otherClientB = await openWs(`ws://127.0.0.1:${portB}/ws?matchId=other&since=0`);
    await new Promise((r) => setTimeout(r, 120));

    // Post chat on Instance A -> WS client on Instance B receives it
    const chatRes = await request(serverA)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "What a cover drive!" });
    expect(chatRes.status).toBe(201);
    expect(chatRes.body.message).toMatchObject({
      matchId: "demo",
      userId: fanId,
      userName: "Rohan",
      text: "What a cover drive!",
    });

    const [chatMsg] = await demoClientB.waitForCount(1);
    expect(chatMsg).toMatchObject({
      type: "chat",
      matchId: "demo",
      id: chatRes.body.message.id,
      text: "What a cover drive!",
    });

    // Outbox marked PUBLISHED after fast-path publish
    const outbox = await ctx.prisma.outboxEvent.findFirst({
      where: { aggregateId: chatRes.body.message.id },
    });
    expect(outbox?.status).toBe(OutboxStatus.PUBLISHED);
    expect(outbox?.seq).toBeNull();

    // Duplicate Redis publication of same chat message is deduplicated on WS client
    await ctx.redis.publish(
      getMatchEventsChannel("demo"),
      JSON.stringify({ type: "chat", ...chatRes.body.message }),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(demoClientB.messages).toHaveLength(1);
    expect(otherClientB.messages).toHaveLength(0);

    // Ball event seq=1 still arrives cleanly (chat did NOT touch ball lastSentSeq!)
    const b1 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    await ctx.redis.publish(
      getMatchEventsChannel("demo"),
      JSON.stringify({ type: "ball", ...b1.ball }),
    );

    const both = await demoClientB.waitForCount(2);
    expect(both[0]?.type).toBe("chat");
    expect(both[1]).toMatchObject({ type: "ball", seq: 1 });
    expect(otherClientB.messages).toHaveLength(0);

    demoClientB.ws.close();
    otherClientB.ws.close();
  });

  it("delivers PREDICTIONS_SETTLED and CHAT_APPROVED outbox events via Redis without affecting ball replay", async () => {
    const redisSub = createRedisClient(ctx.env.redisUrl);
    const flakyRedis = new Proxy(ctx.redis, {
      get(target, prop) {
        if (prop === "publish") {
          return async () => {
            const err = new Error(
              "Connection failed: rediss://user:super-secret@internal:6379",
            ) as Error & { code?: string };
            err.code = "ECONNRESET";
            throw err;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Redis;

    const server = http.createServer(
      createApp({
        env: ctx.env,
        prisma: ctx.prisma,
        redis: ctx.redis,
        moderationProvider: allowModeration,
      }),
    );
    const flakyChatApp = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: flakyRedis,
      moderationProvider: allowModeration,
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    const hub = new MatchWebSocketHub({
      server,
      prisma: ctx.prisma,
      redisSub,
      heartbeatIntervalMs: 0,
    });

    cleanups.push(async () => {
      await hub.close();
      await new Promise<void>((res) => server.close(() => res()));
      await redisSub.quit();
    });

    // Submit prediction for over 0, then complete over 0 -> emits PREDICTIONS_SETTLED outbox event
    const predRes = await request(server)
      .post("/api/matches/demo/predictions")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ innings: 1, over: 0, bucket: "6-10" });
    expect(predRes.status).toBe(201);

    for (let i = 0; i < 6; i++) {
      await appendNextBall(ctx.prisma, {
        matchId: "demo",
        autoLoop: true,
        rng: () => 0.3, // 1 run each -> 6 runs ("6-10")
      });
    }

    // Post chat whose fast-path Redis publish fails -> remains PENDING in OutboxEvent
    // and logs only sanitized diagnostic fields (no raw error message / credentials / chat text).
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let chatRes;
    try {
      chatRes = await request(flakyChatApp)
        .post("/api/matches/demo/chat")
        .set("Authorization", `Bearer ${fanToken}`)
        .send({ text: "Outbox fallback works!" });
    } finally {
      const warningLog = logSpy.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.includes("chat_fast_publish_failed"));
      logSpy.mockRestore();
      expect(warningLog).toBeDefined();
      const parsedLog = JSON.parse(warningLog!);
      expect(parsedLog).toMatchObject({
        level: "warn",
        event: "chat_fast_publish_failed",
        matchId: "demo",
        errorName: "Error",
        errorCode: "ECONNRESET",
      });
      expect("error" in parsedLog).toBe(false);
      expect(warningLog!).not.toContain("super-secret");
      expect(warningLog!).not.toContain("rediss://");
      expect(warningLog!).not.toContain("Outbox fallback works!");
    }
    expect(chatRes.status).toBe(201);

    const demoClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=4`);
    const otherClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=other&since=0`);

    // Initial replay delivers ONLY balls 5 and 6 (unaffected by pending non-ball outbox events)
    const replayed = await demoClient.waitForCount(2);
    expect(replayed.map((m) => [m.type, m.seq])).toEqual([
      ["ball", 5],
      ["ball", 6],
    ]);

    // Relay drains non-ball outbox events (PREDICTIONS_SETTLED + CHAT_APPROVED) in FIFO order
    const nonBallEvents = await claimNonBallOutboxEvents(ctx.prisma, {
      workerId: "audit-relay",
      leaseSeconds: 30,
      limit: 10,
    });
    expect(nonBallEvents.map((e) => e.eventType)).toEqual([
      "PREDICTIONS_SETTLED",
      "CHAT_APPROVED",
    ]);

    for (const evt of nonBallEvents) {
      await ctx.redis.publish(
        getMatchEventsChannel(evt.matchId),
        JSON.stringify(evt.payload),
      );
      await markOutboxPublished(ctx.prisma, {
        id: evt.id,
        leaseOwner: evt.leaseOwner,
        attempts: evt.attempts,
      });
    }

    const withAux = await demoClient.waitForCount(4);
    expect(withAux[2]?.type).toBe("leaderboard");
    expect(withAux[3]).toMatchObject({
      type: "chat",
      matchId: "demo",
      text: "Outbox fallback works!",
    });
    expect(otherClient.messages).toHaveLength(0);

    // Ball seq=7 still delivers cleanly in sequence right after leaderboard & chat
    const b7 = await appendNextBall(ctx.prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.1,
    });
    await ctx.redis.publish(
      getMatchEventsChannel("demo"),
      JSON.stringify({ type: "ball", ...b7.ball }),
    );
    const withBall7 = await demoClient.waitForCount(5);
    expect(withBall7[4]).toMatchObject({ type: "ball", seq: 7 });

    // Reconnecting client with since=5 gets ONLY balls [6, 7]
    const reconnected = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=5`);
    const replayCheck = await reconnected.waitForCount(2);
    expect(replayCheck.map((m) => [m.type, m.seq])).toEqual([
      ["ball", 6],
      ["ball", 7],
    ]);

    demoClient.ws.close();
    otherClient.ws.close();
    reconnected.ws.close();
  });

  it("returns bounded chronological APPROVED chat history with match isolation", async () => {
    const app = createApp({ ...ctx, moderationProvider: allowModeration });

    // 404 for unknown match
    expect((await request(app).get("/api/matches/missing/chat")).status).toBe(404);
    // 400 for invalid limit
    expect((await request(app).get("/api/matches/demo/chat?limit=0")).status).toBe(400);
    expect((await request(app).get("/api/matches/demo/chat?limit=101")).status).toBe(400);

    // Insert 3 approved messages on demo, 1 blocked on demo, and 1 approved on other
    const t0 = new Date("2026-12-23T05:00:00.000Z");
    await ctx.prisma.chatMessage.createMany({
      data: [
        { matchId: "demo", userId: fanId, text: "Msg 1", moderation: ModerationStatus.APPROVED, createdAt: new Date(t0.getTime() + 1000) },
        { matchId: "demo", userId: fanId, text: "Blocked msg", moderation: ModerationStatus.BLOCKED, moderationReason: "Abusive", createdAt: new Date(t0.getTime() + 2000) },
        { matchId: "demo", userId: fanId, text: "Msg 2", moderation: ModerationStatus.APPROVED, createdAt: new Date(t0.getTime() + 3000) },
        { matchId: "demo", userId: fanId, text: "Msg 3", moderation: ModerationStatus.APPROVED, createdAt: new Date(t0.getTime() + 5000) },
        { matchId: "other", userId: fanId, text: "Other match msg", moderation: ModerationStatus.APPROVED, createdAt: new Date(t0.getTime() + 6000) },
      ],
    });

    const fullRes = await request(app).get("/api/matches/demo/chat");
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.messages.map((m: { text: string }) => m.text)).toEqual([
      "Msg 1",
      "Msg 2",
      "Msg 3",
    ]);
    expect(fullRes.body.messages[0]).toMatchObject({
      matchId: "demo",
      userId: fanId,
      userName: "Rohan",
      text: "Msg 1",
    });

    // Limit returns the most recent N messages in chronological ascending order
    const limitedRes = await request(app).get("/api/matches/demo/chat?limit=2");
    expect(limitedRes.status).toBe(200);
    expect(limitedRes.body.messages.map((m: { text: string }) => m.text)).toEqual([
      "Msg 2",
      "Msg 3",
    ]);
  });

  it("isolates chat rate limits per user and resets after the 10-second TTL expires", async () => {
    const app = createApp({ ...ctx, moderationProvider: allowModeration });
    const jwtHelpers = createJwtHelpers(ctx.env);
    const fanB = await ctx.prisma.user.create({
      data: {
        email: "fanb@chat.local",
        name: "Meera",
        passwordHash: await hashPassword("Password123!"),
        role: UserRole.FAN,
      },
    });
    const fanBToken = jwtHelpers.signAccessToken({
      sub: fanB.id,
      role: "fan",
      tokenVersion: 0,
    });

    // Exhaust Fan A's 5-message limit -> 6th rejected with 429 + Retry-After
    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post("/api/matches/demo/chat")
        .set("Authorization", `Bearer ${fanToken}`)
        .send({ text: `Fan A msg ${i}` });
      expect(res.status).toBe(201);
    }
    const blockedA = await request(app)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "Fan A msg 6" });
    expect(blockedA.status).toBe(429);
    expect(Number(blockedA.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(blockedA.headers["retry-after"])).toBeLessThanOrEqual(10);

    // Fan B is unaffected (limit is strictly per-user, not global)
    const allowedB = await request(app)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ text: "Fan B msg 1" });
    expect(allowedB.status).toBe(201);
    expect(await ctx.prisma.chatMessage.count()).toBe(6);

    // Verify configured 10s Redis TTL, then fast-forward expiry deterministically via PEXPIRE
    const rlKey = `rl:chat:user:${fanId}`;
    const ttlSeconds = await ctx.redis.ttl(rlKey);
    expect(ttlSeconds).toBeGreaterThan(0);
    expect(ttlSeconds).toBeLessThanOrEqual(10);
    await ctx.redis.pexpire(rlKey, 80);
    await new Promise((r) => setTimeout(r, 150));

    // Fan A can submit again once the window expires
    const afterResetA = await request(app)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "Fan A after reset" });
    expect(afterResetA.status).toBe(201);
    expect(await ctx.prisma.chatMessage.count()).toBe(7);
  });

  it("ignores client-supplied userId, userName, and role fields in chat submissions", async () => {
    const redisSub = createRedisClient(ctx.env.redisUrl);
    const server: HttpServer = http.createServer(
      createApp({ ...ctx, moderationProvider: allowModeration }),
    );
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    const hub = new MatchWebSocketHub({
      server,
      prisma: ctx.prisma,
      redisSub,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(async () => {
      await hub.close();
      await new Promise<void>((res) => server.close(() => res()));
      await redisSub.quit();
    });

    const otherUser = await ctx.prisma.user.create({
      data: {
        email: "victim@chat.local",
        name: "Victim User",
        passwordHash: await hashPassword("Password123!"),
        role: UserRole.ADMIN,
      },
    });

    const wsClient = await openWs(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    await new Promise((r) => setTimeout(r, 80));

    const res = await request(server)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({
        text: "Real fan message",
        userId: otherUser.id,
        userName: "Spoofed Admin",
        role: "admin",
      });
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({
      matchId: "demo",
      userId: fanId,
      userName: "Rohan",
      text: "Real fan message",
    });
    expect("role" in res.body.message).toBe(false);

    const stored = await ctx.prisma.chatMessage.findUnique({
      where: { id: res.body.message.id },
    });
    expect(stored?.userId).toBe(fanId);

    const [wsMsg] = await wsClient.waitForCount(1);
    expect(wsMsg).toMatchObject({
      type: "chat",
      matchId: "demo",
      userId: fanId,
      userName: "Rohan",
      text: "Real fan message",
    });

    wsClient.ws.close();
  });
});
