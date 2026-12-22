-- CreateEnum
CREATE TYPE "DismissalType" AS ENUM ('BOWLED', 'CAUGHT', 'LBW', 'RUN_OUT', 'STUMPED', 'HIT_WICKET', 'OBSTRUCTING_THE_FIELD', 'HIT_BALL_TWICE', 'RETIRED_OUT');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED');

-- DropIndex
DROP INDEX "Prediction_userId_matchId_innings_over_key";

-- AlterTable
ALTER TABLE "Ball" ADD COLUMN     "byeRuns" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "commentary" TEXT,
ADD COLUMN     "commentaryAt" TIMESTAMP(3),
ADD COLUMN     "cycle" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "dismissalType" "DismissalType",
ADD COLUMN     "dismissedBatter" TEXT,
ADD COLUMN     "legByeRuns" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "noBallRuns" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "penaltyRuns" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "wideRuns" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "extras" DROP DEFAULT;

-- AlterTable
ALTER TABLE "ChatMessage" ADD COLUMN     "moderationReason" TEXT;

-- AlterTable
ALTER TABLE "Match" ADD COLUMN     "cycle" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "nextSeq" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "oversLimit" INTEGER NOT NULL DEFAULT 20;

-- AlterTable
ALTER TABLE "Prediction" ADD COLUMN     "actualBucket" "PredictionBucket",
ADD COLUMN     "actualRuns" INTEGER,
ADD COLUMN     "cycle" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "settledAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "seq" INTEGER,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OutboxEvent_status_availableAt_createdAt_idx" ON "OutboxEvent"("status", "availableAt", "createdAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_leaseExpiresAt_idx" ON "OutboxEvent"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_matchId_seq_status_idx" ON "OutboxEvent"("matchId", "seq", "status");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEvent_matchId_eventType_seq_key" ON "OutboxEvent"("matchId", "eventType", "seq");

-- CreateIndex
CREATE INDEX "Ball_matchId_cycle_innings_seq_idx" ON "Ball"("matchId", "cycle", "innings", "seq");

-- CreateIndex
CREATE INDEX "Ball_matchId_cycle_innings_over_idx" ON "Ball"("matchId", "cycle", "innings", "over");

-- CreateIndex
CREATE INDEX "ChatMessage_matchId_moderation_createdAt_idx" ON "ChatMessage"("matchId", "moderation", "createdAt");

-- CreateIndex
CREATE INDEX "Prediction_matchId_cycle_innings_over_idx" ON "Prediction"("matchId", "cycle", "innings", "over");

-- CreateIndex
CREATE INDEX "Prediction_matchId_userId_idx" ON "Prediction"("matchId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Prediction_userId_matchId_cycle_innings_over_key" ON "Prediction"("userId", "matchId", "cycle", "innings", "over");

-- AddForeignKey
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill Match.nextSeq safely if any Ball rows already exist
UPDATE "Match" m
SET "nextSeq" = COALESCE(
  (SELECT MAX(b."seq") FROM "Ball" b WHERE b."matchId" = m."id"),
  0
) + 1;

-- SQL CHECK constraints: Match
ALTER TABLE "Match"
  ADD CONSTRAINT "Match_oversLimit_positive" CHECK ("oversLimit" >= 1),
  ADD CONSTRAINT "Match_nextSeq_positive" CHECK ("nextSeq" >= 1),
  ADD CONSTRAINT "Match_cycle_positive" CHECK ("cycle" >= 1);

-- SQL CHECK constraints: Ball numbering, extras, legality, and dismissal consistency
ALTER TABLE "Ball"
  ADD CONSTRAINT "Ball_seq_positive" CHECK ("seq" >= 1),
  ADD CONSTRAINT "Ball_cycle_positive" CHECK ("cycle" >= 1),
  ADD CONSTRAINT "Ball_innings_valid" CHECK ("innings" IN (1, 2)),
  ADD CONSTRAINT "Ball_over_nonnegative" CHECK ("over" >= 0),
  ADD CONSTRAINT "Ball_ball_positive" CHECK ("ball" >= 1),
  ADD CONSTRAINT "Ball_runs_nonnegative" CHECK ("runs" >= 0),
  ADD CONSTRAINT "Ball_wideRuns_nonnegative" CHECK ("wideRuns" >= 0),
  ADD CONSTRAINT "Ball_noBallRuns_nonnegative" CHECK ("noBallRuns" >= 0),
  ADD CONSTRAINT "Ball_byeRuns_nonnegative" CHECK ("byeRuns" >= 0),
  ADD CONSTRAINT "Ball_legByeRuns_nonnegative" CHECK ("legByeRuns" >= 0),
  ADD CONSTRAINT "Ball_penaltyRuns_nonnegative" CHECK ("penaltyRuns" >= 0),
  ADD CONSTRAINT "Ball_extras_sum" CHECK ("extras" = "wideRuns" + "noBallRuns" + "byeRuns" + "legByeRuns" + "penaltyRuns"),
  ADD CONSTRAINT "Ball_totalRuns_sum" CHECK ("totalRuns" = "runs" + "extras"),
  ADD CONSTRAINT "Ball_no_wide_and_noball" CHECK ("wideRuns" = 0 OR "noBallRuns" = 0),
  ADD CONSTRAINT "Ball_wide_exclusive" CHECK ("wideRuns" = 0 OR ("runs" = 0 AND "byeRuns" = 0 AND "legByeRuns" = 0)),
  ADD CONSTRAINT "Ball_no_bye_and_legbye" CHECK ("byeRuns" = 0 OR "legByeRuns" = 0),
  ADD CONSTRAINT "Ball_no_bat_and_bye_or_legbye" CHECK (("byeRuns" = 0 OR "runs" = 0) AND ("legByeRuns" = 0 OR "runs" = 0)),
  ADD CONSTRAINT "Ball_legalBall_consistency" CHECK (("wideRuns" = 0 AND "noBallRuns" = 0) = "legalBall"),
  ADD CONSTRAINT "Ball_wicket_dismissal_consistency" CHECK (
    ("wicket" = false AND "dismissalType" IS NULL AND "dismissedBatter" IS NULL)
    OR ("wicket" = true AND "dismissalType" IS NOT NULL AND "dismissedBatter" IS NOT NULL)
  ),
  ADD CONSTRAINT "Ball_dismissedBatter_nonempty" CHECK ("dismissedBatter" IS NULL OR length(btrim("dismissedBatter")) > 0);

-- SQL CHECK constraints: Prediction
ALTER TABLE "Prediction"
  ADD CONSTRAINT "Prediction_cycle_positive" CHECK ("cycle" >= 1),
  ADD CONSTRAINT "Prediction_innings_valid" CHECK ("innings" IN (1, 2)),
  ADD CONSTRAINT "Prediction_over_nonnegative" CHECK ("over" >= 0),
  ADD CONSTRAINT "Prediction_points_nonnegative" CHECK ("points" >= 0),
  ADD CONSTRAINT "Prediction_actualRuns_nonnegative" CHECK ("actualRuns" IS NULL OR "actualRuns" >= 0);

-- SQL CHECK constraints: OutboxEvent
ALTER TABLE "OutboxEvent"
  ADD CONSTRAINT "OutboxEvent_attempts_nonnegative" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "OutboxEvent_seq_positive" CHECK ("seq" IS NULL OR "seq" >= 1),
  ADD CONSTRAINT "OutboxEvent_processing_lease_required" CHECK (
    "status" <> 'PROCESSING' OR ("leaseOwner" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
  );
