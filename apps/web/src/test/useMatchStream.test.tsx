import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BallEvent } from "@krikbuzz/shared";
import { api, type MatchScoreboardView } from "../lib/api.ts";
import { useMatchStream } from "../hooks/useMatchStream.ts";

function makeMatch(id: string, lastSeq = 1): MatchScoreboardView {
  return {
    id,
    name: `${id} Match`,
    teamA: "India",
    teamB: "Australia",
    status: "live",
    oversLimit: 20,
    cycle: 1,
    nextSeq: lastSeq + 1,
    competition: "Demo",
    startTime: "2026-12-24T04:00:00.000Z",
    currentInnings: 1,
    target: null,
    innings1: {
      cycle: 1,
      innings: 1,
      runs: 4,
      extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 },
      wickets: 0,
      legalBalls: 1,
      overs: "0.1",
      runRate: 24,
      lastSeq,
      totalDeliveries: lastSeq,
    },
    innings2: {
      cycle: 1,
      innings: 2,
      runs: 0,
      extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 },
      wickets: 0,
      legalBalls: 0,
      overs: "0.0",
      runRate: 0,
      lastSeq: 0,
      totalDeliveries: 0,
    },
    battingTeam: "India",
    bowlingTeam: "Australia",
    striker: "A. Sharma",
    nonStriker: "R. Verma",
    bowler: "K. Singh",
    lastSeq,
  };
}

const sampleMatch = makeMatch("demo", 1);

