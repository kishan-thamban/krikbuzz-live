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
});
