import { randomUUID } from "node:crypto";
import {
  formatOvers,
  inningsSummaryContentSchema,
  type InningsHistoryEntry,
  type InningsSummaryContent,
} from "@krikbuzz/shared";
import type { PrismaClient } from "./generated/prisma/client.js";

export interface SavedInningsSummaryRecord {
  id: string;
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  summary: InningsSummaryContent;
  source: "ai";
  model: string | null;
  generatedAt: Date;
}

export async function getSavedInningsSummary(
  prisma: PrismaClient,
  input: { matchId: string; cycle: number; innings: 1 | 2 },
): Promise<SavedInningsSummaryRecord | null> {
  const row = await prisma.inningsSummary.findUnique({
    where: {
      matchId_cycle_innings: {
        matchId: input.matchId,
        cycle: input.cycle,
        innings: input.innings,
      },
    },
  });
  if (!row) return null;

  const parsed = inningsSummaryContentSchema.safeParse(row.summary);
  if (!parsed.success) return null;

  return {
    id: row.id,
    matchId: row.matchId,
    cycle: row.cycle,
    innings: row.innings === 2 ? 2 : 1,
    summary: parsed.data,
    source: "ai",
    model: row.model,
    generatedAt: row.generatedAt,
  };
}

/**
 * Transactionally inserts an AI innings summary ONLY if no record exists yet
 * for `(matchId, cycle, innings)`. Never overwrites an existing valid AI summary.
 * On concurrent conflict, re-reads and returns the persisted authoritative record.
 */
