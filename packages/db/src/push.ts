import { randomUUID } from "node:crypto";
import type { PrismaClient } from "./generated/prisma/client.js";

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  matchId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: Date;
  updatedAt: Date;
}

export class PushSubscriptionLimitError extends Error {
  constructor(limit: number) {
    super(`Maximum of ${limit} push subscriptions per match reached`);
    this.name = "PushSubscriptionLimitError";
  }
}

export const MAX_PUSH_SUBSCRIPTIONS_PER_USER_MATCH = 5;

/**
 * Persists or updates a Web Push subscription for `(matchId, endpoint)`.
 * Returns `created: true` on insert and `created: false` on idempotent update
 * so duplicate subscribe calls never create duplicate rows or duplicate pushes.
 */
export async function upsertPushSubscription(
  prisma: PrismaClient,
  input: {
    userId: string;
    matchId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    maxPerUserMatch?: number;
  },
): Promise<{ subscription: PushSubscriptionRecord; created: boolean }> {
  const maxPerUserMatch =
    input.maxPerUserMatch ?? MAX_PUSH_SUBSCRIPTIONS_PER_USER_MATCH;

  return prisma.$transaction(async (tx) => {
    const existing = await tx.pushSubscription.findUnique({
      where: {
        matchId_endpoint: {
          matchId: input.matchId,
          endpoint: input.endpoint,
        },
      },
    });

    if (existing) {
      if (existing.userId !== input.userId) {
        const userCount = await tx.pushSubscription.count({
          where: {
            userId: input.userId,
            matchId: input.matchId,
          },
        });
        if (userCount >= maxPerUserMatch) {
          throw new PushSubscriptionLimitError(maxPerUserMatch);
        }
      }
      const updated = await tx.pushSubscription.update({
        where: { id: existing.id },
        data: {
          userId: input.userId,
          p256dh: input.p256dh,
          auth: input.auth,
        },
      });
      return { subscription: updated, created: false };
    }

    const userCount = await tx.pushSubscription.count({
      where: {
        userId: input.userId,
        matchId: input.matchId,
      },
    });
    if (userCount >= maxPerUserMatch) {
      throw new PushSubscriptionLimitError(maxPerUserMatch);
    }

    const created = await tx.pushSubscription.create({
      data: {
        userId: input.userId,
        matchId: input.matchId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
      },
    });
    return { subscription: created, created: true };
  });
}

/**
 * Removes a push subscription strictly owned by `userId`.
 * A user cannot delete another user's subscription even if they guess the endpoint.
 */
export async function deletePushSubscription(
  prisma: PrismaClient,
  input: { userId: string; matchId: string; endpoint: string },
): Promise<number> {
  const result = await prisma.pushSubscription.deleteMany({
    where: {
      userId: input.userId,
      matchId: input.matchId,
      endpoint: input.endpoint,
    },
  });
  return result.count;
}

export async function deletePushSubscriptionById(
  prisma: PrismaClient,
  subscriptionId: string,
): Promise<number> {
  const result = await prisma.pushSubscription.deleteMany({
    where: { id: subscriptionId },
  });
  return result.count;
}

export async function listUserMatchPushSubscriptions(
  prisma: PrismaClient,
  input: { userId: string; matchId: string },
): Promise<Array<{ id: string; endpoint: string }>> {
  return prisma.pushSubscription.findMany({
    where: {
      userId: input.userId,
      matchId: input.matchId,
    },
    select: {
      id: true,
      endpoint: true,
    },
    orderBy: { createdAt: "asc" },
  });
}

export async function listMatchPushSubscriptions(
  prisma: PrismaClient,
  matchId: string,
): Promise<PushSubscriptionRecord[]> {
  return prisma.pushSubscription.findMany({
    where: { matchId },
    orderBy: { createdAt: "asc" },
  });
}

export const DEFAULT_PUSH_DELIVERY_LEASE_SECONDS = 30;

/**
 * Atomically claims delivery of a wicket event `(matchId, seq)` to a specific
 * `subscriptionId` with a bounded recoverable lease BEFORE calling the push
 * service.
 * - Newly inserted rows start as `PROCESSING` owned by `workerId`.
 * - Concurrent workers hitting an active `PROCESSING` lease return `false`.
 * - Already `SENT` or permanently `FAILED` rows return `false` (deduplication).
 * - Abandoned `PROCESSING` rows whose `leaseExpiresAt < NOW()` are atomically
 *   reclaimed so a worker crash after claiming cannot permanently suppress alerts.
 */
