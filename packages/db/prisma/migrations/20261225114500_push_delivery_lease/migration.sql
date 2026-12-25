-- CreateEnum
CREATE TYPE "PushDeliveryStatus" AS ENUM ('PROCESSING', 'SENT', 'FAILED');

-- AlterTable: add bounded recoverable lease fields to PushDelivery.
-- Existing rows (if any) represent completed deliveries, so backfill status = 'SENT'.
ALTER TABLE "PushDelivery"
  ADD COLUMN "status" "PushDeliveryStatus" NOT NULL DEFAULT 'SENT',
  ADD COLUMN "leaseOwner" TEXT,
  ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "sentAt" DROP NOT NULL,
  ALTER COLUMN "sentAt" DROP DEFAULT;

ALTER TABLE "PushDelivery"
  ALTER COLUMN "status" SET DEFAULT 'PROCESSING';

-- CreateIndex
CREATE INDEX "PushDelivery_status_leaseExpiresAt_idx" ON "PushDelivery"("status", "leaseExpiresAt");
