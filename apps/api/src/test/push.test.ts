import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { MatchStatus } from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers } from "../lib/jwt.js";
import { createTestContext, type TestContext } from "./clients.js";

const VALID_SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/example-endpoint-token-123",
  keys: {
    p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    auth: "tBHItJI5svbpez7KI4CCXg",
  },
};

describe("web push subscription API", () => {
  let ctx: TestContext;
  let fanAToken: string;
  let fanBToken: string;

  beforeAll(async () => {
    ctx = createTestContext({
      WEB_PUSH_ENABLED: "true",
      VAPID_PUBLIC_KEY: "test-public-vapid-key-value",
      VAPID_PRIVATE_KEY: "test-private-vapid-key-secret",
      VAPID_SUBJECT: "mailto:test@krikbuzz.example",
    });
    const jwt = createJwtHelpers(ctx.env);

    await ctx.prisma.pushDelivery.deleteMany({});
    await ctx.prisma.pushSubscription.deleteMany({});
    await ctx.prisma.user.deleteMany({});
    await ctx.prisma.match.deleteMany({});

    const userA = await ctx.prisma.user.create({
      data: {
        name: "Fan A",
        email: "fana@push.test",
        passwordHash: "hash",
        role: "FAN",
      },
    });
    const userB = await ctx.prisma.user.create({
      data: {
        name: "Fan B",
        email: "fanb@push.test",
        passwordHash: "hash",
        role: "FAN",
      },
    });
    fanAToken = jwt.signAccessToken({ sub: userA.id, role: "fan", tokenVersion: 0 });
    fanBToken = jwt.signAccessToken({ sub: userB.id, role: "fan", tokenVersion: 0 });
  });

  beforeEach(async () => {
    await ctx.prisma.pushDelivery.deleteMany({});
    await ctx.prisma.pushSubscription.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.redis.flushdb();
    await ctx.prisma.match.create({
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
    await ctx.cleanup();
  });

  it("reports disabled config cleanly without leaking secrets and returns 503 on subscribe", async () => {
    const disabledCtx = createTestContext({ WEB_PUSH_ENABLED: "false" });
    try {
      const app = createApp({
        env: disabledCtx.env,
        prisma: disabledCtx.prisma,
        redis: disabledCtx.redis,
      });

      const cfg = await request(app).get("/api/push/config");
      expect(cfg.status).toBe(200);
      expect(cfg.body).toEqual({ enabled: false, publicKey: null });

      const caps = await request(app).get("/api/capabilities");
      expect(caps.status).toBe(200);
      expect(caps.body.wicketPush).toBe(false);

      const res = await request(app)
        .post("/api/matches/demo/push-subscriptions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send(VALID_SUB);
      expect(res.status).toBe(503);
    } finally {
      await disabledCtx.cleanup();
    }
  });

  it("exposes only publicKey on /api/push/config when enabled", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis });
    const cfg = await request(app).get("/api/push/config");
    expect(cfg.status).toBe(200);
    expect(cfg.body).toEqual({
      enabled: true,
      publicKey: "test-public-vapid-key-value",
    });
    expect(JSON.stringify(cfg.body)).not.toContain("test-private-vapid-key-secret");
    expect(JSON.stringify(cfg.body)).not.toContain("mailto:");
  });

  it("enforces authentication, HTTPS endpoint validation, and match existence", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis });

    const unauth = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .send(VALID_SUB);
    expect(unauth.status).toBe(401);

    const insecure = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "http://insecure.example/push",
      });
    expect(insecure.status).toBe(400);

    const badKey = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        keys: { p256dh: "bad key with spaces!", auth: "short" },
      });
    expect(badKey.status).toBe(400);

    const missingMatch = await request(app)
      .post("/api/matches/nonexistent/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send(VALID_SUB);
    expect(missingMatch.status).toBe(404);
  });

  it("handles duplicate subscriptions idempotently, caps per user/match, and enforces unsubscribe ownership", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis });

    // Create returns 201
    const first = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send(VALID_SUB);
    expect(first.status).toBe(201);
    expect(first.body.duplicate).toBe(false);

    // Duplicate returns 200 without inserting a second row
    const dup = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send(VALID_SUB);
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
    expect(await ctx.prisma.pushSubscription.count({ where: { matchId: "demo" } })).toBe(1);

    // Fan A sees subscription; Fan B does not
    const mineA = await request(app)
      .get("/api/matches/demo/push-subscriptions/me")
      .set("Authorization", `Bearer ${fanAToken}`);
    expect(mineA.status).toBe(200);
    expect(mineA.body.subscribed).toBe(true);

    const mineB = await request(app)
      .get("/api/matches/demo/push-subscriptions/me")
      .set("Authorization", `Bearer ${fanBToken}`);
    expect(mineB.status).toBe(200);
    expect(mineB.body.subscribed).toBe(false);

    // Fan B CANNOT delete Fan A's subscription
    const crossDelete = await request(app)
      .delete("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ endpoint: VALID_SUB.endpoint });
    expect(crossDelete.status).toBe(200);
    expect(crossDelete.body.removed).toBe(0);
    expect(await ctx.prisma.pushSubscription.count({ where: { matchId: "demo" } })).toBe(1);

    // Fan A CAN unsubscribe
    const ownDelete = await request(app)
      .delete("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ endpoint: VALID_SUB.endpoint });
    expect(ownDelete.status).toBe(200);
    expect(ownDelete.body.removed).toBe(1);
    expect(await ctx.prisma.pushSubscription.count({ where: { matchId: "demo" } })).toBe(0);

    // Enforce max 5 subscriptions per user/match
    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post("/api/matches/demo/push-subscriptions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send({
          ...VALID_SUB,
          endpoint: `https://fcm.googleapis.com/fcm/send/sub-${i}`,
        });
      expect(res.status).toBe(201);
    }
    const overLimit = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "https://fcm.googleapis.com/fcm/send/sub-6",
      });
    expect(overLimit.status).toBe(429);

    // Same-user duplicate of an existing subscription stays idempotent even at 5/5 cap
    const sameUserDupAtCap = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
      });
    expect(sameUserDupAtCap.status).toBe(200);
    expect(sameUserDupAtCap.body.duplicate).toBe(true);
  });

  it("enforces max 5 cap on cross-user endpoint reassignment when target user is full, allows when below 5", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis });

    // Fan B owns shared endpoint
    const fanBCreate = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "https://fcm.googleapis.com/fcm/send/shared-device",
      });
    expect(fanBCreate.status).toBe(201);

    // Fan A fills all 5 slots
    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post("/api/matches/demo/push-subscriptions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send({
          ...VALID_SUB,
          endpoint: `https://fcm.googleapis.com/fcm/send/fan-a-${i}`,
        });
      expect(res.status).toBe(201);
    }

    // Fan A is at 5/5 -> reassigning Fan B's endpoint MUST fail with 429 (cannot bypass cap)
    const blockedReassign = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "https://fcm.googleapis.com/fcm/send/shared-device",
      });
    expect(blockedReassign.status).toBe(429);

    // Fan B still owns shared-device
    const fanBMine = await request(app)
      .get("/api/matches/demo/push-subscriptions/me")
      .set("Authorization", `Bearer ${fanBToken}`);
    expect(fanBMine.body.endpoints).toContain(
      "https://fcm.googleapis.com/fcm/send/shared-device",
    );

    // Fan A frees 1 slot -> reassignment now succeeds (200 duplicate: true)
    const freed = await request(app)
      .delete("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ endpoint: "https://fcm.googleapis.com/fcm/send/fan-a-5" });
    expect(freed.status).toBe(200);
    expect(freed.body.removed).toBe(1);

    const allowedReassign = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({
        ...VALID_SUB,
        endpoint: "https://fcm.googleapis.com/fcm/send/shared-device",
      });
    expect(allowedReassign.status).toBe(200);
    expect(allowedReassign.body.duplicate).toBe(true);

    const fanBMineAfter = await request(app)
      .get("/api/matches/demo/push-subscriptions/me")
      .set("Authorization", `Bearer ${fanBToken}`);
    expect(fanBMineAfter.body.subscribed).toBe(false);
  });

  it("rate limits push mutations per user with 429 + Retry-After and fails closed with 503 when Redis fails", async () => {
    const app = createApp({ env: ctx.env, prisma: ctx.prisma, redis: ctx.redis });

    // Exhaust 10 mutations / 60s window across POST + DELETE
    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .delete("/api/matches/demo/push-subscriptions")
        .set("Authorization", `Bearer ${fanAToken}`)
        .send({ endpoint: `https://fcm.googleapis.com/fcm/send/rl-${i}` });
      expect(res.status).toBe(200);
    }

    const limitedPost = await request(app)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send(VALID_SUB);
    expect(limitedPost.status).toBe(429);
    expect(limitedPost.headers["retry-after"]).toBeDefined();

    const limitedDelete = await request(app)
      .delete("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanAToken}`)
      .send({ endpoint: VALID_SUB.endpoint });
    expect(limitedDelete.status).toBe(429);
    expect(limitedDelete.headers["retry-after"]).toBeDefined();

    // Redis outage -> fails closed with 503 + Retry-After: 10 on BOTH POST and DELETE
    const brokenRedis = {
      status: "ready",
      eval: async () => {
        throw new Error("Redis connection reset");
      },
    } as unknown as typeof ctx.redis;
    const outageApp = createApp({
      env: ctx.env,
      prisma: ctx.prisma,
      redis: brokenRedis,
    });

    const outagePost = await request(outageApp)
      .post("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send(VALID_SUB);
    expect(outagePost.status).toBe(503);
    expect(outagePost.headers["retry-after"]).toBe("10");

    const outageDelete = await request(outageApp)
      .delete("/api/matches/demo/push-subscriptions")
      .set("Authorization", `Bearer ${fanBToken}`)
      .send({ endpoint: VALID_SUB.endpoint });
    expect(outageDelete.status).toBe(503);
    expect(outageDelete.headers["retry-after"]).toBe("10");
  });
});
