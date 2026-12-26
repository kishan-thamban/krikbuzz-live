import { useRef, useState, type KeyboardEvent } from "react";
import type { BallEvent, Innings, InningsScore } from "@krikbuzz/shared";
import { computeInningsFigures } from "../lib/matchState.ts";
import { InningsSummaryCard } from "./InningsSummaryCard.tsx";

function formatExtrasDetail(extras: InningsScore["extras"]): string | null {
  const parts: string[] = [];
  if (extras.wideRuns > 0) parts.push(`wd ${extras.wideRuns}`);
  if (extras.noBallRuns > 0) parts.push(`nb ${extras.noBallRuns}`);
  if (extras.byeRuns > 0) parts.push(`b ${extras.byeRuns}`);
  if (extras.legByeRuns > 0) parts.push(`lb ${extras.legByeRuns}`);
  if (extras.penaltyRuns > 0) parts.push(`p ${extras.penaltyRuns}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

function formatDismissalShort(type: string | null): string {
  if (!type) return "out";
  return type.replace(/_/g, " ").toLowerCase();
}

export function MatchFigures({
  matchId,
  balls,
  cycle,
  innings,
  innings1Score,
  innings2Score,
  striker,
  nonStriker,
  matchCompleted,
  aiSummaryEnabled,
}: {
  matchId?: string;
  balls: readonly BallEvent[];
  cycle: number;
  innings: Innings;
  innings1Score?: InningsScore;
  innings2Score?: InningsScore;
  striker?: string;
  nonStriker?: string;
  matchCompleted?: boolean;
  aiSummaryEnabled?: boolean;
}) {
  const hasInnings2Balls = balls.some((b) => b.cycle === cycle && b.innings === 2);
  const [selectedInnings, setSelectedInnings] = useState<Innings | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const viewInnings: Innings =
    selectedInnings !== null && (selectedInnings === 1 || hasInnings2Balls)
      ? selectedInnings
      : innings;

  const { batters, bowlers } = computeInningsFigures(balls, cycle, viewInnings);
  const activeExtras =
    viewInnings === 1 ? innings1Score?.extras : innings2Score?.extras;
  const extrasDetail = activeExtras ? formatExtrasDetail(activeExtras) : null;

  if (batters.length === 0 && bowlers.length === 0) {
    return null;
  }

  // Strictly derived 3-highlight innings summary (no fabricated stats).
  const topBatter = batters.reduce<(typeof batters)[number] | null>(
    (best, curr) => {
      if (!best) return curr;
      if (curr.runs !== best.runs) return curr.runs > best.runs ? curr : best;
      return curr.balls < best.balls ? curr : best;
    },
    null,
  );
  const bestBowler = bowlers.reduce<(typeof bowlers)[number] | null>(
    (best, curr) => {
      if (!best) return curr;
      if (curr.wickets !== best.wickets) return curr.wickets > best.wickets ? curr : best;
      if (curr.runs !== best.runs) return curr.runs < best.runs ? curr : best;
      return curr.economy < best.economy ? curr : best;
    },
    null,
  );
  const totalFours = batters.reduce((sum, b) => sum + b.fours, 0);
  const totalSixes = batters.reduce((sum, b) => sum + b.sixes, 0);
  const totalBoundaries = totalFours + totalSixes;

  const handleInningsTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const tabs: readonly Innings[] = [1, 2];
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = tabs[nextIdx];
    if (target) {
      setSelectedInnings(target);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <section aria-label="Batting and bowling figures" className="space-y-3">
      {hasInnings2Balls && (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-text-secondary">
            Innings Figures
          </h2>
          <div className="kb-pill-track" role="tablist" aria-label="Scorecard innings">
            {([1, 2] as const).map((inn, idx) => {
              const active = viewInnings === inn;
              return (
                <button
                  key={inn}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  id={`innings-tab-${inn}`}
                  type="button"
                  role="tab"
                  tabIndex={active ? 0 : -1}
                  aria-selected={active}
                  aria-controls={`innings-panel-${inn}`}
                  onClick={() => setSelectedInnings(inn)}
                  onKeyDown={(e) => handleInningsTabKeyDown(e, idx)}
                  className={`kb-pill-tab min-h-[36px] px-3 text-xs sm:min-h-[34px] ${
                    active ? "kb-pill-tab-active" : ""
                  }`}
                >
                  Inn {inn}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div
        id={`innings-panel-${viewInnings}`}
        role={hasInnings2Balls ? "tabpanel" : undefined}
        aria-labelledby={hasInnings2Balls ? `innings-tab-${viewInnings}` : undefined}
        className="space-y-4"
      >
        {/* Three-highlight innings summary strip */}
        <dl
          aria-label={`Innings ${viewInnings} highlights`}
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
        >
          <div className="kb-inset px-3.5 py-2.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
              Top Scorer
            </dt>
            <dd className="mt-1 flex items-baseline justify-between gap-2">
              <span className="truncate text-xs font-semibold text-text-primary">
                {topBatter ? topBatter.batter : "—"}
              </span>
              {topBatter && (
                <span className="shrink-0 font-mono text-xs font-bold text-accent tabular-nums">
                  {topBatter.runs} ({topBatter.balls})
                </span>
              )}
            </dd>
          </div>
          <div className="kb-inset px-3.5 py-2.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
              Best Bowler
            </dt>
            <dd className="mt-1 flex items-baseline justify-between gap-2">
              <span className="truncate text-xs font-semibold text-text-primary">
                {bestBowler ? bestBowler.bowler : "—"}
              </span>
              {bestBowler && (
                <span className="shrink-0 font-mono text-xs font-bold text-accent tabular-nums">
                  {bestBowler.wickets}/{bestBowler.runs} ({bestBowler.overs})
                </span>
              )}
            </dd>
          </div>
          <div className="kb-inset px-3.5 py-2.5">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
              Boundaries
            </dt>
            <dd className="mt-1 flex items-baseline justify-between gap-2">
              <span className="font-mono text-xs font-bold text-text-primary tabular-nums">
                {totalBoundaries}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-text-secondary tabular-nums">
                {totalFours}×4 · {totalSixes}×6
              </span>
            </dd>
          </div>
        </dl>

        <InningsSummaryCard
          matchId={matchId}
          cycle={cycle}
          innings={viewInnings}
          completed={
            (viewInnings === 1 && hasInnings2Balls) || Boolean(matchCompleted)
          }
          aiEnabled={aiSummaryEnabled}
        />

        <div className="grid gap-4 md:grid-cols-2">
        {/* Batting table */}
        <div className="kb-card overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-secondary">
              Batting · Innings {viewInnings}
            </span>
            <span className="font-mono text-[11px] text-text-muted tabular-nums">
              {batters.length} {batters.length === 1 ? "batter" : "batters"}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] uppercase tracking-[0.05em] text-text-muted">
                  <th className="sticky left-0 bg-surface px-4 py-2 font-medium">
                    Batter
                  </th>
                  <th className="px-2 py-2 text-right font-medium">R</th>
                  <th className="px-2 py-2 text-right font-medium">B</th>
                  <th className="px-2 py-2 text-right font-medium">4/6</th>
                  <th className="px-4 py-2 text-right font-medium">SR</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70">
                {batters.map((b) => {
                  const isActiveInnings = viewInnings === innings;
                  const isStriker = isActiveInnings && !b.dismissed && b.batter === striker;
                  const isNonStriker =
                    isActiveInnings && !b.dismissed && b.batter === nonStriker;
                  return (
                    <tr
                      key={b.batter}
                      className="transition hover:bg-surface-elevated/70"
                    >
                      <td className="sticky left-0 max-w-[160px] truncate bg-surface px-4 py-2.5 font-medium text-text-primary">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate">{b.batter}</span>
                          {isStriker && (
                            <span
                              className="text-accent"
                              title="On strike"
                              aria-label="On strike"
                            >
                              *
                            </span>
                          )}
                          {isNonStriker && (
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text-muted" aria-hidden="true" />
                          )}
                        </span>
                        {b.dismissed && (
                          <span className="block truncate text-[11px] font-normal text-danger">
                            {formatDismissalShort(b.dismissalType)}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono font-bold text-text-primary tabular-nums">
                        {b.runs}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                        {b.balls}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                        {b.fours}/{b.sixes}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                        {b.strikeRate.toFixed(1)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {activeExtras && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-canvas-subtle/50 px-4 py-2 text-xs">
              <span className="text-text-secondary">
                Extras{extrasDetail ? ` (${extrasDetail})` : ""}
              </span>
              <span className="font-mono font-semibold text-text-primary tabular-nums">
                {activeExtras.total}
              </span>
            </div>
          )}
        </div>

        {/* Bowling table */}
        <div className="kb-card overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-secondary">
              Bowling · Innings {viewInnings}
            </span>
            <span className="font-mono text-[11px] text-text-muted tabular-nums">
              {bowlers.length} {bowlers.length === 1 ? "bowler" : "bowlers"}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] uppercase tracking-[0.05em] text-text-muted">
                  <th className="sticky left-0 bg-surface px-4 py-2 font-medium">
                    Bowler
                  </th>
                  <th className="px-2 py-2 text-right font-medium">O</th>
                  <th className="px-2 py-2 text-right font-medium">R</th>
                  <th className="px-2 py-2 text-right font-medium">W</th>
                  <th className="px-4 py-2 text-right font-medium">Econ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70">
                {bowlers.map((bw) => (
                  <tr
                    key={bw.bowler}
                    className="transition hover:bg-surface-elevated/70"
                  >
                    <td className="sticky left-0 max-w-[160px] truncate bg-surface px-4 py-2.5 font-medium text-text-primary">
                      {bw.bowler}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                      {bw.overs}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                      {bw.runs}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono font-bold text-accent tabular-nums">
                      {bw.wickets}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                      {bw.economy.toFixed(1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      </div>
    </section>
  );
}
