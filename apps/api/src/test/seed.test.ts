import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MatchStatus, UserRole } from "@krikbuzz/db";
import { hashPassword, verifyPassword } from "../lib/password.js";
import { runSeed } from "../scripts/seed.js";
import { createTestContext, type TestContext } from "./clients.js";

describe("safe idempotent seed", () => {
  let ctx: TestContext;

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.user.deleteMany({});
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("creates demo match and admin idempotently without resetting active match state", async () => {
    const first = await runSeed(ctx.prisma, {
      adminEmail: "admin@example.com",
      adminPassword: "InitialAdminPassword1!",
      adminName: "Admin",
    });
    expect(first).toEqual({
      demoMatchId: "demo",
      adminAction: "created",
      fanAction: "skipped",
    });

    // Simulate match progress
    await ctx.prisma.match.update({
      where: { id: "demo" },
      data: { nextSeq: 15, cycle: 2, status: MatchStatus.LIVE },
    });

    // Re-run seed with a different admin password -> MUST preserve both match state & admin password
    const second = await runSeed(ctx.prisma, {
      adminEmail: "ADMIN@example.com",
      adminPassword: "DifferentPassword999!",
      adminName: "Admin Renamed",
    });
    expect(second).toEqual({
      demoMatchId: "demo",
      adminAction: "preserved",
      fanAction: "skipped",
    });

    const match = await ctx.prisma.match.findUnique({ where: { id: "demo" } });
    expect(match?.nextSeq).toBe(15);
    expect(match?.cycle).toBe(2);

    const admin = await ctx.prisma.user.findUnique({
      where: { email: "admin@example.com" },
    });
    expect(admin?.role).toBe(UserRole.ADMIN);
    expect(
      await verifyPassword(admin!.passwordHash, "InitialAdminPassword1!"),
    ).toBe(true);
    expect(
      await verifyPassword(admin!.passwordHash, "DifferentPassword999!"),
    ).toBe(false);
  });

  it("refuses to silently promote an existing FAN account to ADMIN on email collision", async () => {
    await ctx.prisma.user.create({
      data: {
        email: "existing@example.com",
        name: "Regular Fan",
        passwordHash: await hashPassword("FanPassword123!"),
        role: UserRole.FAN,
      },
    });

    await expect(
      runSeed(ctx.prisma, {
        adminEmail: "existing@example.com",
        adminPassword: "AdminPassword123!",
      }),
    ).rejects.toThrow(/Refusing to promote existing FAN account/);

    const user = await ctx.prisma.user.findUnique({
      where: { email: "existing@example.com" },
    });
    expect(user?.role).toBe(UserRole.FAN);
  });
});
