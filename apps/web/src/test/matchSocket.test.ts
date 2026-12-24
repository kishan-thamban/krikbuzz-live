import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatchSocketClient } from "../lib/matchSocket.ts";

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

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  simulateMessage(data: unknown) {
    this.onmessage?.({
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
  }

  simulateClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  close() {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

describe("MatchSocketClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("connects with lastBallSeq, routes typed events separately, and reconnects from updated ball cursor", () => {
    let lastBallSeq = 3;
    const statuses: string[] = [];
    const onBall = vi.fn((e: { seq: number }) => {
      if (e.seq > lastBallSeq) lastBallSeq = e.seq;
    });
    const onCommentary = vi.fn();
    const onChat = vi.fn();
    const onLeaderboard = vi.fn();
    const onError = vi.fn();

    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => lastBallSeq,
      onStatusChange: (s) => statuses.push(s),
      onBall,
      onCommentary,
      onChat,
      onLeaderboard,
      onError,
    });

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.url).toContain("/ws?matchId=demo&since=3");

    const ws1 = FakeWebSocket.instances[0]!;
    ws1.simulateOpen();
    expect(statuses).toContain("connected");

    // Malformed JSON is ignored safely
    ws1.simulateMessage("{not-json");

    // Valid ball advances cursor
    ws1.simulateMessage({
      type: "ball",
      eventId: "ball:demo:4",
      id: "ball-4",
      matchId: "demo",
      seq: 4,
      cycle: 1,
      innings: 1,
      over: 0,
      ball: 4,
      battingTeam: "Team A",
      bowlingTeam: "Team B",
      batter: "A. Sharma",
      bowler: "K. Singh",
      runs: 6,
      wideRuns: 0,
      noBallRuns: 0,
      byeRuns: 0,
      legByeRuns: 0,
      penaltyRuns: 0,
      extras: 0,
      totalRuns: 6,
      wicket: false,
      legalBall: true,
      timestamp: "2026-12-23T05:00:00.000Z",
    });

    // Auxiliary events do NOT alter lastBallSeq
    ws1.simulateMessage({
      type: "commentary",
      matchId: "demo",
      seq: 4,
      commentary: "Huge six!",
      commentaryAt: "2026-12-23T05:00:02.000Z",
    });
    ws1.simulateMessage({
      type: "chat",
      id: "chat-1",
      matchId: "demo",
      userId: "u-1",
      userName: "Priya",
      text: "BOOM!",
      createdAt: "2026-12-23T05:00:03.000Z",
    });
    ws1.simulateMessage({
      type: "leaderboard",
      matchId: "demo",
      cycle: 1,
      innings: 1,
      over: 0,
      settledCount: 1,
    });
    ws1.simulateMessage({
      type: "error",
      message: "Temporary issue",
    });

    expect(onBall).toHaveBeenCalledTimes(1);
    expect(onCommentary).toHaveBeenCalledTimes(1);
    expect(onChat).toHaveBeenCalledTimes(1);
    expect(onLeaderboard).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("Temporary issue");
    expect(lastBallSeq).toBe(4);

    // Simulate disconnect and reconnect timer firing
    ws1.simulateClose();
    expect(statuses[statuses.length - 1]).toBe("reconnecting");

    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.url).toContain("/ws?matchId=demo&since=4");

    // Explicit disconnect cancels future reconnects and closes active socket
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.simulateOpen();
    client.disconnect();
    expect(ws2.closeCalls).toBe(1);
    expect(statuses[statuses.length - 1]).toBe("disconnected");

    vi.advanceTimersByTime(10000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("recovers from synchronous WebSocket constructor throws without halting retries", () => {
    let shouldThrow = true;
    const ThrowingWs = class extends FakeWebSocket {
      constructor(url: string) {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("Transient mobile WebView error");
        }
        super(url);
      }
    };
    vi.stubGlobal("WebSocket", ThrowingWs);

    const statuses: string[] = [];
    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => 2,
      onStatusChange: (s) => statuses.push(s),
      onBall: vi.fn(),
      onCommentary: vi.fn(),
      onChat: vi.fn(),
      onLeaderboard: vi.fn(),
      onError: vi.fn(),
    });

    client.connect();
    expect(statuses[statuses.length - 1]).toBe("reconnecting");
    expect(FakeWebSocket.instances).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.url).toContain("since=2");
    client.disconnect();
  });

  it("aborts a hung CONNECTING handshake after connectTimeoutMs and retries", () => {
    const client = new MatchSocketClient(
      "demo",
      {
        getLastBallSeq: () => 5,
        onStatusChange: vi.fn(),
        onBall: vi.fn(),
        onCommentary: vi.fn(),
        onChat: vi.fn(),
        onLeaderboard: vi.fn(),
        onError: vi.fn(),
      },
      { connectTimeoutMs: 4000 },
    );

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    expect(ws1.readyState).toBe(FakeWebSocket.CONNECTING);

    // Timeout aborts hung handshake and schedules reconnect
    vi.advanceTimersByTime(4000);
    expect(ws1.closeCalls).toBe(1);

    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.url).toContain("since=5");
    client.disconnect();
  });

  it("triggers conservative onStaleCheck without closing socket until caller decides, and pauses when hidden", () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      const onStaleCheck = vi.fn();
      const client = new MatchSocketClient(
        "demo",
        {
          getLastBallSeq: () => 7,
          onStatusChange: vi.fn(),
          onBall: vi.fn(),
          onCommentary: vi.fn(),
          onChat: vi.fn(),
          onLeaderboard: vi.fn(),
          onError: vi.fn(),
          onStaleCheck,
        },
        { staleCheckIntervalMs: 10_000 },
      );

      client.connect();
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.simulateOpen();

      // Quiet period triggers onStaleCheck but does NOT close the healthy socket
      vi.advanceTimersByTime(10_000);
      expect(onStaleCheck).toHaveBeenCalledTimes(1);
      expect(ws1.closeCalls).toBe(0);

      // Caller marks healthy -> stays open with no reconnect churn
      client.markHealthy();
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Hidden tab pauses watchdog
      hidden = true;
      client.pauseWatchdog();
      vi.advanceTimersByTime(30_000);
      expect(onStaleCheck).toHaveBeenCalledTimes(1);

      // Returning to foreground & verifying zombie triggers reconnectNow()
      hidden = false;
      client.reconnectNow();
      expect(ws1.closeCalls).toBe(1);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(FakeWebSocket.instances[1]!.url).toContain("since=7");

      // Disconnect cleans up all timers
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.simulateOpen();
      client.disconnect();
      vi.advanceTimersByTime(30_000);
      expect(onStaleCheck).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(2);
    } finally {
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else Reflect.deleteProperty(document, "hidden");
    }
  });

  it("handles offline/online cleanly without losing cursor or spamming retries", () => {
    const statuses: string[] = [];
    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => 9,
      onStatusChange: (s) => statuses.push(s),
      onBall: vi.fn(),
      onCommentary: vi.fn(),
      onChat: vi.fn(),
      onLeaderboard: vi.fn(),
      onError: vi.fn(),
    });

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.simulateOpen();

    client.handleOffline();
    expect(ws1.closeCalls).toBe(1);
    expect(statuses[statuses.length - 1]).toBe("disconnected");

    // No retry spam while offline
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Online immediately reconnects using latest cursor
    client.reconnectNow();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.url).toContain("since=9");
    client.disconnect();
  });

  it("ignores stale onclose from a replaced socket and resets backoff on reconnectNow()", () => {
    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => 4,
      onStatusChange: vi.fn(),
      onBall: vi.fn(),
      onCommentary: vi.fn(),
      onChat: vi.fn(),
      onLeaderboard: vi.fn(),
      onError: vi.fn(),
    });

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    // Grow backoff by failing several times (500ms -> 1s -> 2s -> 4s)
    ws1.simulateClose();
    vi.advanceTimersByTime(1000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.simulateClose();
    vi.advanceTimersByTime(1500);
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.simulateClose();

    // Save old handler reference before reconnectNow clears it
    const staleOnClose = ws3.onclose;
    client.reconnectNow();
    expect(FakeWebSocket.instances).toHaveLength(4);
    const ws4 = FakeWebSocket.instances[3]!;

    // Firing stale onclose must NOT tear down ws4 or schedule a duplicate socket
    staleOnClose?.();
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // Backoff was reset by reconnectNow() -> closing ws4 retries within ~750ms (not 4s+)
    ws4.simulateClose();
    vi.advanceTimersByTime(800);
    expect(FakeWebSocket.instances).toHaveLength(5);
    client.disconnect();
  });

  it("keeps a single watchdog timer during rapid message bursts and fires only after real silence", () => {
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const onStaleCheck = vi.fn();

    const client = new MatchSocketClient(
      "demo",
      {
        getLastBallSeq: () => 1,
        onStatusChange: vi.fn(),
        onBall: vi.fn(),
        onCommentary: vi.fn(),
        onChat: vi.fn(),
        onLeaderboard: vi.fn(),
        onError: vi.fn(),
        onStaleCheck,
      },
      { staleCheckIntervalMs: 10_000 },
    );

    client.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    clearTimeoutSpy.mockClear();

    // Deliver a burst of 20 messages at t=5s -> must NOT clear/recreate watchdog timer!
    vi.advanceTimersByTime(5_000);
    for (let i = 0; i < 20; i++) {
      ws.simulateMessage({ type: "chat", id: `c-${i}`, matchId: "demo", userId: "u1", userName: "A", text: "hi", createdAt: "2026-12-24T04:00:00.000Z" });
    }
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(0);

    // At t=10s (only 5s since burst), watchdog wakes, sees activity, sleeps remaining 5s — NO stale check!
    vi.advanceTimersByTime(5_000);
    expect(onStaleCheck).toHaveBeenCalledTimes(0);

    // At t=15s (full 10s silence since burst), onStaleCheck fires once
    vi.advanceTimersByTime(5_000);
    expect(onStaleCheck).toHaveBeenCalledTimes(1);

    // rescheduleStaleCheck schedules a follow-up check after 3s
    client.rescheduleStaleCheck(3_000);
    vi.advanceTimersByTime(3_000);
    expect(onStaleCheck).toHaveBeenCalledTimes(2);

    client.disconnect();
  });

  it("handles REPLAY_LIMIT_REACHED without emitting onError and reconnects using getLastBallSeq() (never trusting nextSince)", () => {
    let lastBallSeq = 300;
    const onError = vi.fn();
    const statuses: string[] = [];

    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => lastBallSeq,
      onStatusChange: (s) => statuses.push(s),
      onBall: (e) => {
        if (e.seq > lastBallSeq) lastBallSeq = e.seq;
      },
      onCommentary: vi.fn(),
      onChat: vi.fn(),
      onLeaderboard: vi.fn(),
      onError,
    });

    client.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.simulateOpen();

    // Server sends REPLAY_LIMIT_REACHED with an inflated nextSince=999999 and closes
    ws1.simulateMessage({
      type: "error",
      code: "REPLAY_LIMIT_REACHED",
      message: "Replay page limit reached. Reconnect from last received seq.",
      nextSince: 999999,
    });
    ws1.simulateClose();

    expect(onError).not.toHaveBeenCalled();
    expect(statuses[statuses.length - 1]).toBe("reconnecting");
    expect(lastBallSeq).toBe(300);

    vi.advanceTimersByTime(800);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // Must reconnect from client's delivered cursor (300), NOT server's nextSince (999999)
    expect(FakeWebSocket.instances[1]!.url).toContain("since=300");

    // Malformed nextSince is also handled safely without errors
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.simulateOpen();
    ws2.simulateMessage({
      type: "error",
      code: "REPLAY_LIMIT_REACHED",
      message: "Replay page limit reached.",
      nextSince: "not-a-number",
    });
    ws2.simulateClose();
    expect(onError).not.toHaveBeenCalled();
    expect(lastBallSeq).toBe(300);

    client.disconnect();
  });

  it("backs off on repeated REPLAY_LIMIT_REACHED closures with no cursor progress and resets when a ball advances the cursor", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    let lastBallSeq = 300;
    const onError = vi.fn();

    const client = new MatchSocketClient(
      "demo",
      {
        getLastBallSeq: () => lastBallSeq,
        onStatusChange: vi.fn(),
        onBall: (e) => {
          if (e.seq > lastBallSeq) lastBallSeq = e.seq;
        },
        onCommentary: vi.fn(),
        onChat: vi.fn(),
        onLeaderboard: vi.fn(),
        onError,
      },
      { maxBackoffMs: 4_000 },
    );

    client.connect();

    // 1st REPLAY_LIMIT_REACHED at cursor=300 -> base delay 500ms (attempt 0)
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.simulateOpen();
    ws1.simulateMessage({ type: "error", code: "REPLAY_LIMIT_REACHED", message: "limit", nextSince: 300 });
    ws1.simulateClose();
    vi.advanceTimersByTime(499);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // 2nd REPLAY_LIMIT_REACHED with NO progress at cursor=300 -> 1000ms (attempt 1)
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.simulateOpen();
    ws2.simulateMessage({ type: "error", code: "REPLAY_LIMIT_REACHED", message: "limit", nextSince: 300 });
    ws2.simulateClose();
    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // 3rd REPLAY_LIMIT_REACHED with NO progress at cursor=300 -> 2000ms (attempt 2)
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.simulateOpen();
    ws3.simulateMessage({ type: "error", code: "REPLAY_LIMIT_REACHED", message: "limit", nextSince: 300 });
    ws3.simulateClose();
    vi.advanceTimersByTime(1999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // Actual ball delivery advances cursor to 301 -> resets no-progress tracking!
    const ws4 = FakeWebSocket.instances[3]!;
    ws4.simulateOpen();
    ws4.simulateMessage({
      type: "ball",
      eventId: "ball:demo:301",
      id: "ball-301",
      matchId: "demo",
      seq: 301,
      cycle: 1,
      innings: 1,
      over: 50,
      ball: 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      batter: "A. Sharma",
      bowler: "K. Singh",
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
      timestamp: "2026-12-24T05:00:00.000Z",
    });
    expect(lastBallSeq).toBe(301);

    // Next REPLAY_LIMIT_REACHED at cursor=301 starts fresh at 500ms (reset!)
    ws4.simulateMessage({ type: "error", code: "REPLAY_LIMIT_REACHED", message: "limit", nextSince: 301 });
    ws4.simulateClose();
    vi.advanceTimersByTime(499);
    expect(FakeWebSocket.instances).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(5);
    expect(FakeWebSocket.instances[4]!.url).toContain("since=301");
    expect(onError).not.toHaveBeenCalled();

    client.disconnect();
    vi.restoreAllMocks();
  });

  it("still forwards ordinary server error codes to onError", () => {
    const onError = vi.fn();
    const client = new MatchSocketClient("demo", {
      getLastBallSeq: () => 2,
      onStatusChange: vi.fn(),
      onBall: vi.fn(),
      onCommentary: vi.fn(),
      onChat: vi.fn(),
      onLeaderboard: vi.fn(),
      onError,
    });

    client.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({
      type: "error",
      code: "REPLAY_FAILED",
      message: "Unable to replay missed events. Please reconnect.",
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      "Unable to replay missed events. Please reconnect.",
    );
    client.disconnect();
  });
});