export async function saveInningsSummaryIfAbsent(
  prisma: PrismaClient,
  input: {
    matchId: string;
    cycle: number;
    innings: 1 | 2;
    summary: InningsSummaryContent;
    model?: string | null;
    generatedAt?: Date;
  },
): Promise<{ record: SavedInningsSummaryRecord; created: boolean }> {
  const id = randomUUID();
  const generatedAt = input.generatedAt ?? new Date();
  const summaryJson = JSON.stringify(input.summary);

  return prisma.$transaction(async (tx) => {
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "InningsSummary" (
        "id", "matchId", "cycle", "innings",
        "summary", "source", "model", "generatedAt",
        "createdAt", "updatedAt"
      )
      VALUES (
        ${id},
        ${input.matchId},
        ${input.cycle},
        ${input.innings},
        ${summaryJson}::jsonb,
        'ai',
        ${input.model ?? null},
        ${generatedAt},
        NOW(),
        NOW()
      )
      ON CONFLICT ("matchId", "cycle", "innings") DO NOTHING
      RETURNING "id"
    `;

    const existing = await tx.inningsSummary.findUnique({
      where: {
        matchId_cycle_innings: {
          matchId: input.matchId,
          cycle: input.cycle,
          innings: input.innings,
        },
      },
    });
    if (!existing) {
      throw new Error(
        `Failed to load persisted InningsSummary for ${input.matchId}:${input.cycle}:${input.innings}`,
      );
    }

    const parsed = inningsSummaryContentSchema.parse(existing.summary);
    return {
      created: inserted.length === 1,
      record: {
        id: existing.id,
        matchId: existing.matchId,
        cycle: existing.cycle,
        innings: existing.innings === 2 ? 2 : 1,
        summary: parsed,
        source: "ai",
        model: existing.model,
        generatedAt: existing.generatedAt,
      },
    };
  });
}

interface AggregatedHistoryRow {
  cycle: number;
  innings: number;
  deliveries: bigint | number;
  runs: bigint | number;
  wickets: bigint | number;
  legal_balls: bigint | number;
  batting_team: string | null;
  bowling_team: string | null;
  summary_id: string | null;
  summary_source: string | null;
  summary_generated_at: Date | null;
}

/**
 * Lists completed and active innings history for a match, ordered newest first
 * (`cycle DESC, innings DESC`). Includes both ball-derived innings and any
 * previously saved AI summaries (even if historical balls were pruned later).
 */
export async function listMatchInningsHistory(
  prisma: PrismaClient,
  matchId: string,
  options: { limit?: number } = {},
): Promise<{
  matchId: string;
  activeCycle: number;
  entries: InningsHistoryEntry[];
} | null> {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: { id: true, cycle: true, oversLimit: true, status: true },
  });
  if (!match) return null;

  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 40)));
  const maxLegalBalls = match.oversLimit * 6;

  // Determine active cycle innings-1 completion via whether innings-2 balls exist
  // or match is completed. Historical cycles (< match.cycle) are always completed.
  const rows = await prisma.$queryRaw<AggregatedHistoryRow[]>`
    WITH ball_agg AS (
      SELECT
        b."cycle",
        b."innings",
        COUNT(*)::bigint AS deliveries,
        COALESCE(SUM(b."totalRuns"), 0)::bigint AS runs,
        COALESCE(SUM(CASE WHEN b."wicket" THEN 1 ELSE 0 END), 0)::bigint AS wickets,
        COALESCE(SUM(CASE WHEN b."legalBall" THEN 1 ELSE 0 END), 0)::bigint AS legal_balls,
        MIN(b."battingTeam") AS batting_team,
        MIN(b."bowlingTeam") AS bowling_team
      FROM "Ball" b
      WHERE b."matchId" = ${match.id}
      GROUP BY b."cycle", b."innings"
    )
    SELECT
      COALESCE(ba."cycle", s."cycle") AS cycle,
      COALESCE(ba."innings", s."innings") AS innings,
      COALESCE(ba.deliveries, 0)::bigint AS deliveries,
      COALESCE(ba.runs, 0)::bigint AS runs,
      COALESCE(ba.wickets, 0)::bigint AS wickets,
      COALESCE(ba.legal_balls, 0)::bigint AS legal_balls,
      ba.batting_team,
      ba.bowling_team,
      s."id" AS summary_id,
      s."source" AS summary_source,
      s."generatedAt" AS summary_generated_at
    FROM ball_agg ba
    FULL OUTER JOIN "InningsSummary" s
      ON s."matchId" = ${match.id}
      AND s."cycle" = ba."cycle"
      AND s."innings" = ba."innings"
    WHERE ba."cycle" IS NOT NULL OR s."matchId" = ${match.id}
    ORDER BY COALESCE(ba."cycle", s."cycle") DESC, COALESCE(ba."innings", s."innings") DESC
    LIMIT ${limit}
  `;

  const hasActiveInn2 = rows.some((r) => Number(r.cycle) === match.cycle && Number(r.innings) === 2);
  const activeInn1ScoreRow = rows.find(
    (r) => Number(r.cycle) === match.cycle && Number(r.innings) === 1,
  );
  const activeTarget = activeInn1ScoreRow ? Number(activeInn1ScoreRow.runs) + 1 : null;

  const entries: InningsHistoryEntry[] = rows.map((row) => {
    const cycle = Number(row.cycle);
    const innings: 1 | 2 = Number(row.innings) === 2 ? 2 : 1;
    const deliveries = Number(row.deliveries);
    const runs = Number(row.runs);
    const wickets = Number(row.wickets);
    const legalBalls = Number(row.legal_balls);
    const hasSummary = Boolean(row.summary_id);

    const exhausted =
      wickets >= 10 ||
      legalBalls >= maxLegalBalls ||
      (innings === 2 && activeTarget !== null && runs >= activeTarget);

    const completed =
      hasSummary ||
      cycle < match.cycle ||
      match.status === "COMPLETED" ||
      (innings === 1 ? hasActiveInn2 || exhausted : exhausted);

    const status: InningsHistoryEntry["status"] = completed
      ? hasSummary
        ? "completed_with_summary"
        : "completed_no_summary"
      : "in_progress";

    return {
      matchId: match.id,
      cycle,
      innings,
      battingTeam: row.batting_team,
      bowlingTeam: row.bowling_team,
      deliveries,
      runs,
      wickets,
      legalBalls,
      overs: formatOvers(legalBalls),
      completed,
      status,
      hasSummary,
      summarySource: hasSummary ? "ai" : null,
      generatedAt: row.summary_generated_at ? row.summary_generated_at.toISOString() : null,
    };
  });

  return {
    matchId: match.id,
    activeCycle: match.cycle,
    entries,
  };
}
