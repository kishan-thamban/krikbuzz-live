import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { listBallsSince, type PrismaClient } from "@krikbuzz/db";
import {
  ballStreamEventSchema,
  chatStreamEventSchema,
  commentaryStreamEventSchema,
  DEFAULT_BALLS_PAGE_SIZE,
  getBallEventKey,
  getChatEventKey,
  getCommentaryEventKey,
  getMatchEventsChannel,
  leaderboardStreamEventSchema,
  wsQuerySchema,
  type BallStreamEvent,
  type ChatStreamEvent,
  type CommentaryStreamEvent,
  type LeaderboardStreamEvent,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { WebSocket, WebSocketServer } from "ws";
import { OrderedClientStream } from "./replay.js";

export interface MatchWebSocketHubOptions {
  server: HttpServer;
  prisma: PrismaClient;
  redisSub: Redis;
  heartbeatIntervalMs?: number;
  maxBufferedAmountBytes?: number;
  maxPayloadBytes?: number;
  maxBufferSize?: number;
  maxReplayPages?: number;
  /** Max simultaneous DB catch-up replays dispatched on Redis reconnect (default: 2). */
  maxReconnectRecoveryConcurrency?: number;
  gapRetryMs?: number;
  maxGapRetries?: number;
  onInvalidPayload?: (channel: string, reason: string) => void;
  /** Invoked when a validated client connects (used to resume idle-paused simulator). */
  onClientActivity?: () => void;
  /** Optional hook invoked right after Redis subscribe and before DB replay query (used for deterministic race tests). */
  onBeforeReplayQuery?: (matchId: string, since: number) => Promise<void> | void;
}

export interface ConnectedClient {
  socket: WebSocket;
  matchId: string;
  since: number;
  stream: OrderedClientStream;
  /** Bounded FIFO dedupe cache for non-ball events (chat/leaderboard); never affects ball `lastSentSeq`. */
  seenAuxKeys: Set<string>;
  /** Set when Redis reconnects while a DB replay is already in flight; triggers one coalesced follow-up. */
  needsReconnectRecovery: boolean;
  alive: boolean;
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  const safeReason = reason.replace(/[\r\n]/g, " ");
  socket.write(
    `HTTP/1.1 ${statusCode} ${safeReason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(safeReason)}\r\n\r\n${safeReason}`,
  );
  socket.destroy();
}

/**
 * Native WebSocket hub serving `/ws?matchId=<id>&since=<seq>`.
 * - Dedicated Redis subscriber connection with ref-counted per-match channels.
 * - Subscribe-first replay + bounded buffer + `(matchId, seq)` deduplication.
 * - Sequence-gap recovery from PostgreSQL with bounded retry.
 * - Bounded memory via `maxBufferSize` and `maxBufferedAmountBytes` eviction.
 */
export class MatchWebSocketHub {
  protected readonly wss: WebSocketServer;
  protected readonly server: HttpServer;
  protected readonly prisma: PrismaClient;
  protected readonly redisSub: Redis;
  protected readonly rooms = new Map<string, Set<ConnectedClient>>();
  protected readonly subscribedChannels = new Map<string, Promise<void>>();
  protected readonly maxBufferedAmountBytes: number;
  protected readonly maxBufferSize: number;
  protected readonly maxReplayPages: number;
  protected readonly maxReconnectRecoveryConcurrency: number;
  protected readonly gapRetryMs: number;
  protected readonly maxGapRetries: number;
  protected readonly onInvalidPayload?: (channel: string, reason: string) => void;
  protected readonly onClientActivity?: () => void;
  protected readonly onBeforeReplayQuery?: (
    matchId: string,
    since: number,
  ) => Promise<void> | void;

  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly recoveryQueue: ConnectedClient[] = [];
  private readonly queuedForRecovery = new Set<ConnectedClient>();
  private activeRecoveries = 0;
  private hasConnectedOnce = false;
  private closed = false;

  private readonly upgradeHandler: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
  private readonly redisMessageHandler: (channel: string, message: string) => void;
  private readonly redisReadyHandler: () => void;

  constructor(options: MatchWebSocketHubOptions) {
    this.server = options.server;
    this.prisma = options.prisma;
    this.redisSub = options.redisSub;
    this.maxBufferedAmountBytes = options.maxBufferedAmountBytes ?? 1_048_576; // 1 MiB
    this.maxBufferSize = options.maxBufferSize ?? 500;
    this.maxReplayPages = Math.max(1, options.maxReplayPages ?? 10); // 10 * 300 = 3,000 balls/pass
    this.maxReconnectRecoveryConcurrency = Math.max(
      1,
      options.maxReconnectRecoveryConcurrency ?? 2,
    );
    this.gapRetryMs = options.gapRetryMs ?? 100;
    this.maxGapRetries = options.maxGapRetries ?? 10;
    this.onInvalidPayload = options.onInvalidPayload;
    this.onClientActivity = options.onClientActivity;
    this.onBeforeReplayQuery = options.onBeforeReplayQuery;

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: options.maxPayloadBytes ?? 4096,
    });

    this.upgradeHandler = (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    };
    this.server.on("upgrade", this.upgradeHandler);

    this.redisMessageHandler = (channel, message) => {
      this.handleRedisMessage(channel, message);
    };
    this.redisReadyHandler = () => {
      if (!this.hasConnectedOnce) {
        this.hasConnectedOnce = true;
        return;
      }
      void this.handleRedisReconnect();
    };

    this.redisSub.on("message", this.redisMessageHandler);
    this.redisSub.on("ready", this.redisReadyHandler);
    if (this.redisSub.status === "ready") {
      this.hasConnectedOnce = true;
    }

    const heartbeatMs = options.heartbeatIntervalMs ?? 30_000;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.runHeartbeat();
      }, heartbeatMs);
    }
  }

  public getActiveClientCount(matchId?: string): number {
    if (matchId) {
      return this.rooms.get(matchId)?.size ?? 0;
    }
    let total = 0;
    for (const room of this.rooms.values()) {
      total += room.size;
    }
    return total;
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      rejectUpgrade(socket, 400, "Invalid request URL");
      return;
    }

    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const parsed = wsQuerySchema.safeParse({
      matchId: url.searchParams.get("matchId") ?? "",
      since: url.searchParams.get("since") ?? undefined,
    });

    if (!parsed.success) {
      rejectUpgrade(socket, 400, "Invalid matchId or since query parameter");
      return;
    }

    const { matchId, since } = parsed.data;

    try {
      const match = await this.prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true },
      });
      if (!match) {
        rejectUpgrade(socket, 404, "Match not found");
        return;
      }
    } catch {
      rejectUpgrade(socket, 503, "Database unavailable");
      return;
    }

    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onClientConnected(ws, matchId, since);
    });
  }

  protected async ensureSubscribed(matchId: string): Promise<void> {
    const channel = getMatchEventsChannel(matchId);
    let subPromise = this.subscribedChannels.get(channel);
    if (!subPromise) {
      subPromise = this.redisSub
        .subscribe(channel)
        .then(() => undefined)
        .catch((err) => {
          this.subscribedChannels.delete(channel);
          throw err;
        });
      this.subscribedChannels.set(channel, subPromise);
    }
    await subPromise;
  }

  protected async unsubscribeIfEmpty(matchId: string): Promise<void> {
    const room = this.rooms.get(matchId);
    if (room && room.size > 0) return;
    this.rooms.delete(matchId);

    const channel = getMatchEventsChannel(matchId);
    if (this.subscribedChannels.delete(channel) && !this.closed) {
      await this.redisSub.unsubscribe(channel).catch(() => undefined);
    }
  }

  protected registerClient(client: ConnectedClient): void {
    let room = this.rooms.get(client.matchId);
    if (!room) {
      room = new Set<ConnectedClient>();
      this.rooms.set(client.matchId, room);
    }
    room.add(client);
  }

  protected unregisterClient(client: ConnectedClient): void {
    client.stream.closed = true;
    client.needsReconnectRecovery = false;
    client.stream.clearGapTimer();
    client.stream.clearBuffer();
    this.removeFromRecoveryQueue(client);

    const room = this.rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    if (room.size === 0) {
      void this.unsubscribeIfEmpty(client.matchId);
    }
  }

  private isClientRegisteredAndSubscribed(client: ConnectedClient): boolean {
    return (
      !this.closed &&
      !client.stream.closed &&
      (this.rooms.get(client.matchId)?.has(client) ?? false) &&
      this.subscribedChannels.has(getMatchEventsChannel(client.matchId))
    );
  }

  private removeFromRecoveryQueue(client: ConnectedClient): void {
    if (!this.queuedForRecovery.delete(client)) return;
    const idx = this.recoveryQueue.indexOf(client);
    if (idx !== -1) {
      this.recoveryQueue.splice(idx, 1);
    }
  }

  private enqueueReconnectRecovery(client: ConnectedClient): void {
    if (!this.isClientRegisteredAndSubscribed(client)) {
      client.needsReconnectRecovery = false;
      return;
    }
    if (client.stream.replayInFlight) {
      // Record ONE coalesced follow-up recovery instead of silently discarding
      // this reconnect notification; processed through this bounded queue when
      // the active replay clears replayInFlight.
      client.needsReconnectRecovery = true;
      return;
    }
    if (this.queuedForRecovery.has(client)) {
      return;
    }
    client.needsReconnectRecovery = false;
    this.queuedForRecovery.add(client);
    this.recoveryQueue.push(client);
    this.drainRecoveryQueue();
  }

  private drainRecoveryQueue(): void {
    while (
      !this.closed &&
      this.activeRecoveries < this.maxReconnectRecoveryConcurrency &&
      this.recoveryQueue.length > 0
    ) {
      const client = this.recoveryQueue.shift()!;
      this.queuedForRecovery.delete(client);
      if (!this.isClientRegisteredAndSubscribed(client)) {
        client.needsReconnectRecovery = false;
        continue;
      }
      if (client.stream.replayInFlight) {
        client.needsReconnectRecovery = true;
        continue;
      }
      this.activeRecoveries += 1;
      void this.recoverFromDatabase(client, false)
        .catch(() => undefined)
        .finally(() => {
          this.activeRecoveries -= 1;
          this.drainRecoveryQueue();
        });
    }
  }

  protected onClientConnected(ws: WebSocket, matchId: string, since: number): void {
    const client: ConnectedClient = {
      socket: ws,
      matchId,
      since,
      stream: new OrderedClientStream({
        matchId,
        since,
        maxBufferSize: this.maxBufferSize,
      }),
      seenAuxKeys: new Set<string>(),
      needsReconnectRecovery: false,
      alive: true,
    };

    // Read-only stream: never trust client-supplied identity, frames, or auth claims.
    ws.on("message", () => {
      // Intentionally ignored.
    });
    ws.on("pong", () => {
      client.alive = true;
    });
    ws.on("close", () => {
      this.unregisterClient(client);
    });
    ws.on("error", () => {
      this.unregisterClient(client);
    });

    this.registerClient(client);
    this.onClientActivity?.();
    void this.startInitialReplay(client);
  }

  /**
   * Ordered subscribe-first replay procedure:
   * 1. Subscribe to Redis match channel and register room buffer FIRST.
   * 2. Query PostgreSQL for all persisted balls with seq > since ASC.
   * 3. Deliver replayed balls in strict ascending order.
   * 4. Drain buffered live events with (matchId, seq) deduplication & gap recovery.
   * 5. Switch to LIVE only after replay has fully caught up.
   */
  private async startInitialReplay(client: ConnectedClient): Promise<void> {
    client.stream.mode = "REPLAYING";
    client.stream.replayInFlight = true;

    try {
      await this.ensureSubscribed(client.matchId);
    } catch {
      // Transient Redis subscription outage -> 1013 (Try Again Later).
      this.sendErrorAndClose(
        client,
        "SUBSCRIPTION_UNAVAILABLE",
        "Event subscription unavailable. Please reconnect.",
        1013,
      );
      return;
    }

    if (client.stream.closed || this.closed) return;

    if (this.onBeforeReplayQuery) {
      await this.onBeforeReplayQuery(client.matchId, client.since);
    }

    if (client.stream.closed || this.closed) return;

    await this.recoverFromDatabase(client, true);
  }

  private async recoverFromDatabase(
    client: ConnectedClient,
    isInitial: boolean,
  ): Promise<void> {
    if (client.stream.closed || this.closed) {
      client.needsReconnectRecovery = false;
      return;
    }
    client.stream.mode = "REPLAYING";
    client.stream.replayInFlight = true;
    client.stream.clearGapTimer();

    let shouldEnqueueFollowUp = false;

    // Stream missed balls in bounded pages (and cap total pages per replay pass)
    // so neither DB reads nor heap spikes are unbounded on long disconnections,
    // while preserving strict ascending seq and forward progress across reconnects.
    try {
      let cursor = client.stream.lastSentSeq;
      let hasMore = true;
      let pagesFetched = 0;

      while (hasMore) {
        if (client.stream.closed || this.closed) return;

        if (pagesFetched >= this.maxReplayPages) {
          // Do NOT advance cursor past undelivered balls and do NOT enter LIVE with a gap.
          // Instruct the client to reconnect from `cursor` (its last delivered seq) so
          // each reconnect makes strict forward progress of up to maxReplayPages * 300 balls.
          this.sendErrorAndClose(
            client,
            "REPLAY_LIMIT_REACHED",
            "Replay page limit reached. Reconnect from last received seq.",
            1013,
            { nextSince: cursor },
          );
          return;
        }

        // Verify match existence once on page 1; skip redundant match lookups on pages 2+.
        const result = await listBallsSince(this.prisma, client.matchId, cursor, {
          limit: DEFAULT_BALLS_PAGE_SIZE,
          skipMatchCheck: pagesFetched > 0,
        });
        pagesFetched += 1;
        if (!result.exists) {
          this.sendErrorAndClose(
            client,
            "MATCH_NOT_FOUND",
            "Match no longer exists.",
            1008,
          );
          return;
        }

        if (client.stream.closed || this.closed) return;

        for (const ball of result.balls) {
          if (client.stream.hasSeen(ball.seq)) continue;
          const event: BallStreamEvent = {
            type: "ball",
            eventId: getBallEventKey(ball.matchId, ball.seq),
            ...ball,
          };
          if (!this.sendJsonToClient(client, event)) {
            return;
          }
          client.stream.markSent(ball.seq);
        }

        if (result.balls.length === 0 || result.nextSince <= cursor) {
          break;
        }
        cursor = result.nextSince;
        hasMore = result.hasMore;
      }
    } catch {
      this.sendErrorAndClose(
        client,
        "REPLAY_FAILED",
        "Unable to replay missed events. Please reconnect.",
        1011,
      );
      return;
    } finally {
      // Clear replayInFlight and capture/clear needsReconnectRecovery atomically
      // in the same synchronous turn (no await between them) so a reconnect
      // notification cannot be lost in the handoff window.
      client.stream.replayInFlight = false;
      if (client.needsReconnectRecovery) {
        client.needsReconnectRecovery = false;
        shouldEnqueueFollowUp = this.isClientRegisteredAndSubscribed(client);
      }
    }

    if (client.stream.closed || this.closed) return;

    if (shouldEnqueueFollowUp) {
      // Stay in REPLAYING mode and route the follow-up through the bounded
      // reconnect queue so no ball committed during the Redis outage is skipped.
      this.enqueueReconnectRecovery(client);
      return;
    }

    if (isInitial || client.stream.bufferedCount > 0) {
      this.drainAndTransition(client);
    } else {
      client.stream.gapRetries = 0;
      client.stream.mode = "LIVE";
    }
  }

  private drainAndTransition(client: ConnectedClient): void {
    const result = client.stream.drainContiguous((evt) =>
      this.sendJsonToClient(client, evt),
    );
    if (result.sendFailed || client.stream.closed || this.closed) {
      return;
    }

    if (result.hasGap) {
      this.scheduleGapRecovery(client);
      return;
    }

    client.stream.gapRetries = 0;
    client.stream.mode = "LIVE";
  }

  private scheduleGapRecovery(client: ConnectedClient): void {
    if (client.stream.closed || this.closed) return;
    if (client.stream.gapRetries >= this.maxGapRetries) {
      this.sendErrorAndClose(
        client,
        "SEQUENCE_GAP",
        "Sequence gap could not be resolved. Please reconnect.",
        1011,
      );
      return;
    }

    client.stream.gapRetries += 1;
    client.stream.clearGapTimer();
    client.stream.gapRetryTimer = setTimeout(() => {
      client.stream.gapRetryTimer = null;
      void this.recoverFromDatabase(client, false);
    }, this.gapRetryMs);
  }

  protected handleRedisMessage(channel: string, rawMessage: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawMessage);
    } catch {
      this.onInvalidPayload?.(channel, "Malformed JSON");
      return;
    }

    const eventType =
      typeof parsedJson === "object" && parsedJson !== null
        ? (parsedJson as { type?: unknown }).type
        : undefined;

    if (eventType === "chat") {
      const validatedChat = chatStreamEventSchema.safeParse(parsedJson);
      if (!validatedChat.success) {
        this.onInvalidPayload?.(channel, "Invalid chat event schema");
        return;
      }
      const chatEvent = validatedChat.data;
      if (channel !== getMatchEventsChannel(chatEvent.matchId)) {
        this.onInvalidPayload?.(channel, "Channel/matchId mismatch");
        return;
      }
      const normalizedChat: ChatStreamEvent = chatEvent.eventId
        ? chatEvent
        : { ...chatEvent, eventId: getChatEventKey(chatEvent.id) };
      this.broadcastAuxEvent(normalizedChat.matchId, normalizedChat.eventId!, normalizedChat);
      return;
    }

    if (eventType === "leaderboard") {
      const validatedLeaderboard = leaderboardStreamEventSchema.safeParse(parsedJson);
      if (!validatedLeaderboard.success) {
        this.onInvalidPayload?.(channel, "Invalid leaderboard event schema");
        return;
      }
      const lbEvent = validatedLeaderboard.data;
      if (channel !== getMatchEventsChannel(lbEvent.matchId)) {
        this.onInvalidPayload?.(channel, "Channel/matchId mismatch");
        return;
      }
      const key =
        lbEvent.eventId ??
        `leaderboard:${lbEvent.matchId}:${lbEvent.cycle ?? 0}:${lbEvent.innings ?? 0}:${lbEvent.over ?? 0}`;
      const normalizedLb: LeaderboardStreamEvent = { ...lbEvent, eventId: key };
      this.broadcastAuxEvent(normalizedLb.matchId, key, normalizedLb);
      return;
    }

    if (eventType === "commentary") {
      const validatedCommentary = commentaryStreamEventSchema.safeParse(parsedJson);
      if (!validatedCommentary.success) {
        this.onInvalidPayload?.(channel, "Invalid commentary event schema");
        return;
      }
      const cEvent = validatedCommentary.data;
      if (channel !== getMatchEventsChannel(cEvent.matchId)) {
        this.onInvalidPayload?.(channel, "Channel/matchId mismatch");
        return;
      }
      const key = cEvent.eventId ?? getCommentaryEventKey(cEvent.matchId, cEvent.seq);
      const normalizedCommentary: CommentaryStreamEvent = { ...cEvent, eventId: key };
      this.broadcastAuxEvent(normalizedCommentary.matchId, key, normalizedCommentary);
      return;
    }

    const validated = ballStreamEventSchema.safeParse(parsedJson);
    if (!validated.success) {
      if (eventType === "ball") {
        this.onInvalidPayload?.(channel, "Invalid ball event schema");
      }
      return;
    }

    const rawEvent = validated.data;
    if (channel !== getMatchEventsChannel(rawEvent.matchId)) {
      this.onInvalidPayload?.(channel, "Channel/matchId mismatch");
      return;
    }

    const event: BallStreamEvent = rawEvent.eventId
      ? rawEvent
      : { ...rawEvent, eventId: getBallEventKey(rawEvent.matchId, rawEvent.seq) };

    const room = this.rooms.get(event.matchId);
    if (!room || room.size === 0) return;

    const serializedEvent = JSON.stringify(event);
    for (const client of Array.from(room)) {
      this.onBallEventForClient(client, event, serializedEvent);
    }
  }

  /**
   * Broadcasts non-ball events (chat, leaderboard) strictly within the match room
   * using a bounded FIFO dedupe cache. Never modifies ball `lastSentSeq` or replay buffer.
   */
  protected broadcastAuxEvent(
    matchId: string,
    eventKey: string,
    payload: ChatStreamEvent | LeaderboardStreamEvent | CommentaryStreamEvent,
  ): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const serialized = JSON.stringify(payload);
    const maxAuxKeys = 500;
    for (const client of Array.from(room)) {
      if (client.stream.closed || client.seenAuxKeys.has(eventKey)) {
        continue;
      }
      if (this.sendSerializedToClient(client, serialized)) {
        client.seenAuxKeys.add(eventKey);
        if (client.seenAuxKeys.size > maxAuxKeys) {
          const oldest = client.seenAuxKeys.values().next().value;
          if (oldest !== undefined) {
            client.seenAuxKeys.delete(oldest);
          }
        }
      }
    }
  }

  protected onBallEventForClient(
    client: ConnectedClient,
    event: BallStreamEvent,
    serializedEvent?: string,
  ): void {
    if (client.stream.closed || client.stream.hasSeen(event.seq)) {
      return;
    }

    if (client.stream.mode === "REPLAYING") {
      if (!client.stream.enqueue(event)) {
        this.sendErrorAndClose(
          client,
          "SLOW_CLIENT",
          "Buffer limit exceeded. Please reconnect from last seq.",
          1013,
        );
        return;
      }

      if (
        !client.stream.replayInFlight &&
        event.seq === client.stream.lastSentSeq + 1
      ) {
        this.drainAndTransition(client);
      }
      return;
    }

    // LIVE mode: strictly deliver in-order, else recover gap from PostgreSQL.
    if (event.seq === client.stream.lastSentSeq + 1) {
      const sent =
        serializedEvent !== undefined
          ? this.sendSerializedToClient(client, serializedEvent)
          : this.sendJsonToClient(client, event);
      if (sent) {
        client.stream.markSent(event.seq);
      }
      return;
    }

    if (event.seq > client.stream.lastSentSeq + 1) {
      client.stream.mode = "REPLAYING";
      if (!client.stream.enqueue(event)) {
        this.sendErrorAndClose(
          client,
          "SLOW_CLIENT",
          "Buffer limit exceeded. Please reconnect from last seq.",
          1013,
        );
        return;
      }
      void this.recoverFromDatabase(client, false);
    }
  }

  protected sendSerializedToClient(
    client: ConnectedClient,
    serialized: string,
  ): boolean {
    if (client.stream.closed || client.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (client.socket.bufferedAmount > this.maxBufferedAmountBytes) {
      this.closeClient(client, 1013, "Slow consumer — reconnect from last seq");
      return false;
    }
    client.socket.send(serialized);
    return true;
  }

  protected sendJsonToClient(client: ConnectedClient, payload: unknown): boolean {
    if (client.stream.closed || client.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (client.socket.bufferedAmount > this.maxBufferedAmountBytes) {
      this.closeClient(client, 1013, "Slow consumer — reconnect from last seq");
      return false;
    }
    client.socket.send(JSON.stringify(payload));
    return true;
  }

  protected sendErrorAndClose(
    client: ConnectedClient,
    code: string,
    message: string,
    wsCloseCode: number,
    extra?: Record<string, unknown>,
  ): void {
    if (client.socket.readyState === WebSocket.OPEN) {
      client.socket.send(JSON.stringify({ type: "error", code, message, ...extra }));
    }
    this.closeClient(client, wsCloseCode, message.slice(0, 120));
  }

  protected closeClient(
    client: ConnectedClient,
    code: number,
    reason: string,
  ): void {
    this.unregisterClient(client);
    if (
      client.socket.readyState === WebSocket.OPEN ||
      client.socket.readyState === WebSocket.CONNECTING
    ) {
      client.socket.close(code, reason);
    }
  }

  /**
   * On Redis reconnect, resubscribe all active match channels and trigger a
   * PostgreSQL catch-up replay for every connected client so no balls published
   * during the Redis outage are missed.
   */
  public async handleRedisReconnect(): Promise<void> {
    if (this.closed) return;
    this.subscribedChannels.clear();
    const matchIds = Array.from(this.rooms.keys());

    for (const matchId of matchIds) {
      try {
        await this.ensureSubscribed(matchId);
      } catch {
        continue;
      }

      const room = this.rooms.get(matchId);
      if (!room) continue;
      for (const client of Array.from(room)) {
        this.enqueueReconnectRecovery(client);
      }
    }
  }

  private runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const client of Array.from(room)) {
        if (!client.alive) {
          this.unregisterClient(client);
          client.socket.terminate();
          continue;
        }
        client.alive = false;
        if (client.socket.readyState === WebSocket.OPEN) {
          client.socket.ping();
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.server.off("upgrade", this.upgradeHandler);
    this.redisSub.off("message", this.redisMessageHandler);
    this.redisSub.off("ready", this.redisReadyHandler);
    this.recoveryQueue.length = 0;
    this.queuedForRecovery.clear();

    for (const room of this.rooms.values()) {
      for (const client of Array.from(room)) {
        client.stream.closed = true;
        client.needsReconnectRecovery = false;
        client.stream.clearGapTimer();
        client.stream.clearBuffer();
        if (
          client.socket.readyState === WebSocket.OPEN ||
          client.socket.readyState === WebSocket.CONNECTING
        ) {
          client.socket.close(1001, "Server shutting down");
        }
      }
      room.clear();
    }
    this.rooms.clear();

    const channels = Array.from(this.subscribedChannels.keys());
    this.subscribedChannels.clear();
    if (channels.length > 0 && this.redisSub.status === "ready") {
      await this.redisSub.unsubscribe(...channels).catch(() => undefined);
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
