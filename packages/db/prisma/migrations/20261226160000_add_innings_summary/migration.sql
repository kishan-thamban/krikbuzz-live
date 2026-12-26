-- CreateTable
CREATE TABLE "InningsSummary" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "innings" INTEGER NOT NULL,
    "summary" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'ai',
    "model" TEXT,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InningsSummary_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "InningsSummary_cycle_positive" CHECK ("cycle" >= 1),
    CONSTRAINT "InningsSummary_innings_valid" CHECK ("innings" IN (1, 2))
);

-- CreateIndex
CREATE UNIQUE INDEX "InningsSummary_matchId_cycle_innings_key" ON "InningsSummary"("matchId", "cycle", "innings");

-- CreateIndex
CREATE INDEX "InningsSummary_matchId_generatedAt_idx" ON "InningsSummary"("matchId", "generatedAt");

-- AddForeignKey
ALTER TABLE "InningsSummary" ADD CONSTRAINT "InningsSummary_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
