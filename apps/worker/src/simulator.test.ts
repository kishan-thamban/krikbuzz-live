import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppendDeliveryResult, PrismaClient } from "@krikbuzz/db";
import type { Redis } from "ioredis";
import { DemoMatchSimulator } from "./simulator.js";

function makeFakeResult(seq: number, timestampMs: number): AppendDeliveryResult {
  return {
    outboxEventId: `outbox-${seq}`,
    ball: {
      id: `ball-${seq}`,
      matchId: "demo",
      seq,
      cycle: 1,
      innings: 1,
      over: 0,
      ball: ((seq - 1) % 6) + 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      batter: "Rohit Sharma",
      bowler: "Mitchell Starc",
      runs: 1,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      extras: 0,
      totalRuns: 1,
      wicket: false,
      dismissalType: null,
      dismissedBatter: null,
      legalBall: true,
      commentary: null,
      commentaryAt: null,
      timestamp: new Date(timestampMs).toISOString(),
    },
    scoreboard: {} as AppendDeliveryResult["scoreboard"],
  };
}

function makeFakeRedis(): Redis {
  return {
    set: vi.fn().mockResolvedValue("OK"),
    eval: vi.fn().mockResolvedValue(1),
  } as unknown as Redis;
}

describe("DemoMatchSimulator start-to-start deadline scheduling", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedules next tick from tick start rather than tick end, tracking startDt vs commitDt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const startTimes: number[] = [];
    const tickDurations = [1200, 800, 500];
    let seq = 0;

    const sim = new DemoMatchSimulator({
      prisma: {} as PrismaClient,
      redis: makeFakeRedis(),
      matchId: "demo",
      intervalMs: 3000,
      lockTtlMs: 30_000,
      idlePauseMs: 0,
      ownerId: "sched-test-1",
      now: () => Date.now(),
    });

    vi.spyOn(sim, "ensureDemoMatchExists").mockResolvedValue(undefined);
    let activeCount = 0;
    let maxConcurrent = 0;

    vi.spyOn(sim, "tick").mockImplementation(async () => {
      const idx = seq;
      seq += 1;
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      startTimes.push(Date.now());
      try {
        const dur = tickDurations[idx] ?? 200;
        await new Promise((r) => setTimeout(r, dur));
        return makeFakeResult(seq, Date.now());
      } finally {
        activeCount -= 1;
      }
    });

    sim.start();

    // Tick 1 starts at t=0, finishes at t=1200 -> remaining delay MUST be 1800ms (starts at t=3000)
    await vi.advanceTimersByTimeAsync(1200);
    expect(startTimes).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1799);
    expect(startTimes).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(startTimes).toEqual([0, 3000]);

    // Tick 2 starts at t=3000, finishes at t=3800 -> remaining delay MUST be 2200ms (starts at t=6000)
    await vi.advanceTimersByTimeAsync(800);
    expect(startTimes).toEqual([0, 3000]);
    await vi.advanceTimersByTimeAsync(2199);
    expect(startTimes).toEqual([0, 3000]);
    await vi.advanceTimersByTimeAsync(1);
    expect(startTimes).toEqual([0, 3000, 6000]);

    expect(maxConcurrent).toBe(1);
    expect(sim.metrics.lastTickDurationMs).toBe(800);
    expect(sim.metrics.lastTickStartIntervalMs).toBe(3000);
    expect(sim.metrics.slowTicks).toBe(0);

    await sim.stop();
    const countAtStop = startTimes.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(startTimes.length).toBe(countAtStop);
  });

  it("does not overlap or burst-catch-up when a tick exceeds intervalMs, and counts slowTicks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const startTimes: number[] = [];
    let call = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    const sim = new DemoMatchSimulator({
      prisma: {} as PrismaClient,
      redis: makeFakeRedis(),
      matchId: "demo",
      intervalMs: 3000,
      lockTtlMs: 30_000,
      idlePauseMs: 0,
      ownerId: "sched-slow-test",
      now: () => Date.now(),
    });

    vi.spyOn(sim, "tick").mockImplementation(async () => {
      const idx = call++;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      startTimes.push(Date.now());
      try {
        // First tick is slow (4500ms > 3000ms); subsequent ticks are fast (100ms)
        const dur = idx === 0 ? 4500 : 100;
        await new Promise((r) => setTimeout(r, dur));
        return null;
      } finally {
        inFlight -= 1;
      }
    });

    sim.start();

    // At t=3000 (interval elapsed while tick 1 still running) -> MUST NOT overlap!
    await vi.advanceTimersByTimeAsync(3000);
    expect(startTimes).toEqual([0]);
    expect(maxInFlight).toBe(1);

    // Tick 1 completes at t=4500 -> schedules delay=0 (runs on next 1ms tick in fake timers; no overlap / no double-burst)
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(1);
    expect(startTimes).toEqual([0, 4501]);
    expect(sim.metrics.slowTicks).toBe(1);
    expect(sim.metrics.lastTickDurationMs).toBe(4500);

    // Tick 2 finishes at t=4601 (100ms) -> tick 3 waits 2900ms until t=7501 (NOT t=6000!)
    await vi.advanceTimersByTimeAsync(100);
    expect(startTimes).toEqual([0, 4501]);
    await vi.advanceTimersByTimeAsync(2899);
    expect(startTimes).toEqual([0, 4501]);
    await vi.advanceTimersByTimeAsync(1);
    expect(startTimes).toEqual([0, 4501, 7501]);

    expect(maxInFlight).toBe(1);
    await sim.stop();
  });

  it("keeps scheduling cleanly after tick errors without overlapping or crashing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const startTimes: number[] = [];
    const errors: unknown[] = [];

    const sim = new DemoMatchSimulator({
      prisma: {} as PrismaClient,
      redis: makeFakeRedis(),
      matchId: "demo",
      intervalMs: 3000,
      lockTtlMs: 30_000,
      idlePauseMs: 0,
      ownerId: "sched-error-test",
      now: () => Date.now(),
      onError: (err) => errors.push(err),
    });

    vi.spyOn(sim, "ensureDemoMatchExists").mockImplementation(async () => {
      startTimes.push(Date.now());
      await new Promise((r) => setTimeout(r, 400));
      throw new Error("Simulated transient DB timeout");
    });

    sim.start();
    await vi.advanceTimersByTimeAsync(400);
    expect(errors).toHaveLength(1);
    expect(startTimes).toEqual([0]);

    // Next attempt runs at t=3000 (2600ms after 400ms failure), NOT t=3400!
    await vi.advanceTimersByTimeAsync(2599);
    expect(startTimes).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(startTimes).toEqual([0, 3000]);

    await vi.advanceTimersByTimeAsync(400);
    expect(errors).toHaveLength(2);
    await sim.stop();
  });

  it("never pauses when idlePauseMs=0 even with zero viewers past 5 minutes", async () => {
    let fakeNow = 10_000_000;
    const prismaMock = {
      $transaction: vi.fn().mockRejectedValue(new Error("stop-after-idle-check")),
    } as unknown as PrismaClient;
    const simReal = new DemoMatchSimulator({
      prisma: prismaMock,
      redis: makeFakeRedis(),
      matchId: "demo",
      intervalMs: 3000,
      lockTtlMs: 30_000,
      idlePauseMs: 0,
      hasActiveViewers: () => false,
      now: () => fakeNow,
      ownerId: "no-pause-real",
    });
    vi.spyOn(simReal, "ensureDemoMatchExists").mockResolvedValue(undefined);

    await simReal.tick();
    fakeNow += 600_000; // 10 minutes with 0 viewers
    await simReal.tick();

    expect(simReal.isPaused).toBe(false);
    expect(simReal.metrics.idlePauses).toBe(0);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
    await simReal.stop();
  });
});
