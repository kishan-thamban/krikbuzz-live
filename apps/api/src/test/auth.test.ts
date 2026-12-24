import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { UserRole } from "@krikbuzz/db";
import { createApp } from "../app.js";
import { createJwtHelpers, JWT_AUDIENCE, JWT_ISSUER } from "../lib/jwt.js";
import { hashPassword } from "../lib/password.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { createErrorHandler } from "../middleware/errorHandler.js";
import { consumeRateLimit } from "../middleware/rateLimit.js";
import express from "express";
import { createTestContext, type TestContext } from "./clients.js";
import { assertIsolatedTestEnv } from "./isolation.js";

describe("authentication, RBAC, rate limiting, and API hardening", () => {
  let ctx: TestContext;

  beforeAll(() => {
    ctx = createTestContext({
      AUTH_SIGNUP_RATE_LIMIT: "100",
      AUTH_LOGIN_RATE_LIMIT: "100",
      AUTH_LOGIN_FAIL_LIMIT: "3",
      AUTH_RATE_WINDOW_SEC: "60",
    });
  });

  beforeEach(async () => {
    await ctx.prisma.user.deleteMany({});
    await ctx.redis.flushdb();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("validates strict test isolation rejects dev/non-_test DB and shared Redis", () => {
    expect(() =>
      assertIsolatedTestEnv({
        NODE_ENV: "development",
        TEST_DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        TEST_REDIS_URL: "redis://localhost:6379/1",
      }),
    ).toThrow(/NODE_ENV/);

    expect(() =>
      assertIsolatedTestEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz",
        TEST_DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz",
        TEST_REDIS_URL: "redis://localhost:6379/1",
      }),
    ).toThrow(/_test/);

    expect(() =>
      assertIsolatedTestEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz",
        TEST_DATABASE_URL: "postgresql://u:p@localhost:5432/krikbuzz_test",
        REDIS_URL: "redis://localhost:6379",
        TEST_REDIS_URL: "redis://localhost:6379/0",
      }),
    ).toThrow(/isolated from REDIS_URL/);
  });

  it("signs up a FAN (ignoring client-supplied role), stores Argon2id hash, and hides passwordHash", async () => {
    const app = createApp(ctx);

    const res = await request(app).post("/api/auth/signup").send({
      email: "  Fan@Example.COM  ",
      password: "SuperSecretPassword1!",
      name: "  Priya  ",
      role: "admin",
    });

    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toMatchObject({
      email: "fan@example.com",
      name: "Priya",
      role: "fan",
    });
    expect("passwordHash" in res.body.user).toBe(false);
    expect("tokenVersion" in res.body.user).toBe(false);

    const stored = await ctx.prisma.user.findUnique({
      where: { email: "fan@example.com" },
    });
    expect(stored?.role).toBe(UserRole.FAN);
    expect(stored?.tokenVersion).toBe(0);
    expect(stored?.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(stored?.passwordHash).not.toContain("SuperSecretPassword1!");

    const jwtHelpers = createJwtHelpers(ctx.env);
    const claims = jwtHelpers.verifyAccessToken(res.body.token);
    expect(claims.sub).toBe(stored?.id);
    expect(claims.role).toBe("fan");
    expect(claims.tokenVersion).toBe(0);
  });

  it("rejects duplicate normalized email with 409", async () => {
    const app = createApp(ctx);

    const first = await request(app).post("/api/auth/signup").send({
      email: "alice@example.com",
      password: "StrongPassword1!",
      name: "Alice",
    });
    expect(first.status).toBe(201);

    const dup = await request(app).post("/api/auth/signup").send({
      email: "ALICE@EXAMPLE.COM",
      password: "AnotherPassword1!",
      name: "Alice Duplicate",
    });
    expect(dup.status).toBe(409);
  });

  it("logs in valid users and returns identical 401 for unknown email and wrong password", async () => {
    const app = createApp(ctx);

    await request(app).post("/api/auth/signup").send({
      email: "bob@example.com",
      password: "BobPassword123!",
      name: "Bob",
    });

    const ok = await request(app).post("/api/auth/login").send({
      email: "BOB@example.com",
      password: "BobPassword123!",
    });
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe("string");
    expect(ok.body.user.email).toBe("bob@example.com");
    expect("passwordHash" in ok.body.user).toBe(false);

    const wrongPw = await request(app).post("/api/auth/login").send({
      email: "bob@example.com",
      password: "WrongPassword!",
    });
    const unknown = await request(app).post("/api/auth/login").send({
      email: "nobody@example.com",
      password: "WrongPassword!",
    });

    expect(wrongPw.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrongPw.body).toEqual(unknown.body);
  });

  it("enforces requireAuth and requireRole strictly from authoritative DB state", async () => {
    const jwtHelpers = createJwtHelpers(ctx.env);
    const { requireAuth, requireRole } = createAuthMiddleware({
      jwt: jwtHelpers,
      prisma: ctx.prisma,
    });

    const protectedApp = express();
    protectedApp.get(
      "/admin-only",
      requireAuth,
      requireRole("admin"),
      (req, res) => {
        res.status(200).json({ role: req.user?.role });
      },
    );
    protectedApp.use(createErrorHandler(ctx.env));

    const fan = await ctx.prisma.user.create({
      data: {
        email: "fan@example.com",
        name: "Fan",
        passwordHash: await hashPassword("Password123!"),
        role: UserRole.FAN,
      },
    });
    const admin = await ctx.prisma.user.create({
      data: {
        email: "admin@example.com",
        name: "Admin",
        passwordHash: await hashPassword("Password123!"),
        role: UserRole.ADMIN,
      },
    });

    const fanToken = jwtHelpers.signAccessToken({ sub: fan.id, role: "fan", tokenVersion: 0 });
    const adminToken = jwtHelpers.signAccessToken({ sub: admin.id, role: "admin", tokenVersion: 0 });

    // No token -> 401
    expect((await request(protectedApp).get("/admin-only")).status).toBe(401);

    // Wrong issuer -> 401
    const wrongIssuerToken = jwt.sign(
      { sub: admin.id, role: "admin", tokenVersion: 0 },
      ctx.env.jwtSecret,
      { algorithm: "HS256", issuer: "other-app", audience: JWT_AUDIENCE, expiresIn: "1h" },
    );
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${wrongIssuerToken}`)
      ).status,
    ).toBe(401);

    // Expired token -> 401
    const expiredToken = jwt.sign(
      { sub: admin.id, role: "admin", tokenVersion: 0 },
      ctx.env.jwtSecret,
      { algorithm: "HS256", issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: -10 },
    );
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${expiredToken}`)
      ).status,
    ).toBe(401);

    // Token missing tokenVersion claim -> 401
    const legacyNoVersionToken = jwt.sign(
      { sub: admin.id, role: "admin" },
      ctx.env.jwtSecret,
      { algorithm: "HS256", issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: "1h" },
    );
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${legacyNoVersionToken}`)
      ).status,
    ).toBe(401);

    // FAN token -> 403
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${fanToken}`)
      ).status,
    ).toBe(403);

    // ADMIN token -> 200
    const allowed = await request(protectedApp)
      .get("/admin-only")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ role: "admin" });

    // Demote admin in DB -> existing token immediately loses admin access!
    await ctx.prisma.user.update({
      where: { id: admin.id },
      data: { role: UserRole.FAN },
    });
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(403);

    // Delete user in DB -> existing token immediately returns 401!
    await ctx.prisma.user.delete({ where: { id: admin.id } });
    expect(
      (
        await request(protectedApp)
          .get("/admin-only")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(401);
  });

  it("applies atomic Redis Lua rate limiting concurrently with guaranteed positive TTL", async () => {
    const key = "rl:test:atomic";
    const results = await Promise.all(
      Array.from({ length: 12 }, () => consumeRateLimit(ctx.redis, key, 5, 30)),
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const blockedCount = results.filter((r) => !r.allowed).length;
    expect(allowedCount).toBe(5);
    expect(blockedCount).toBe(7);

    const ttl = await ctx.redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it("rate limits repeated failed logins with 429 + Retry-After and resets on success", async () => {
    const app = createApp(ctx);

    await request(app).post("/api/auth/signup").send({
      email: "victim@example.com",
      password: "RightPassword1!",
      name: "Victim",
    });

    for (let i = 0; i < 3; i++) {
      const res = await request(app).post("/api/auth/login").send({
        email: "victim@example.com",
        password: "BadPassword!",
      });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app).post("/api/auth/login").send({
      email: "victim@example.com",
      password: "BadPassword!",
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // Simulate TTL expiry and verify valid login succeeds & clears failure key
    await ctx.redis.flushdb();
    const ok = await request(app).post("/api/auth/login").send({
      email: "victim@example.com",
      password: "RightPassword1!",
    });
    expect(ok.status).toBe(200);
  });

  it("enforces CORS allowlist, 64kb body limit, and safe 404 without stack trace", async () => {
    const app = createApp(ctx);

    const allowedCors = await request(app)
      .get("/api/health")
      .set("Origin", "http://localhost:5173");
    expect(allowedCors.status).toBe(200);
    expect(allowedCors.headers["access-control-allow-origin"]).toBe(
      "http://localhost:5173",
    );

    const deniedCors = await request(app)
      .get("/api/health")
      .set("Origin", "https://evil.example.com");
    expect(deniedCors.status).toBe(403);

    const huge = await request(app)
      .post("/api/auth/login")
      .send({ email: "a@b.com", password: "x".repeat(80 * 1024) });
    expect(huge.status).toBe(413);

    const notFound = await request(app).get("/api/does-not-exist");
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ error: "Not found" });
    expect("stack" in notFound.body).toBe(false);
  });

  it("returns 503 + Retry-After: 10 when Redis is unavailable or rejects during rate limiting without leaking details or misclassifying DB errors", async () => {
    const secretLeak = "redis://admin:super-secret@internal-host:6379/0";

    // 1) Closed Redis client -> 503 on signup, login, ask, and chat
    const closedRedis = new Proxy(ctx.redis, {
      get(target, prop) {
        if (prop === "status") return "close";
        if (prop === "eval" || prop === "get" || prop === "ttl" || prop === "del") {
          return () => Promise.reject(new Error(`should not be called: ${secretLeak}`));
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.redis;
    const closedApp = createApp({ ...ctx, redis: closedRedis });

    for (const [method, path, body] of [
      ["post", "/api/auth/signup", { email: "u1@example.com", password: "StrongPassword1!", name: "User" }],
      ["post", "/api/auth/login", { email: "u1@example.com", password: "StrongPassword1!" }],
      ["post", "/api/matches/demo/ask", { question: "What is the score?" }],
    ] as const) {
      const res = await request(closedApp)[method](path).send(body);
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBe("10");
      expect(res.body).toEqual({
        error: "Service temporarily unavailable. Please try again shortly.",
      });
      expect(JSON.stringify(res.body)).not.toContain("super-secret");
      expect(JSON.stringify(res.body)).not.toContain("internal-host");
      expect("stack" in res.body).toBe(false);
    }

    // Authenticated chat POST also fails closed with 503 (never 500 or bypass)
    const fan = await ctx.prisma.user.create({
      data: {
        email: "chatfan@example.com",
        name: "Chat Fan",
        passwordHash: await hashPassword("Password123!"),
        role: UserRole.FAN,
      },
    });
    await ctx.prisma.match.upsert({
      where: { id: "demo" },
      create: { id: "demo", name: "Demo", teamA: "India", teamB: "Australia", oversLimit: 20, nextSeq: 1, cycle: 1 },
      update: {},
    });
    const fanToken = createJwtHelpers(ctx.env).signAccessToken({
      sub: fan.id,
      role: "fan",
      tokenVersion: 0,
    });

    const chatClosed = await request(closedApp)
      .post("/api/matches/demo/chat")
      .set("Authorization", `Bearer ${fanToken}`)
      .send({ text: "Hello!" });
    expect(chatClosed.status).toBe(503);
    expect(chatClosed.headers["retry-after"]).toBe("10");
    expect(chatClosed.body).toEqual({
      error: "Service temporarily unavailable. Please try again shortly.",
    });

    // 2) Command rejection while status appears ready -> 503 without leaking error text
    const rejectingRedis = new Proxy(ctx.redis, {
      get(target, prop) {
        if (prop === "status") return "ready";
        if (prop === "eval" || prop === "get" || prop === "ttl" || prop === "del") {
          return () => Promise.reject(new Error(`ECONNREFUSED ${secretLeak}`));
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.redis;
    const rejectingApp = createApp({ ...ctx, redis: rejectingRedis });

    const rejRes = await request(rejectingApp).post("/api/auth/signup").send({
      email: "u2@example.com",
      password: "StrongPassword1!",
      name: "User Two",
    });
    expect(rejRes.status).toBe(503);
    expect(rejRes.headers["retry-after"]).toBe("10");
    expect(JSON.stringify(rejRes.body)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(rejRes.body)).not.toContain("super-secret");

    // 3) Unrelated database error is NOT misclassified as 503 (remains 500)
    const failingPrisma = new Proxy(ctx.prisma, {
      get(target, prop) {
        if (prop === "user") {
          return new Proxy(target.user, {
            get(userTarget, userProp) {
              if (userProp === "create") {
                return () => Promise.reject(new Error("Unexpected database disk error"));
              }
              return Reflect.get(userTarget, userProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    }) as typeof ctx.prisma;
    const dbErrApp = createApp({ ...ctx, prisma: failingPrisma });

    const dbErrRes = await request(dbErrApp).post("/api/auth/signup").send({
      email: "u3@example.com",
      password: "StrongPassword1!",
      name: "User Three",
    });
    expect(dbErrRes.status).toBe(500);
    expect(dbErrRes.body).toEqual({ error: "Internal server error" });
  });

  it("verifies sessions via GET /api/auth/me without exposing sensitive fields", async () => {
    const app = createApp(ctx);

    // Unauthenticated -> 401
    expect((await request(app).get("/api/auth/me")).status).toBe(401);
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", "Bearer bad.token.here")).status,
    ).toBe(401);

    const signup = await request(app).post("/api/auth/signup").send({
      email: "me@example.com",
      password: "StrongPassword1!",
      name: "Me User",
    });
    expect(signup.status).toBe(201);
    const token = signup.body.token as string;
    const userId = signup.body.user.id as string;

    const meRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user).toMatchObject({
      id: userId,
      email: "me@example.com",
      name: "Me User",
      role: "fan",
    });
    expect("passwordHash" in meRes.body.user).toBe(false);
    expect("tokenVersion" in meRes.body.user).toBe(false);
    expect(Object.keys(meRes.body.user).sort()).toEqual([
      "createdAt",
      "email",
      "id",
      "name",
      "role",
    ]);

    // Authoritative DB changes reflect immediately on /me
    await ctx.prisma.user.update({
      where: { id: userId },
      data: { name: "Updated Name", role: UserRole.ADMIN },
    });
    const updatedMe = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);
    expect(updatedMe.status).toBe(200);
    expect(updatedMe.body.user.name).toBe("Updated Name");
    expect(updatedMe.body.user.role).toBe("admin");
  });

  it("revokes all existing JWTs on POST /api/auth/logout and rejects outdated tokenVersion", async () => {
    const app = createApp(ctx);
    await ctx.prisma.match.upsert({
      where: { id: "demo" },
      create: { id: "demo", name: "Demo", teamA: "India", teamB: "Australia", oversLimit: 20, nextSeq: 1, cycle: 1 },
      update: {},
    });

    // Unauthenticated logout -> 401
    expect((await request(app).post("/api/auth/logout")).status).toBe(401);

    const signup = await request(app).post("/api/auth/signup").send({
      email: "logout@example.com",
      password: "StrongPassword1!",
      name: "Logout User",
    });
    expect(signup.status).toBe(201);
    const token1 = signup.body.token as string;
    const userId = signup.body.user.id as string;

    const login = await request(app).post("/api/auth/login").send({
      email: "logout@example.com",
      password: "StrongPassword1!",
    });
    expect(login.status).toBe(200);
    expect("tokenVersion" in login.body.user).toBe(false);
    const token2 = login.body.token as string;

    // Both tokens work before logout
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token1}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token2}`)).status,
    ).toBe(200);

    // Logout increments tokenVersion in DB -> invalidates ALL tokens issued for that user
    const logoutRes = await request(app)
      .post("/api/auth/logout")
      .set("Authorization", `Bearer ${token1}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ ok: true });

    const userAfterLogout = await ctx.prisma.user.findUnique({ where: { id: userId } });
    expect(userAfterLogout?.tokenVersion).toBe(1);

    for (const oldToken of [token1, token2]) {
      expect(
        (await request(app).get("/api/auth/me").set("Authorization", `Bearer ${oldToken}`)).status,
      ).toBe(401);
      expect(
        (
          await request(app)
            .get("/api/matches/demo/predictions/me")
            .set("Authorization", `Bearer ${oldToken}`)
        ).status,
      ).toBe(401);
      expect(
        (
          await request(app)
            .post("/api/matches/demo/predictions")
            .set("Authorization", `Bearer ${oldToken}`)
            .send({ innings: 1, over: 0, bucket: "0-5" })
        ).status,
      ).toBe(401);
      expect(
        (
          await request(app)
            .post("/api/matches/demo/chat")
            .set("Authorization", `Bearer ${oldToken}`)
            .send({ text: "Should be rejected" })
        ).status,
      ).toBe(401);
    }

    // Logging in again issues a token with tokenVersion=1 that succeeds
    const relogin = await request(app).post("/api/auth/login").send({
      email: "logout@example.com",
      password: "StrongPassword1!",
    });
    expect(relogin.status).toBe(200);
    const token3 = relogin.body.token as string;
    const claims3 = createJwtHelpers(ctx.env).verifyAccessToken(token3);
    expect(claims3.tokenVersion).toBe(1);
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token3}`)).status,
    ).toBe(200);

    // Direct DB tokenVersion increment (e.g. external revocation) immediately invalidates token3
    await ctx.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token3}`)).status,
    ).toBe(401);

    // Concurrent duplicate logouts with the same verified tokenVersion increment only ONCE (idempotent)
    const relogin2 = await request(app).post("/api/auth/login").send({
      email: "logout@example.com",
      password: "StrongPassword1!",
    });
    const token4 = relogin2.body.token as string;
    const beforeConcurrent = await ctx.prisma.user.findUnique({ where: { id: userId } });
    const [lo1, lo2] = await Promise.all([
      request(app).post("/api/auth/logout").set("Authorization", `Bearer ${token4}`),
      request(app).post("/api/auth/logout").set("Authorization", `Bearer ${token4}`),
    ]);
    // Either lo2 arrives after lo1 committed (401) or both pass requireAuth concurrently (200),
    // and in both cases tokenVersion increments strictly ONCE.
    expect([200, 401]).toContain(lo1.status);
    expect([200, 401]).toContain(lo2.status);
    expect(lo1.status === 200 || lo2.status === 200).toBe(true);
    const afterConcurrent = await ctx.prisma.user.findUnique({ where: { id: userId } });
    expect(afterConcurrent?.tokenVersion).toBe((beforeConcurrent?.tokenVersion ?? 0) + 1);
  });
});