function makeBall(seq: number, runs = 4, matchId = "demo", cycle = 1): BallEvent {
  return {
    id: `${matchId}-ball-${seq}`,
    matchId,
    seq,
    cycle,
    innings: 1,
    over: Math.floor((seq - 1) / 6),
    ball: ((seq - 1) % 6) + 1,
    battingTeam: "India",
    bowlingTeam: "Australia",
    batter: "A. Sharma",
    bowler: "K. Singh",
    runs,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    extras: 0,
    totalRuns: runs,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    legalBall: true,
    commentary: null,
    commentaryAt: null,
    timestamp: "2026-12-24T04:00:00.000Z",
  };
}

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  public readonly url: string;
  public readyState = FakeWebSocket.CONNECTING;
  public onopen: (() => void) | null = null;
  public onmessage: ((event: { data: string }) => void) | null = null;
  public onerror: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  closeSocket() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  deliverBall(ball: BallEvent) {
    this.onmessage?.({
      data: JSON.stringify({ type: "ball", eventId: `ball:${ball.matchId}:${ball.seq}`, ...ball }),
    });
  }

  close() {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

async function flushMicrotasks(turns = 5) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe("useMatchStream mobile recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("recovers from an offline initial load when the online event fires without wasting chat requests", async () => {
    const getMatchSpy = vi
      .spyOn(api, "getMatch")
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ match: sampleMatch });
    vi.spyOn(api, "getBalls").mockResolvedValueOnce({ balls: [makeBall(1, 4)] });
    const chatSpy = vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.matchMeta).toBeNull();
    expect(result.current.error).toBe("Offline");
    // No wasted chat-history request while match metadata is unavailable
    expect(chatSpy).toHaveBeenCalledTimes(0);

    // Network returns -> online event hydrates snapshot, loads chat once, clears error, reconnects WS
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });

    expect(getMatchSpy).toHaveBeenCalledTimes(2);
    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.current.matchMeta?.id).toBe("demo");
    expect(result.current.error).toBeNull();
    expect(result.current.stream.lastBallSeq).toBe(1);
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    unmount();
  });

  it("respects initially offline navigator.onLine on mount and recovers cleanly when online", async () => {
    const origOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let onLine = false;
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => onLine });

    try {
      const getMatchSpy = vi.spyOn(api, "getMatch").mockResolvedValue({ match: sampleMatch });
      vi.spyOn(api, "getBalls").mockResolvedValue({ balls: [makeBall(1, 4)] });
      vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });

      const { result, unmount } = renderHook(() => useMatchStream("demo"));
      await act(async () => {
        await flushMicrotasks();
      });

      expect(getMatchSpy).toHaveBeenCalledTimes(0);
      expect(result.current.wsStatus).toBe("disconnected");
      expect(result.current.error).toMatch(/offline/i);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // No fallback HTTP spam while offline
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(0);

      // Device comes online -> recovers immediately
      onLine = true;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(1);
      expect(result.current.matchMeta?.id).toBe("demo");
      expect(result.current.error).toBeNull();
      expect(FakeWebSocket.instances).toHaveLength(1);
      unmount();
    } finally {
      if (origOnLine) Object.defineProperty(navigator, "onLine", origOnLine);
      else Reflect.deleteProperty(navigator, "onLine");
    }
  });

  it("uses exponential backoff (4s->8s->16s->30s) for failed fallback polling, avoids wasted ball/chat retries, and resets on success", async () => {
    const matchSpy = vi.spyOn(api, "getMatch").mockRejectedValue(new Error("API down"));
    const ballsSpy = vi.spyOn(api, "getBalls").mockRejectedValue(new Error("API down"));
    const chatSpy = vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks();
    });
    expect(matchSpy).toHaveBeenCalledTimes(1);
    expect(ballsSpy).toHaveBeenCalledTimes(0);
    expect(chatSpy).toHaveBeenCalledTimes(0);

    // 1st failure -> next delay is 8s (2^1 * 4s), so nothing at 4s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(matchSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(matchSpy).toHaveBeenCalledTimes(2);
    expect(ballsSpy).toHaveBeenCalledTimes(0);
    expect(chatSpy).toHaveBeenCalledTimes(0);

    // 2nd failure -> next delay is 16s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(matchSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(matchSpy).toHaveBeenCalledTimes(3);

    // 3rd failure -> capped at 30s (min(30s, 32s))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(matchSpy).toHaveBeenCalledTimes(3);

    // Now API recovers on the 30s tick -> hydrates matchMeta + balls + chat once and resets backoff to 4s
    matchSpy.mockResolvedValueOnce({ match: sampleMatch });
    ballsSpy.mockResolvedValueOnce({ balls: [makeBall(1, 4)] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await flushMicrotasks();
    });
    expect(matchSpy).toHaveBeenCalledTimes(4);
    expect(ballsSpy).toHaveBeenCalledTimes(1);
    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(result.current.matchMeta?.id).toBe("demo");

    // Next fallback poll fires at 4s (reset!)
    ballsSpy.mockResolvedValueOnce({ balls: [] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(ballsSpy).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("uses guarded HTTP fallback polling while disconnected, dedupes with WS, and stops on connect, hidden tab, or unmount", async () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      vi.spyOn(api, "getMatch").mockResolvedValue({ match: sampleMatch });
      vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
      const getBallsSpy = vi
        .spyOn(api, "getBalls")
        .mockResolvedValueOnce({ balls: [makeBall(1, 4)] }) // initial snapshot
        .mockResolvedValueOnce({ balls: [makeBall(2, 6)] }); // fallback poll catches seq 2

      const { result, unmount } = renderHook(() => useMatchStream("demo"));
      await act(async () => {
        await flushMicrotasks();
      });

      const ws1 = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws1.open();
      });
      expect(result.current.wsStatus).toBe("connected");

      // While connected, no fallback polls fire
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(getBallsSpy).toHaveBeenCalledTimes(1);

      // Disconnect -> fallback poll activates at 4s and catches ball 2
      await act(async () => {
        ws1.closeSocket();
      });
      expect(result.current.wsStatus).toBe("reconnecting");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        await flushMicrotasks();
      });
      expect(getBallsSpy).toHaveBeenCalledTimes(2);
      expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([1, 2]);

      // WS reconnects with synchronized since=2 cursor, delivers dup 2 + live 3
      const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      await act(async () => {
        ws2.open();
        ws2.deliverBall(makeBall(2, 6));
        ws2.deliverBall(makeBall(3, 1));
      });
      expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([1, 2, 3]);
      expect(result.current.wsStatus).toBe("connected");

      // Tab hidden pauses watchdog/fallback cleanly
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const countBeforeUnmount = getBallsSpy.mock.calls.length;
      const wsBeforeUnmount = FakeWebSocket.instances.length;

      // Unmount cleans up all timers & listeners -> zero activity afterward
      unmount();
      hidden = false;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
        const evt = new Event("pageshow") as PageTransitionEvent;
        Object.defineProperty(evt, "persisted", { value: true });
        window.dispatchEvent(evt);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(getBallsSpy).toHaveBeenCalledTimes(countBeforeUnmount);
      expect(FakeWebSocket.instances).toHaveLength(wsBeforeUnmount);
    } finally {
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else Reflect.deleteProperty(document, "hidden");
    }
  });

  it("advances lastBallSeq synchronously before reconnectNow, deduplicates rapid resume events, and ignores stale matchId responses", async () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      const getMatchSpy = vi
        .spyOn(api, "getMatch")
        .mockResolvedValueOnce({ match: sampleMatch });

      vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
      vi.spyOn(api, "getBalls")
        .mockResolvedValueOnce({ balls: [makeBall(1, 4)] }) // initial demo
        .mockResolvedValueOnce({ balls: [makeBall(2, 6), makeBall(3, 4)] }) // zombie check finds 2,3
        .mockResolvedValueOnce({ balls: [makeBall(10, 1, "other")] }); // other match

      const { result, unmount } = renderHook(
        ({ id }: { id: string }) => useMatchStream(id),
        { initialProps: { id: "demo" } },
      );
      await act(async () => {
        await flushMicrotasks();
      });

      const ws1 = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws1.open();
      });

      // Back-to-back visibilitychange + pageshow within 500ms deduplicates to 1 recovery
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        const evt = new Event("pageshow") as PageTransitionEvent;
        Object.defineProperty(evt, "persisted", { value: true });
        window.dispatchEvent(evt);
        await flushMicrotasks();
      });

      // Synchronous lastSeqRef update means replacement socket immediately uses since=3!
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(FakeWebSocket.instances[1]!.url).toContain("since=3");
      expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([1, 2, 3]);

      // Verify stale matchId response cannot overwrite the new match's state.
      let resolveStaleDemo: ((v: { match: MatchScoreboardView }) => void) | null = null;
      getMatchSpy
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStaleDemo = resolve;
            }),
        )
        .mockResolvedValueOnce({ match: makeMatch("other", 10) });
      vi.spyOn(api, "getBalls").mockResolvedValue({ balls: [makeBall(10, 1, "other")] });

      const staleTest = renderHook(
        ({ id }: { id: string }) => useMatchStream(id),
        { initialProps: { id: "demo" } },
      );
      await act(async () => {
        await flushMicrotasks();
      });

      // Switch to "other" while "demo" request is still in flight
      await act(async () => {
        staleTest.rerender({ id: "other" });
        await flushMicrotasks(10);
      });
      expect(staleTest.result.current.matchMeta?.id).toBe("other");

      // Now resolve the stale "demo" response — it MUST be ignored!
      await act(async () => {
        resolveStaleDemo?.({ match: makeMatch("demo", 99) });
        await flushMicrotasks();
      });
      expect(staleTest.result.current.matchMeta?.id).toBe("other");

      staleTest.unmount();
      unmount();
    } finally {
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else Reflect.deleteProperty(document, "hidden");
    }
  });

  it("scopes initial load to current cycle and paginates across multiple pages without duplicates", async () => {
    const cycle2Match: MatchScoreboardView = { ...sampleMatch, cycle: 2, lastSeq: 12 };
    vi.spyOn(api, "getMatch").mockResolvedValue({ match: cycle2Match });
    vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
    const ballsSpy = vi
      .spyOn(api, "getBalls")
      .mockResolvedValueOnce({
        balls: [makeBall(9, 1, "demo", 2), makeBall(10, 4, "demo", 2)],
        hasMore: true,
        nextSince: 10,
      })
      .mockResolvedValueOnce({
        balls: [makeBall(10, 4, "demo", 2), makeBall(11, 2, "demo", 2)], // duplicate seq 10
        hasMore: false,
        nextSince: 11,
      })
      .mockResolvedValueOnce({
        balls: [makeBall(12, 6, "demo", 2)],
        hasMore: true,
        nextSince: 12,
      })
      .mockResolvedValueOnce({
        balls: [makeBall(13, 1, "demo", 3)], // cycle rollover during reconnect
        hasMore: false,
        nextSince: 13,
      });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks(10);
    });

    // Initial load passed cycle: 2 and followed nextSince pagination
    expect(ballsSpy).toHaveBeenNthCalledWith(1, "demo", 0, { limit: 300, cycle: 2 });
    expect(ballsSpy).toHaveBeenNthCalledWith(2, "demo", 10, { limit: 300, cycle: 2 });
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([9, 10, 11]);
    expect(result.current.stream.lastBallSeq).toBe(11);

    // Incremental catch-up (e.g., online recovery) omits cycle filter and spans cycle rollover
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks(10);
    });
    expect(ballsSpy).toHaveBeenNthCalledWith(3, "demo", 11, { limit: 300 });
    expect(ballsSpy).toHaveBeenNthCalledWith(4, "demo", 12, { limit: 300 });
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([9, 10, 11, 12, 13]);
    expect(result.current.stream.lastBallSeq).toBe(13);
    expect(result.current.derived?.activeCycle).toBe(3);

    unmount();
  });

  it("defers opening WebSocket when initial current-cycle response is empty on a match with lastSeq > 0", async () => {
    const getMatchSpy = vi
      .spyOn(api, "getMatch")
      .mockResolvedValueOnce({ match: { ...sampleMatch, cycle: 2, lastSeq: 15 } })
      .mockResolvedValueOnce({ match: { ...sampleMatch, cycle: 2, lastSeq: 16 } });
    const chatSpy = vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
    const ballsSpy = vi
      .spyOn(api, "getBalls")
      .mockResolvedValueOnce({ balls: [], hasMore: false, nextSince: 0 })
      .mockResolvedValueOnce({
        balls: [makeBall(16, 4, "demo", 2)],
        hasMore: false,
        nextSince: 16,
      });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks(10);
    });

    // Must NOT invent/advance lastBallSeq and must NOT open /ws?since=0
    expect(result.current.stream.lastBallSeq).toBe(0);
    expect(result.current.matchMeta?.id).toBe("demo");
    expect(result.current.error).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(chatSpy).toHaveBeenCalledTimes(0);

    // Backoff after empty-cycle retry is 8s (attempt=1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(getMatchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      await flushMicrotasks(10);
    });
    expect(getMatchSpy).toHaveBeenCalledTimes(2);
    expect(ballsSpy).toHaveBeenNthCalledWith(2, "demo", 0, { limit: 300, cycle: 2 });
    expect(result.current.stream.lastBallSeq).toBe(16);
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([16]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.url).toContain("since=16");
    expect(chatSpy).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("preserves successfully fetched pages when a later HTTP page fails and resumes from last committed seq", async () => {
    vi.spyOn(api, "getMatch").mockResolvedValue({ match: { ...sampleMatch, lastSeq: 4 } });
    const chatSpy = vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
    const ballsSpy = vi
      .spyOn(api, "getBalls")
      .mockResolvedValueOnce({
        balls: [makeBall(1, 4), makeBall(2, 1)],
        hasMore: true,
        nextSince: 2,
      })
      .mockRejectedValueOnce(new Error("Page 2 timeout"))
      .mockResolvedValueOnce({
        balls: [makeBall(3, 6), makeBall(4, 0)],
        hasMore: false,
        nextSince: 4,
      });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks(10);
    });

    // Page 1 must remain committed even though page 2 failed
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([1, 2]);
    expect(result.current.stream.lastBallSeq).toBe(2);
    expect(result.current.matchMeta?.id).toBe("demo");
    expect(chatSpy).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.url).toContain("since=2");

    // Subsequent recovery resumes unfiltered from seq 2 without duplicates or loss
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks(10);
    });
    expect(ballsSpy).toHaveBeenNthCalledWith(3, "demo", 2, { limit: 300 });
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([1, 2, 3, 4]);
    expect(result.current.stream.lastBallSeq).toBe(4);

    unmount();
  });

  it("caps single catch-up pass at MAX_CATCHUP_PAGES (20) and recovers remaining pages on next pass", async () => {
    vi.spyOn(api, "getMatch").mockResolvedValue({ match: { ...sampleMatch, lastSeq: 22 } });
    vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
    const ballsSpy = vi.spyOn(api, "getBalls").mockImplementation(async (_id, since = 0) => {
      const next = since + 1;
      if (next > 22) {
        return { balls: [], hasMore: false, nextSince: since };
      }
      return {
        balls: [makeBall(next, next % 4)],
        hasMore: next < 22,
        nextSince: next,
      };
    });

    const { result, unmount } = renderHook(() => useMatchStream("demo"));
    await act(async () => {
      await flushMicrotasks(60);
    });

    // Stopped at exactly 20 pages during the initial pass
    expect(ballsSpy).toHaveBeenCalledTimes(20);
    expect(result.current.stream.lastBallSeq).toBe(20);
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );

    // Next recovery fetches pages 21 and 22 cleanly with zero duplicates
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks(20);
    });
    expect(ballsSpy).toHaveBeenCalledTimes(22);
    expect(ballsSpy).toHaveBeenNthCalledWith(21, "demo", 20, { limit: 300 });
    expect(ballsSpy).toHaveBeenNthCalledWith(22, "demo", 21, { limit: 300 });
    expect(result.current.stream.lastBallSeq).toBe(22);
    expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual(
      Array.from({ length: 22 }, (_, i) => i + 1),
    );

    unmount();
  });

  it("re-arms fallback polling after offline -> online while empty-cycle recovery remains deferred", async () => {
    const origOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let onLine = true;
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => onLine });

    try {
      const getMatchSpy = vi
        .spyOn(api, "getMatch")
        .mockResolvedValue({ match: { ...sampleMatch, cycle: 2, lastSeq: 15 } });
      vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
      const ballsSpy = vi
        .spyOn(api, "getBalls")
        .mockResolvedValueOnce({ balls: [], hasMore: false, nextSince: 0 }) // initial empty
        .mockResolvedValueOnce({ balls: [], hasMore: false, nextSince: 0 }) // online retry still empty
        .mockResolvedValueOnce({
          balls: [makeBall(16, 4, "demo", 2)],
          hasMore: false,
          nextSince: 16,
        }); // subsequent fallback recovers

      const { result, unmount } = renderHook(() => useMatchStream("demo"));
      await act(async () => {
        await flushMicrotasks(10);
      });
      expect(result.current.stream.lastBallSeq).toBe(0);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Go offline: clears timer, no polling while offline
      onLine = false;
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(1);

      // Come back online while current cycle is still empty
      onLine = true;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks(10);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(2);
      expect(result.current.stream.lastBallSeq).toBe(0);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Online reset attempt=0 -> empty response bumped attempt=1 -> next fallback fires at 8s (no poll at 4s)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        await flushMicrotasks(10);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(3);
      expect(ballsSpy).toHaveBeenCalledTimes(3);
      expect(result.current.stream.lastBallSeq).toBe(16);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(FakeWebSocket.instances[0]!.url).toContain("since=16");

      unmount();
    } finally {
      if (origOnLine) Object.defineProperty(navigator, "onLine", origOnLine);
      else Reflect.deleteProperty(navigator, "onLine");
    }
  });

  it("re-arms fallback polling after hidden -> foreground while empty-cycle recovery remains deferred", async () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      const getMatchSpy = vi
        .spyOn(api, "getMatch")
        .mockResolvedValue({ match: { ...sampleMatch, cycle: 2, lastSeq: 15 } });
      vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
      vi.spyOn(api, "getBalls")
        .mockResolvedValueOnce({ balls: [], hasMore: false, nextSince: 0 }) // initial empty (attempt -> 1)
        .mockResolvedValueOnce({ balls: [], hasMore: false, nextSince: 0 }) // foreground empty (attempt -> 2 -> 16s)
        .mockResolvedValueOnce({
          balls: [makeBall(17, 1, "demo", 2)],
          hasMore: false,
          nextSince: 17,
        }); // fallback retry succeeds

      const { result, unmount } = renderHook(() => useMatchStream("demo"));
      await act(async () => {
        await flushMicrotasks(10);
      });
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Hide tab: stops polling
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(1);

      // Return to foreground while current cycle is still empty
      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await flushMicrotasks(10);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(2);
      expect(result.current.stream.lastBallSeq).toBe(0);
      expect(FakeWebSocket.instances).toHaveLength(0);

      // Backoff preserved (attempt=2 -> 16s): nothing at 8s, fires at 16s, connects at since=17
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
        await flushMicrotasks(10);
      });
      expect(getMatchSpy).toHaveBeenCalledTimes(3);
      expect(result.current.stream.lastBallSeq).toBe(17);
      expect(result.current.stream.orderedBalls.map((b) => b.seq)).toEqual([17]);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(FakeWebSocket.instances[0]!.url).toContain("since=17");

      unmount();
    } finally {
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else Reflect.deleteProperty(document, "hidden");
    }
  });
});
