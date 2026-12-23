import {
  getCommentaryEventKey,
  OUTBOX_EVENT_TYPES,
  type BallEvent,
  type CommentaryStreamEvent,
} from "@krikbuzz/shared";
import {
  OutboxStatus,
  type Prisma,
  type PrismaClient,
} from "./generated/prisma/client.js";
import { toBallEvent } from "./balls.js";

/**
 * Lists persisted deliveries that still lack generated commentary (`commentary IS NULL`).
 * Ordered per match by ascending `seq`.
 */
export async function listBallsNeedingCommentary(
  prisma: PrismaClient,
  options: { matchId?: string; limit?: number } = {},
): Promise<BallEvent[]> {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
  const rows = await prisma.ball.findMany({
    where: {
      commentary: null,
      ...(options.matchId ? { matchId: options.matchId } : {}),
    },
    orderBy: [{ matchId: "asc" }, { seq: "asc" }],
    take: limit,
  });
  return rows.map(toBallEvent);
}

export interface SaveCommentaryResult {
  matchId: string;
  seq: number;
  commentary: string;
  commentaryAt: string;
  outboxEventId: string;
  streamEvent: CommentaryStreamEvent;
}

/**
 * Persists commentary atomically ONLY if the ball exists and does not already
 * have commentary (`WHERE id = ? AND commentary IS NULL`), preventing duplicate
 * commentary writes and rejecting unpersisted balls.
 * Emits a non-ball OutboxEvent (`COMMENTARY_UPDATED`, `seq: null`) in the same
 * transaction so commentary never interferes with ball sequence numbers or replay.
 */
export async function saveBallCommentary(
  prisma: PrismaClient,
  input: { ballId: string; commentary: string },
): Promise<SaveCommentaryResult | null> {
  const cleaned = input.commentary.trim();
  if (cleaned.length === 0) {
    throw new Error("Commentary text must be non-empty");
  }

  return prisma.$transaction(async (tx) => {
    const updatedRows = await tx.$queryRaw<
      Array<{
        id: string;
        matchId: string;
        seq: number;
        commentary: string;
        commentaryAt: Date;
      }>
    >`
      UPDATE "Ball"
      SET "commentary" = ${cleaned}, "commentaryAt" = NOW()
      WHERE "id" = ${input.ballId} AND "commentary" IS NULL
      RETURNING "id", "matchId", "seq", "commentary", "commentaryAt"
    `;

    const row = updatedRows[0];
    if (!row) {
      return null;
    }

    const commentaryAtIso = row.commentaryAt.toISOString();
    const streamEvent: CommentaryStreamEvent = {
      type: "commentary",
      eventId: getCommentaryEventKey(row.matchId, row.seq),
      matchId: row.matchId,
      seq: row.seq,
      commentary: row.commentary,
      commentaryAt: commentaryAtIso,
    };

    const outbox = await tx.outboxEvent.create({
      data: {
        matchId: row.matchId,
        eventType: OUTBOX_EVENT_TYPES.COMMENTARY_UPDATED,
        aggregateId: row.id,
        seq: null,
        payload: streamEvent as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
      select: { id: true },
    });

    return {
      matchId: row.matchId,
      seq: row.seq,
      commentary: row.commentary,
      commentaryAt: commentaryAtIso,
      outboxEventId: outbox.id,
      streamEvent,
    };
  });
}
