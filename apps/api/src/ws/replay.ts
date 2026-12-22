import { getBallEventKey, type BallStreamEvent } from "@krikbuzz/shared";

export type ClientStreamMode = "REPLAYING" | "LIVE";

/**
 * Pure per-client ordered replay, buffering, and deduplication state.
 * Uses strictly increasing `seq` (`lastSentSeq`) so memory stays bounded even
 * across millions of balls, and caps buffered live events at `maxBufferSize`.
 */
export class OrderedClientStream {
  public readonly matchId: string;
  public mode: ClientStreamMode = "REPLAYING";
  public lastSentSeq: number;
  public replayInFlight = false;
  public gapRetries = 0;
  public gapRetryTimer: NodeJS.Timeout | null = null;
  public closed = false;

  private readonly buffer = new Map<number, BallStreamEvent>();
  private readonly maxBufferSize: number;

  constructor(options: {
    matchId: string;
    since: number;
    maxBufferSize: number;
  }) {
    this.matchId = options.matchId;
    this.lastSentSeq = options.since;
    this.maxBufferSize = options.maxBufferSize;
  }

  public get bufferedCount(): number {
    return this.buffer.size;
  }

  public clearGapTimer(): void {
    if (this.gapRetryTimer) {
      clearTimeout(this.gapRetryTimer);
      this.gapRetryTimer = null;
    }
  }

  public hasSeen(seq: number): boolean {
    return seq <= this.lastSentSeq;
  }

  public getEventKey(event: Pick<BallStreamEvent, "matchId" | "seq" | "eventId">): string {
    return event.eventId ?? getBallEventKey(event.matchId, event.seq);
  }

  /**
   * Buffers a live event during REPLAYING/gap-recovery.
   * Returns `false` if buffer capacity is exceeded (caller must close slow client).
   */
  public enqueue(event: BallStreamEvent): boolean {
    if (this.hasSeen(event.seq)) {
      return true;
    }
    if (this.buffer.has(event.seq)) {
      return true;
    }
    if (this.buffer.size >= this.maxBufferSize) {
      return false;
    }
    this.buffer.set(event.seq, event);
    return true;
  }

  public markSent(seq: number): void {
    if (seq > this.lastSentSeq) {
      this.lastSentSeq = seq;
    }
    this.buffer.delete(seq);
  }

  /**
   * Drains contiguous buffered events strictly in ascending `seq` order.
   * Stops immediately on a missing predecessor (`nextSeq > lastSentSeq + 1`).
   */
  public drainContiguous(
    send: (event: BallStreamEvent) => boolean,
  ): { hasGap: boolean; nextBufferedSeq: number | null; sendFailed: boolean } {
    const seqs = Array.from(this.buffer.keys()).sort((a, b) => a - b);

    for (const seq of seqs) {
      if (seq <= this.lastSentSeq) {
        this.buffer.delete(seq);
        continue;
      }
      if (seq > this.lastSentSeq + 1) {
        return {
          hasGap: true,
          nextBufferedSeq: seq,
          sendFailed: false,
        };
      }
      const event = this.buffer.get(seq);
      if (!event) continue;

      if (!send(event)) {
        return {
          hasGap: false,
          nextBufferedSeq: seq,
          sendFailed: true,
        };
      }
      this.lastSentSeq = seq;
      this.buffer.delete(seq);
    }

    return {
      hasGap: false,
      nextBufferedSeq: null,
      sendFailed: false,
    };
  }

  public peekLowestBufferedSeq(): number | null {
    let min: number | null = null;
    for (const seq of this.buffer.keys()) {
      if (seq <= this.lastSentSeq) continue;
      if (min === null || seq < min) {
        min = seq;
      }
    }
    return min;
  }

  public clearBuffer(): void {
    this.buffer.clear();
  }
}
