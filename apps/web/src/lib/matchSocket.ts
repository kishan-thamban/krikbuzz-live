import {
  ballStreamEventSchema,
  chatStreamEventSchema,
  commentaryStreamEventSchema,
  leaderboardStreamEventSchema,
  type BallStreamEvent,
  type ChatStreamEvent,
  type CommentaryStreamEvent,
  type LeaderboardStreamEvent,
} from "@krikbuzz/shared";
import { buildWsUrl } from "./config.ts";
import type { MatchWsStatus } from "./matchState.ts";

export interface MatchSocketCallbacks {
  getLastBallSeq: () => number;
  onStatusChange: (status: MatchWsStatus) => void;
  onBall: (event: BallStreamEvent) => void;
  onCommentary: (event: CommentaryStreamEvent) => void;
  onChat: (event: ChatStreamEvent) => void;
  onLeaderboard: (event: LeaderboardStreamEvent) => void;
  onError: (message: string) => void;
}

/**
 * Decoupled WebSocket lifecycle manager for `/ws?matchId=<id>&since=<seq>`.
 * - Tracks reconnect backoff and always reconnects from the latest known BALL `seq`.
 * - Routes chat, commentary, and leaderboard events separately so they never
 *   corrupt the ball replay cursor.
 * - Cleans up sockets, listeners, and timers on `disconnect()`.
 */
export class MatchSocketClient {
  private readonly matchId: string;
  private readonly callbacks: MatchSocketCallbacks;
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private intentionallyClosed = false;
  private hasConnectedBefore = false;

  constructor(matchId: string, callbacks: MatchSocketCallbacks) {
    this.matchId = matchId;
    this.callbacks = callbacks;
  }

  public connect(): void {
    this.intentionallyClosed = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  public disconnect(): void {
    this.intentionallyClosed = true;
    this.clearReconnectTimer();
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Leaving match view");
      }
    }
    this.callbacks.onStatusChange("disconnected");
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(): void {
    if (this.intentionallyClosed) return;

    this.callbacks.onStatusChange(
      this.hasConnectedBefore ? "reconnecting" : "connecting",
    );

    const since = this.callbacks.getLastBallSeq();
    const url = buildWsUrl(this.matchId, since);
    const ws = new WebSocket(url);
    this.socket = ws;

    ws.onopen = () => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      this.attempt = 0;
      this.hasConnectedBefore = true;
      this.callbacks.onStatusChange("connected");
    };

    ws.onmessage = (event) => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      this.handleRawMessage(String(event.data));
    };

    ws.onerror = () => {
      // Close handler schedules reconnect cleanly
    };

    ws.onclose = () => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      this.socket = null;
      this.scheduleReconnect();
    };
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof parsed !== "object" || parsed === null) return;
    const type = (parsed as { type?: unknown }).type;

    if (type === "ball") {
      const res = ballStreamEventSchema.safeParse(parsed);
      if (res.success) {
        this.callbacks.onBall(res.data);
      }
      return;
    }

    if (type === "commentary") {
      const res = commentaryStreamEventSchema.safeParse(parsed);
      if (res.success) {
        this.callbacks.onCommentary(res.data);
      }
      return;
    }

    if (type === "chat") {
      const res = chatStreamEventSchema.safeParse(parsed);
      if (res.success) {
        this.callbacks.onChat(res.data);
      }
      return;
    }

    if (type === "leaderboard") {
      const res = leaderboardStreamEventSchema.safeParse(parsed);
      if (res.success) {
        this.callbacks.onLeaderboard(res.data);
      }
      return;
    }

    if (type === "error") {
      const msg = (parsed as { message?: unknown }).message;
      this.callbacks.onError(
        typeof msg === "string" ? msg : "Realtime stream error. Reconnecting...",
      );
    }
  }

  private scheduleReconnect(): void {
    if (this.intentionallyClosed) return;
    this.callbacks.onStatusChange("reconnecting");
    const baseDelay = Math.min(8000, 500 * Math.pow(2, this.attempt));
    const jitter = Math.floor(Math.random() * 250);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, baseDelay + jitter);
  }
}
