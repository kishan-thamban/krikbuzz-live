import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { PrismaClient } from "@krikbuzz/db";
import {
  ballStreamEventSchema,
  getMatchEventsChannel,
  wsQuerySchema,
  type BallStreamEvent,
} from "@krikbuzz/shared";
import type { Redis } from "ioredis";
import { WebSocket, WebSocketServer } from "ws";

export interface MatchWebSocketHubOptions {
  server: HttpServer;
  prisma: PrismaClient;
  redisSub: Redis;
  heartbeatIntervalMs?: number;
  maxBufferedAmountBytes?: number;
  maxPayloadBytes?: number;
  onInvalidPayload?: (channel: string, reason: string) => void;
}

export interface ConnectedClient {
  socket: WebSocket;
  matchId: string;
  since: number;
  lastSentSeq: number;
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
 * Uses a dedicated Redis subscriber connection (separate from command clients)
 * with ref-counted per-match channels (`match:<id>:events`).
 */
export class MatchWebSocketHub {
  protected readonly wss: WebSocketServer;
  protected readonly server: HttpServer;
  protected readonly prisma: PrismaClient;
  protected readonly redisSub: Redis;
  protected readonly rooms = new Map<string, Set<ConnectedClient>>();
  protected readonly subscribedChannels = new Map<string, Promise<void>>();
  protected readonly maxBufferedAmountBytes: number;
  protected readonly onInvalidPayload?: (channel: string, reason: string) => void;

  private heartbeatTimer: NodeJS.Timeout | null = null;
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
    this.onInvalidPayload = options.onInvalidPayload;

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
    const room = this.rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    if (room.size === 0) {
      void this.unsubscribeIfEmpty(client.matchId);
    }
  }

  protected onClientConnected(ws: WebSocket, matchId: string, since: number): void {
    const client: ConnectedClient = {
      socket: ws,
      matchId,
      since,
      lastSentSeq: since,
      alive: true,
    };

    // Never trust client-supplied messages, identity, or auth claims (read-only stream).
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
    void this.ensureSubscribed(matchId).catch(() => {
      this.closeClient(client, 1011, "Subscription unavailable");
    });
  }

  protected handleRedisMessage(channel: string, rawMessage: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawMessage);
    } catch {
      this.onInvalidPayload?.(channel, "Malformed JSON");
      return;
    }

    const validated = ballStreamEventSchema.safeParse(parsedJson);
    if (!validated.success) {
      // Ignore non-ball or invalid events safely without crashing the hub.
      if (
        typeof parsedJson === "object" &&
        parsedJson !== null &&
        (parsedJson as { type?: unknown }).type === "ball"
      ) {
        this.onInvalidPayload?.(channel, "Invalid ball event schema");
      }
      return;
    }

    const event = validated.data;
    if (channel !== getMatchEventsChannel(event.matchId)) {
      this.onInvalidPayload?.(channel, "Channel/matchId mismatch");
      return;
    }

    const room = this.rooms.get(event.matchId);
    if (!room || room.size === 0) return;

    for (const client of Array.from(room)) {
      this.onBallEventForClient(client, event);
    }
  }

  protected onBallEventForClient(
    client: ConnectedClient,
    event: BallStreamEvent,
  ): void {
    if (event.seq <= client.lastSentSeq) {
      return;
    }
    this.sendJsonToClient(client, event);
    client.lastSentSeq = event.seq;
  }

  protected sendJsonToClient(client: ConnectedClient, payload: unknown): boolean {
    if (client.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (client.socket.bufferedAmount > this.maxBufferedAmountBytes) {
      this.closeClient(client, 1013, "Slow consumer — reconnect from last seq");
      return false;
    }
    client.socket.send(JSON.stringify(payload));
    return true;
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

  protected async handleRedisReconnect(): Promise<void> {
    this.subscribedChannels.clear();
    const matchIds = Array.from(this.rooms.keys());
    for (const matchId of matchIds) {
      try {
        await this.ensureSubscribed(matchId);
      } catch {
        // Leave channel unsubscribed so the next reconnect retries cleanly.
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

    for (const room of this.rooms.values()) {
      for (const client of Array.from(room)) {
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
