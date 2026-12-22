import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  advanceMatchNextSeq,
  DismissalType,
  lockMatchRow,
  MatchStatus,
  OutboxStatus,
} from "@krikbuzz/db";
import { createTestContext, type TestContext } from "./clients.js";

describe("match-row locking, rollback safety, and SQL CHECK constraints", () => {
  let ctx: TestContext;
  const matchId = "test-lock-match";

  beforeAll(() => {
    ctx = createTestContext();
  });

  beforeEach(async () => {
    await ctx.prisma.outboxEvent.deleteMany({});
    await ctx.prisma.ball.deleteMany({});
    await ctx.prisma.match.deleteMany({});
    await ctx.prisma.match.create({
      data: {
        id: matchId,
        name: "Test Match",
        teamA: "Team A",
        teamB: "Team B",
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

  it("allocates unique contiguous sequence numbers under 20 concurrent transactions", async () => {
    const seqs = await Promise.all(
      Array.from({ length: 20 }, () =>
        ctx.prisma.$transaction(async (tx) => {
          const locked = await lockMatchRow(tx, matchId);
          const seq = locked.nextSeq;
          await tx.ball.create({
            data: {
              matchId,
              seq,
              cycle: locked.cycle,
              innings: 1,
              over: Math.floor((seq - 1) / 6),
              ball: ((seq - 1) % 6) + 1,
              battingTeam: "Team A",
              bowlingTeam: "Team B",
              batter: "Batter 1",
              bowler: "Bowler 1",
              runs: 1,
              extras: 0,
              totalRuns: 1,
              wicket: false,
              legalBall: true,
            },
          });
          await advanceMatchNextSeq(tx, matchId, seq);
          return seq;
        }),
      ),
    );

    const sorted = seqs.slice().sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    const match = await ctx.prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.nextSeq).toBe(21);
  });

  it("does not consume a sequence number when Ball insertion fails and rolls back", async () => {
    await expect(
      ctx.prisma.$transaction(async (tx) => {
        const locked = await lockMatchRow(tx, matchId);
        const seq = locked.nextSeq;
        await advanceMatchNextSeq(tx, matchId, seq);
        // Deliberately violate Ball_totalRuns_sum CHECK constraint to trigger rollback
        await tx.ball.create({
          data: {
            matchId,
            seq,
            cycle: locked.cycle,
            innings: 1,
            over: 0,
            ball: 1,
            battingTeam: "Team A",
            bowlingTeam: "Team B",
            batter: "Batter 1",
            bowler: "Bowler 1",
            runs: 4,
            extras: 0,
            totalRuns: 99,
            wicket: false,
            legalBall: true,
          },
        });
      }),
    ).rejects.toThrow();

    const afterRollback = await ctx.prisma.match.findUnique({
      where: { id: matchId },
    });
    expect(afterRollback?.nextSeq).toBe(1);
    expect(await ctx.prisma.ball.count({ where: { matchId } })).toBe(0);
  });

  it("enforces Ball CHECK constraints for numbering, extras, legality, and dismissals", async () => {
    const validBase = {
      matchId,
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ball: 1,
      battingTeam: "Team A",
      bowlingTeam: "Team B",
      batter: "Batter 1",
      bowler: "Bowler 1",
      runs: 0,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      extras: 0,
      totalRuns: 0,
      wicket: false,
      legalBall: true,
    };

    // ball = 0 rejected
    await expect(
      ctx.prisma.ball.create({ data: { ...validBase, ball: 0 } }),
    ).rejects.toThrow();

    // wide + no-ball rejected
    await expect(
      ctx.prisma.ball.create({
        data: { ...validBase, wideRuns: 1, noBallRuns: 1, extras: 2, totalRuns: 2, legalBall: false },
      }),
    ).rejects.toThrow();

    // wide with legalBall = true rejected
    await expect(
      ctx.prisma.ball.create({
        data: { ...validBase, wideRuns: 1, extras: 1, totalRuns: 1, legalBall: true },
      }),
    ).rejects.toThrow();

    // bye + batter runs rejected
    await expect(
      ctx.prisma.ball.create({
        data: { ...validBase, runs: 1, byeRuns: 1, extras: 1, totalRuns: 2 },
      }),
    ).rejects.toThrow();

    // wicket = true without dismissal fields rejected
    await expect(
      ctx.prisma.ball.create({ data: { ...validBase, wicket: true } }),
    ).rejects.toThrow();

    // wicket = false with dismissal fields rejected
    await expect(
      ctx.prisma.ball.create({
        data: {
          ...validBase,
          wicket: false,
          dismissalType: DismissalType.BOWLED,
          dismissedBatter: "Batter 1",
        },
      }),
    ).rejects.toThrow();

    // Valid no-ball + 4 byes + non-striker run-out succeeds
    const ok = await ctx.prisma.ball.create({
      data: {
        ...validBase,
        noBallRuns: 1,
        byeRuns: 4,
        extras: 5,
        totalRuns: 5,
        legalBall: false,
        wicket: true,
        dismissalType: DismissalType.RUN_OUT,
        dismissedBatter: "Non Striker",
      },
    });
    expect(ok.id).toBeDefined();
  });

  it("enforces OutboxEvent PROCESSING lease CHECK constraint", async () => {
    await expect(
      ctx.prisma.outboxEvent.create({
        data: {
          matchId,
          eventType: "BALL_COMMITTED",
          aggregateId: "ball-1",
          seq: 1,
          payload: { seq: 1 },
          status: OutboxStatus.PROCESSING,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      }),
    ).rejects.toThrow();

    const valid = await ctx.prisma.outboxEvent.create({
      data: {
        matchId,
        eventType: "BALL_COMMITTED",
        aggregateId: "ball-1",
        seq: 1,
        payload: { seq: 1 },
        status: OutboxStatus.PROCESSING,
        leaseOwner: "worker-1",
        leaseExpiresAt: new Date(Date.now() + 30_000),
      },
    });
    expect(valid.id).toBeDefined();
  });
});
