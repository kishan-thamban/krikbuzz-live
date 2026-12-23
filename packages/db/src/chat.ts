import {
  getChatEventKey,
  OUTBOX_EVENT_TYPES,
  type ChatStreamEvent,
} from "@krikbuzz/shared";
import {
  ModerationStatus,
  OutboxStatus,
  type Prisma,
  type PrismaClient,
} from "./generated/prisma/client.js";

export interface ChatMessageView {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
}

export interface CreateApprovedChatResult {
  message: ChatMessageView;
  outboxEventId: string;
  streamEvent: ChatStreamEvent;
}

/**
 * Persists an already-moderated APPROVED chat message and its corresponding
 * non-ball OutboxEvent (`CHAT_APPROVED`, `seq: null`) in a single transaction.
 * Rejected or unmoderated messages must NEVER call this helper.
 */
export async function createApprovedChatMessage(
  prisma: PrismaClient,
  input: {
    matchId: string;
    userId: string;
    userName: string;
    text: string;
  },
): Promise<CreateApprovedChatResult> {
  return prisma.$transaction(async (tx) => {
    const created = await tx.chatMessage.create({
      data: {
        matchId: input.matchId,
        userId: input.userId,
        text: input.text,
        moderation: ModerationStatus.APPROVED,
      },
    });

    const message: ChatMessageView = {
      id: created.id,
      matchId: created.matchId,
      userId: created.userId,
      userName: input.userName,
      text: created.text,
      createdAt: created.createdAt.toISOString(),
    };

    const streamEvent: ChatStreamEvent = {
      type: "chat",
      eventId: getChatEventKey(created.id),
      ...message,
    };

    const outboxEvent = await tx.outboxEvent.create({
      data: {
        matchId: input.matchId,
        eventType: OUTBOX_EVENT_TYPES.CHAT_APPROVED,
        aggregateId: created.id,
        seq: null,
        payload: streamEvent as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
      select: { id: true },
    });

    return {
      message,
      outboxEventId: outboxEvent.id,
      streamEvent,
    };
  });
}

/**
 * Marks a fast-path published chat OutboxEvent as PUBLISHED only if no relay
 * worker has claimed it yet. Leaves leased/failed rows untouched.
 */
export async function markOutboxPublishedIfPending(
  prisma: PrismaClient,
  outboxEventId: string,
): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET
      "status" = 'PUBLISHED',
      "publishedAt" = NOW(),
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "lastError" = NULL
    WHERE "id" = ${outboxEventId}
      AND "status" = 'PENDING'
  `;
  return updated === 1;
}

/**
 * Returns the most recent APPROVED chat messages for a match in stable
 * chronological order (oldest -> newest). Never returns unapproved or rejected
 * messages or sensitive user fields.
 */
export async function listApprovedChatMessages(
  prisma: PrismaClient,
  matchId: string,
  limit = 50,
): Promise<ChatMessageView[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const rows = await prisma.chatMessage.findMany({
    where: {
      matchId,
      moderation: ModerationStatus.APPROVED,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: safeLimit,
    select: {
      id: true,
      matchId: true,
      userId: true,
      text: true,
      createdAt: true,
      user: {
        select: { name: true },
      },
    },
  });

  return rows.reverse().map((row) => ({
    id: row.id,
    matchId: row.matchId,
    userId: row.userId,
    userName: row.user.name,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
  }));
}
