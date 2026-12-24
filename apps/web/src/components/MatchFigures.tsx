import { useState } from "react";
import type { BallEvent, Innings, InningsScore } from "@krikbuzz/shared";
import { computeInningsFigures } from "../lib/matchState.ts";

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
  balls,
  cycle,
  innings,
  innings1Score,
  innings2Score,
  striker,
  nonStriker,
}: {
  balls: readonly BallEvent[];
  cycle: number;
  innings: Innings;
  innings1Score?: InningsScore;
  innings2Score?: InningsScore;
  striker?: string;
  nonStriker?: string;
}) {
  const hasInnings2Balls = balls.some((b) => b.cycle === cycle && b.innings === 2);
  const [selectedInnings, setSelectedInnings] = useState<Innings | null>(null);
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

  return (
    <section aria-label="Batting and bowling figures" className="space-y-3">
      {hasInnings2Balls && (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-text-secondary">
            Innings Figures
          </h2>
          <div className="kb-pill-track" role="tablist" aria-label="Scorecard innings">
            {([1, 2] as const).map((inn) => (
              <button
                key={inn}
                type="button"
                role="tab"
                aria-selected={viewInnings === inn}
                onClick={() => setSelectedInnings(inn)}
                className={`kb-pill-tab min-h-[36px] px-3 text-xs sm:min-h-[34px] ${
                  viewInnings === inn ? "kb-pill-tab-active" : ""
                }`}
              >
                Inn {inn}
              </button>
            ))}
          </div>
        </div>
      )}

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
    </section>
  );
}
