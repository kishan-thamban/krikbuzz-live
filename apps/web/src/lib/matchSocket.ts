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

const REPLAY_LIMIT_REACHED_CODE = "REPLAY_LIMIT_REACHED";

function parseValidNextSince(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

export interface MatchSocketCallbacks {
  getLastBallSeq: () => number;
  onStatusChange: (status: MatchWsStatus) => void;
  onBall: (event: BallStreamEvent) => void;
  onCommentary: (event: CommentaryStreamEvent) => void;
  onChat: (event: ChatStreamEvent) => void;
  onLeaderboard: (event: LeaderboardStreamEvent) => void;
  onError: (message: string) => void;
  /**
   * Invoked conservatively when an OPEN socket has been silent while visible.
   * The caller should verify via HTTP whether newer deliveries exist on the server
   * BEFORE deciding to recycle the socket — avoiding reconnect loops during quiet
   * match periods (rain delays, innings breaks, completed matches).
   */
  onStaleCheck?: () => void;
}

export interface MatchSocketOptions {
  /** Max time a socket may stay in CONNECTING before aborting and retrying (default: 10s). */
  connectTimeoutMs?: number;
  /** Conservative silence window on an OPEN visible socket before invoking `onStaleCheck` (default: 25s). */
  staleCheckIntervalMs?: number;
  /** Max exponential backoff delay in ms (default: 8s). */
  maxBackoffMs?: number;
}

/**
 * Decoupled WebSocket lifecycle manager for `/ws?matchId=<id>&since=<seq>`.
 * - Guards `new WebSocket()` throws and hung CONNECTING handshakes.
 * - Reconnects from the latest known BALL `seq` (never corrupted by auxiliary events).
 * - Exposes `reconnectNow()` for immediate recovery on `online`, `visibilitychange`,
 *   `pageshow`, and verified zombie-socket detection.
 * - Uses a single conservative watchdog timer (no clear/recreate per message burst).
 * - Cleans up every socket, listener, and timer on `disconnect()`.
 */
export class MatchSocketClient {
  private readonly matchId: string;
  private readonly callbacks: MatchSocketCallbacks;
  private readonly connectTimeoutMs: number;
  private readonly staleCheckIntervalMs: number;
  private readonly maxBackoffMs: number;

  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private attempt = 0;
  private replayLimitAttempts = 0;
  private lastReplayLimitCursor: number | null = null;
  private pendingReplayLimit = false;
  private intentionallyClosed = false;
  private hasConnectedBefore = false;
  private lastActivityAt = 0;

  constructor(
    matchId: string,
    callbacks: MatchSocketCallbacks,
    options: MatchSocketOptions = {},
  ) {
    this.matchId = matchId;
    this.callbacks = callbacks;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.staleCheckIntervalMs = options.staleCheckIntervalMs ?? 25_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 8_000;
  }

  public connect(): void {
    this.intentionallyClosed = false;
    this.clearAllTimers();
    this.openSocket();
  }

  /**
   * Immediately replaces any existing/hung/zombie socket and opens a fresh
   * connection using the latest `getLastBallSeq()` cursor, resetting backoff.
   */
  public reconnectNow(): void {
    if (this.intentionallyClosed) return;
    this.attempt = 0;
    this.replayLimitAttempts = 0;
    this.lastReplayLimitCursor = null;
    this.pendingReplayLimit = false;
    this.clearAllTimers();
    this.teardownSocket("Reconnecting");
    this.openSocket();
  }

  /**
   * Marks the socket offline/paused (e.g., browser `offline` event) without
   * permanently disabling recovery when connectivity returns.
   */
  public handleOffline(): void {
    if (this.intentionallyClosed) return;
    this.attempt = 0;
    this.replayLimitAttempts = 0;
    this.lastReplayLimitCursor = null;
    this.pendingReplayLimit = false;
    this.clearAllTimers();
    this.teardownSocket("Offline");
    this.callbacks.onStatusChange("disconnected");
  }

  /** Returns true when a WebSocket instance is currently in OPEN state. */
  public isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  /** Returns true when a WebSocket handshake is actively CONNECTING. */
  public isConnecting(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.CONNECTING;
  }

  /** Stops watchdog checks while the tab is hidden to avoid background churn. */
  public pauseWatchdog(): void {
    this.clearWatchdogTimer();
  }

  /** Resumes watchdog checks when the tab returns to foreground. */
  public resumeWatchdog(): void {
    if (this.intentionallyClosed || !this.isOpen()) return;
    if (this.watchdogTimer === null) {
      this.ensureWatchdogScheduled();
    }
  }

  /**
   * Resets the silence timer after an HTTP staleness check confirms no missed
   * balls exist on the server (so quiet matches stay connected with zero churn).
   */
  public markHealthy(): void {
    if (this.intentionallyClosed || !this.isOpen()) return;
    this.lastActivityAt = Date.now();
    this.scheduleWatchdogAfter(this.staleCheckIntervalMs);
  }

  /**
   * Schedules a follow-up staleness check when a previous check was skipped
   * (e.g., because an HTTP catch-up was already in flight).
   */
  public rescheduleStaleCheck(delayMs = 5_000): void {
    if (this.intentionallyClosed || !this.isOpen()) return;
    this.scheduleWatchdogAfter(Math.max(1, delayMs));
  }

  public disconnect(): void {
    this.intentionallyClosed = true;
    this.pendingReplayLimit = false;
    this.clearAllTimers();
    this.teardownSocket("Leaving match view");
    this.callbacks.onStatusChange("disconnected");
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer !== null) {
      window.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearReconnectTimer();
    this.clearConnectTimer();
    this.clearWatchdogTimer();
  }

  private teardownSocket(reason: string): void {
    if (!this.socket) return;
    const ws = this.socket;
    this.socket = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        ws.close(1000, reason);
      } catch {
        // Ignore close errors on already-broken mobile sockets
      }
    }
  }

  private ensureWatchdogScheduled(): void {
    if (this.watchdogTimer !== null) return;
    const silentFor = Date.now() - this.lastActivityAt;
    const remaining = Math.max(1, this.staleCheckIntervalMs - silentFor);
    this.scheduleWatchdogAfter(remaining);
  }

  private scheduleWatchdogAfter(delayMs: number): void {
    this.clearWatchdogTimer();
    if (
      this.intentionallyClosed ||
      !this.callbacks.onStaleCheck ||
      (typeof document !== "undefined" && document.hidden)
    ) {
      return;
    }
    if (this.staleCheckIntervalMs <= 0) return;

    this.watchdogTimer = window.setTimeout(() => {
      this.watchdogTimer = null;
      if (this.intentionallyClosed || !this.isOpen()) return;
      if (typeof document !== "undefined" && document.hidden) return;

      const silentFor = Date.now() - this.lastActivityAt;
      if (silentFor >= this.staleCheckIntervalMs) {
        this.callbacks.onStaleCheck?.();
        // Re-arm conservatively only if onStaleCheck didn't already replace/re-arm.
        if (this.isOpen() && !this.intentionallyClosed && this.watchdogTimer === null) {
          this.scheduleWatchdogAfter(this.staleCheckIntervalMs);
        }
      } else {
        // Activity arrived since timer was armed — sleep only for the remaining window.
        this.scheduleWatchdogAfter(
          Math.max(1, this.staleCheckIntervalMs - silentFor),
        );
      }
    }, delayMs);
  }

  private openSocket(): void {
    if (this.intentionallyClosed) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.callbacks.onStatusChange("disconnected");
      return;
    }

    this.callbacks.onStatusChange(
      this.hasConnectedBefore ? "reconnecting" : "connecting",
    );

    const since = this.callbacks.getLastBallSeq();
    const url = buildWsUrl(this.matchId, since);

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    this.clearConnectTimer();
    if (this.connectTimeoutMs > 0) {
      this.connectTimer = window.setTimeout(() => {
        this.connectTimer = null;
        if (this.intentionallyClosed || this.socket !== ws) return;
        if (ws.readyState === WebSocket.CONNECTING) {
          this.teardownSocket("Handshake timeout");
          this.scheduleReconnect();
        }
      }, this.connectTimeoutMs);
    }

    ws.onopen = () => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      this.clearConnectTimer();
      this.attempt = 0;
      this.pendingReplayLimit = false;
      this.hasConnectedBefore = true;
      this.lastActivityAt = Date.now();
      this.callbacks.onStatusChange("connected");
      this.scheduleWatchdogAfter(this.staleCheckIntervalMs);
    };

    ws.onmessage = (event) => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      // Only update timestamp — do NOT clear/recreate watchdog timer on message bursts.
      this.lastActivityAt = Date.now();
      this.handleRawMessage(String(event.data));
    };

    ws.onerror = () => {
      // Close handler schedules reconnect cleanly; guard against browsers skipping onclose
    };

    ws.onclose = () => {
      if (this.intentionallyClosed || this.socket !== ws) return;
      this.clearConnectTimer();
      this.clearWatchdogTimer();
      this.socket = null;
      const wasReplayLimit = this.pendingReplayLimit;
      this.pendingReplayLimit = false;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        this.callbacks.onStatusChange("disconnected");
        return;
      }
      this.scheduleReconnect(
        wasReplayLimit ? Math.max(this.attempt, this.replayLimitAttempts) : undefined,
      );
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
        const prevCursor = this.callbacks.getLastBallSeq();
        this.callbacks.onBall(res.data);
        const nextCursor = this.callbacks.getLastBallSeq();
        if (
          this.lastReplayLimitCursor !== null &&
          (res.data.seq > this.lastReplayLimitCursor || nextCursor > prevCursor)
        ) {
          this.replayLimitAttempts = 0;
          this.lastReplayLimitCursor = null;
        }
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
      const code = (parsed as { code?: unknown }).code;
      if (code === REPLAY_LIMIT_REACHED_CODE) {
        // Validate server-supplied nextSince, but NEVER advance the client cursor
        // solely from it — reconnect always uses getLastBallSeq().
        const _validNextSince = parseValidNextSince(
          (parsed as { nextSince?: unknown }).nextSince,
        );
        void _validNextSince;
        const currentCursor = this.callbacks.getLastBallSeq();
        if (
          this.lastReplayLimitCursor !== null &&
          currentCursor <= this.lastReplayLimitCursor
        ) {
          this.replayLimitAttempts += 1;
        } else {
          this.replayLimitAttempts = 0;
        }
        this.lastReplayLimitCursor = currentCursor;
        this.pendingReplayLimit = true;
        return;
      }
      const msg = (parsed as { message?: unknown }).message;
      this.callbacks.onError(
        typeof msg === "string" ? msg : "Realtime stream error. Reconnecting...",
      );
    }
  }

  private scheduleReconnect(attemptOverride?: number): void {
    if (this.intentionallyClosed) return;
    this.clearReconnectTimer();
    this.callbacks.onStatusChange("reconnecting");
    const effectiveAttempt =
      attemptOverride !== undefined ? attemptOverride : this.attempt;
    const baseDelay = Math.min(
      this.maxBackoffMs,
      500 * Math.pow(2, effectiveAttempt),
    );
    const jitter = Math.floor(Math.random() * 250);
    this.attempt = Math.max(this.attempt + 1, effectiveAttempt + 1);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, baseDelay + jitter);
  }
}