export async function claimWicketPushDelivery(
  prisma: PrismaClient,
  input: {
    matchId: string;
    seq: number;
    subscriptionId: string;
    workerId: string;
    leaseSeconds?: number;
  },
): Promise<boolean> {
  const id = randomUUID();
  const leaseSeconds = Math.max(
    1,
    Math.floor(input.leaseSeconds ?? DEFAULT_PUSH_DELIVERY_LEASE_SECONDS),
  );
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "PushDelivery" (
      "id", "matchId", "seq", "subscriptionId",
      "status", "leaseOwner", "leaseExpiresAt", "sentAt",
      "createdAt", "updatedAt"
    )
    VALUES (
      ${id}, ${input.matchId}, ${input.seq}, ${input.subscriptionId},
      'PROCESSING'::"PushDeliveryStatus",
      ${input.workerId},
      NOW() + make_interval(secs => ${leaseSeconds}),
      NULL,
      NOW(),
      NOW()
    )
    ON CONFLICT ("matchId", "seq", "subscriptionId") DO UPDATE
      SET
        "status" = 'PROCESSING'::"PushDeliveryStatus",
        "leaseOwner" = EXCLUDED."leaseOwner",
        "leaseExpiresAt" = EXCLUDED."leaseExpiresAt",
        "updatedAt" = NOW()
      WHERE "PushDelivery"."status" = 'PROCESSING'::"PushDeliveryStatus"
        AND "PushDelivery"."leaseExpiresAt" < NOW()
    RETURNING "id"
  `;
  return rows.length === 1;
}

/**
 * Fenced completion marking a claimed delivery as `SENT`.
 * Returns `false` if this worker no longer owns the active `PROCESSING` lease.
 */
export async function markWicketPushDeliverySent(
  prisma: PrismaClient,
  input: {
    matchId: string;
    seq: number;
    subscriptionId: string;
    workerId: string;
  },
): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE "PushDelivery"
    SET
      "status" = 'SENT'::"PushDeliveryStatus",
      "sentAt" = NOW(),
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "updatedAt" = NOW()
    WHERE "matchId" = ${input.matchId}
      AND "seq" = ${input.seq}
      AND "subscriptionId" = ${input.subscriptionId}
      AND "status" = 'PROCESSING'::"PushDeliveryStatus"
      AND "leaseOwner" = ${input.workerId}
  `;
  return updated === 1;
}

/**
 * Fenced terminal failure marking a claimed delivery as `FAILED` for permanent
 * per-subscription errors (e.g., HTTP 400 / 413) so it is not retried forever.
 */
export async function markWicketPushDeliveryFailed(
  prisma: PrismaClient,
  input: {
    matchId: string;
    seq: number;
    subscriptionId: string;
    workerId: string;
  },
): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE "PushDelivery"
    SET
      "status" = 'FAILED'::"PushDeliveryStatus",
      "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL,
      "updatedAt" = NOW()
    WHERE "matchId" = ${input.matchId}
      AND "seq" = ${input.seq}
      AND "subscriptionId" = ${input.subscriptionId}
      AND "status" = 'PROCESSING'::"PushDeliveryStatus"
      AND "leaseOwner" = ${input.workerId}
  `;
  return updated === 1;
}

/**
 * Fenced release deleting a `PROCESSING` claim ONLY if still owned by `workerId`,
 * allowing retries after transient send failures without affecting newer claims
 * or already `SENT` deliveries.
 */
export async function releaseWicketPushDelivery(
  prisma: PrismaClient,
  input: {
    matchId: string;
    seq: number;
    subscriptionId: string;
    workerId: string;
  },
): Promise<boolean> {
  const deleted = await prisma.$executeRaw`
    DELETE FROM "PushDelivery"
    WHERE "matchId" = ${input.matchId}
      AND "seq" = ${input.seq}
      AND "subscriptionId" = ${input.subscriptionId}
      AND "status" = 'PROCESSING'::"PushDeliveryStatus"
      AND "leaseOwner" = ${input.workerId}
  `;
  return deleted === 1;
}
