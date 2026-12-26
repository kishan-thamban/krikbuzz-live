import { useEffect, useState } from "react";
import { ArrowLeft, History, Loader2, RefreshCw, Sparkles } from "lucide-react";
import type {
  Innings,
  InningsHistoryEntry,
  InningsSummaryResponse,
} from "@krikbuzz/shared";
import { api } from "../lib/api.ts";

interface HistorySelection {
  cycle: number;
  innings: Innings;
}

interface DetailState {
  key: string;
  data: InningsSummaryResponse | null;
  failed: boolean;
}

function formatDismissal(type: string | null): string {
  if (!type) return "out";
  return type.replace(/_/g, " ").toLowerCase();
}

/**
 * Responsive archive browser for completed innings across previous simulator
 * cycles and the current cycle. Strictly keyed on `(matchId, cycle, innings)`
 * so historical recaps and scorecards never bleed into or mimic live data.
 */
export function InningsHistoryPanel({
  matchId,
  activeCycle,
  currentInnings,
}: {
  matchId: string;
  activeCycle: number;
  currentInnings: Innings;
}) {
  const [entries, setEntries] = useState<InningsHistoryEntry[]>([]);
  const [historyLoadedKey, setHistoryLoadedKey] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [selected, setSelected] = useState<HistorySelection | null>(null);
  const [detailState, setDetailState] = useState<DetailState | null>(null);
  const [detailRetryTick, setDetailRetryTick] = useState(0);
  const [historyRetryTick, setHistoryRetryTick] = useState(0);

  const historyKey = `${matchId}:${activeCycle}:${currentInnings}:${historyRetryTick}`;
  const detailKey = selected
    ? `${matchId}:${selected.cycle}:${selected.innings}:${detailRetryTick}`
    : null;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    api
      .getInningsHistory(matchId, 20, controller.signal)
      .then((res) => {
        if (cancelled) return;
        setEntries(res.entries);
        setHistoryError(false);
        setHistoryLoadedKey(historyKey);
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setHistoryError(true);
        setHistoryLoadedKey(historyKey);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [matchId, historyKey]);

  useEffect(() => {
    if (!selected || !detailKey) return;
    const controller = new AbortController();
    let cancelled = false;
    api
      .getInningsSummary(matchId, selected.innings, selected.cycle, controller.signal)
      .then((res) => {
        if (cancelled) return;
        setDetailState({ key: detailKey, data: res, failed: false });
        if (res.status === "ready" && res.source === "ai") {
          setEntries((prev) =>
            prev.map((entry) =>
              entry.cycle === res.cycle && entry.innings === res.innings
                ? {
                    ...entry,
                    hasSummary: true,
                    summarySource: "ai",
                    status: "completed_with_summary",
                    generatedAt: res.generatedAt,
                  }
                : entry,
            ),
          );
        }
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setDetailState({ key: detailKey, data: null, failed: true });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [matchId, selected, detailKey]);

  const completedEntries = entries.filter((entry) => entry.completed);
  const currentDetail = detailKey && detailState?.key === detailKey ? detailState : null;
  const historyLoading = historyLoadedKey !== historyKey;

  // Hide archive card only when nothing completed exists yet and no error occurred.
  if (!historyLoading && !historyError && completedEntries.length === 0 && !selected) {
    return null;
  }

  return (
    <section
      aria-label="Innings history archive"
      className="kb-card overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-text-primary">
          <History className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
          <span>Innings History</span>
          <span className="kb-badge kb-badge-neutral px-2 py-0.5 text-[10px]">
            Archive
          </span>
        </div>
        {selected && (
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="inline-flex min-h-[32px] items-center gap-1 rounded-full border border-border-subtle bg-surface px-2.5 text-[11px] font-medium text-text-primary transition hover:border-border-strong"
          >
            <ArrowLeft className="h-3 w-3" aria-hidden="true" />
            Back to live innings
          </button>
        )}
      </div>

      <div className="space-y-3 p-4">
        {selected && (
          <div className="kb-inset space-y-3 border-ai/25 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-text-primary">
                Historical · Cycle {selected.cycle} · Innings {selected.innings}
              </div>
              <span className="kb-badge kb-badge-neutral px-2 py-0.5 text-[10px]">
                Not live
              </span>
            </div>

            {!currentDetail ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 text-xs text-text-secondary"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-ai" aria-hidden="true" />
                <span>Loading historical innings recap…</span>
              </div>
            ) : currentDetail.failed || !currentDetail.data ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#efd08e]">
                <span>Unable to load this historical innings summary right now.</span>
                <button
                  type="button"
                  onClick={() => setDetailRetryTick((n) => n + 1)}
                  className="kb-btn kb-btn-secondary min-h-[32px] px-2.5 text-[11px]"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  Retry
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {currentDetail.data.status === "ready" && currentDetail.data.summary ? (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-full bg-ai/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.05em] text-ai">
                        <Sparkles className="h-3 w-3" aria-hidden="true" />
                        AI-generated
                      </span>
                      {currentDetail.data.generatedAt && (
                        <span className="text-[11px] text-text-muted">
                          Saved {new Date(currentDetail.data.generatedAt).toLocaleString()}
                        </span>
                      )}
                    </div>
                    <div>
                      <h3 className="font-display text-sm font-semibold text-text-primary">
                        {currentDetail.data.summary.headline}
                      </h3>
                      <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                        {currentDetail.data.summary.overview}
                      </p>
                    </div>
                    <dl className="grid gap-2 sm:grid-cols-2">
                      <div className="rounded-lg border border-border-subtle bg-surface/60 px-3 py-2">
                        <dt className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                          Batting
                        </dt>
                        <dd className="mt-1 text-xs leading-relaxed text-text-secondary">
                          {currentDetail.data.summary.batting}
                        </dd>
                      </div>
                      <div className="rounded-lg border border-border-subtle bg-surface/60 px-3 py-2">
                        <dt className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                          Bowling
                        </dt>
                        <dd className="mt-1 text-xs leading-relaxed text-text-secondary">
                          {currentDetail.data.summary.bowling}
                        </dd>
                      </div>
                    </dl>
                    {currentDetail.data.summary.turningPoints && (
                      <div className="rounded-lg border border-border-subtle bg-surface/60 px-3 py-2">
                        <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                          Partnerships &amp; Turning Points
                        </p>
                        <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                          {currentDetail.data.summary.turningPoints}
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface/60 px-3 py-2 text-xs text-text-secondary">
                    <span>
                      {currentDetail.data.status === "insufficient_data"
                        ? "Historical deliveries are no longer stored for this innings."
                        : "AI recap unavailable right now — showing historical scorecard highlights."}
                    </span>
                    {currentDetail.data.status === "fallback" && (
                      <button
                        type="button"
                        onClick={() => setDetailRetryTick((n) => n + 1)}
                        className="kb-btn kb-btn-secondary min-h-[30px] px-2.5 text-[11px]"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        Retry AI recap
                      </button>
                    )}
                  </div>
                )}

                {currentDetail.data.scorecard && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border-subtle pt-2.5 text-xs">
                      <span className="font-semibold text-text-primary">
                        {currentDetail.data.scorecard.battingTeam} vs{" "}
                        {currentDetail.data.scorecard.bowlingTeam}
                      </span>
                      <span className="font-mono font-bold text-accent tabular-nums">
                        {currentDetail.data.scorecard.runs}/
                        {currentDetail.data.scorecard.wickets} (
                        {currentDetail.data.scorecard.overs} ov · RR{" "}
                        {currentDetail.data.scorecard.runRate.toFixed(2)})
                      </span>
                    </div>
                    {currentDetail.data.scorecard.chaseOutcome && (
                      <p className="text-xs font-medium text-text-secondary">
                        {currentDetail.data.scorecard.chaseOutcome}
                      </p>
                    )}

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="overflow-x-auto rounded-lg border border-border-subtle bg-surface">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-border-subtle text-[10px] uppercase tracking-[0.05em] text-text-muted">
                              <th className="px-3 py-1.5 font-medium">Batter</th>
                              <th className="px-2 py-1.5 text-right font-medium">R</th>
                              <th className="px-2 py-1.5 text-right font-medium">B</th>
                              <th className="px-3 py-1.5 text-right font-medium">4/6</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-subtle/70">
                            {currentDetail.data.scorecard.battingFigures.map((b) => (
                              <tr key={b.batter}>
                                <td className="px-3 py-1.5 text-text-primary">
                                  <span className="font-medium">{b.batter}</span>
                                  {b.dismissed && (
                                    <span className="block text-[10px] text-danger">
                                      {formatDismissal(b.dismissalType)}
                                    </span>
                                  )}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono font-semibold text-text-primary tabular-nums">
                                  {b.runs}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono text-text-secondary tabular-nums">
                                  {b.ballsFaced}
                                </td>
                                <td className="px-3 py-1.5 text-right font-mono text-text-secondary tabular-nums">
                                  {b.fours}/{b.sixes}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      <div className="overflow-x-auto rounded-lg border border-border-subtle bg-surface">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-border-subtle text-[10px] uppercase tracking-[0.05em] text-text-muted">
                              <th className="px-3 py-1.5 font-medium">Bowler</th>
                              <th className="px-2 py-1.5 text-right font-medium">O</th>
                              <th className="px-2 py-1.5 text-right font-medium">R</th>
                              <th className="px-2 py-1.5 text-right font-medium">W</th>
                              <th className="px-3 py-1.5 text-right font-medium">Econ</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-subtle/70">
                            {currentDetail.data.scorecard.bowlingFigures.map((bw) => (
                              <tr key={bw.bowler}>
                                <td className="px-3 py-1.5 font-medium text-text-primary">
                                  {bw.bowler}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono text-text-secondary tabular-nums">
                                  {bw.overs}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono text-text-secondary tabular-nums">
                                  {bw.runsConceded}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono font-bold text-accent tabular-nums">
                                  {bw.wickets}
                                </td>
                                <td className="px-3 py-1.5 text-right font-mono text-text-secondary tabular-nums">
                                  {bw.economy.toFixed(1)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {(currentDetail.data.scorecard.topPartnerships.length > 0 ||
                      currentDetail.data.scorecard.turningPoints.length > 0) && (
                      <div className="grid gap-3 md:grid-cols-2">
                        {currentDetail.data.scorecard.topPartnerships.length > 0 && (
                          <div className="rounded-lg border border-border-subtle bg-surface/60 px-3 py-2 text-xs">
                            <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                              Key Partnerships
                            </p>
                            <ul className="mt-1.5 space-y-1 text-text-secondary">
                              {currentDetail.data.scorecard.topPartnerships.map((p) => (
                                <li key={`${p.wicketNumber}-${p.runs}`} className="flex justify-between gap-2">
                                  <span className="truncate">
                                    Wkt {p.wicketNumber}: {p.battersInvolved.join(" & ")}
                                  </span>
                                  <span className="shrink-0 font-mono text-text-primary tabular-nums">
                                    {p.runs} ({p.overs})
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {currentDetail.data.scorecard.turningPoints.length > 0 && (
                          <div className="rounded-lg border border-border-subtle bg-surface/60 px-3 py-2 text-xs">
                            <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                              Turning Points
                            </p>
                            <ul className="mt-1.5 space-y-1 text-text-secondary">
                              {currentDetail.data.scorecard.turningPoints.map((tp, idx) => (
                                <li key={`${tp.type}-${tp.over}-${idx}`}>
                                  <span className="font-mono text-text-primary">{tp.over}</span>:{" "}
                                  {tp.description}{" "}
                                  <span className="font-mono text-text-muted">({tp.scoreAfter})</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {historyLoading ? (
          <div aria-busy="true" className="flex items-center gap-2 text-xs text-text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>Loading innings history…</span>
          </div>
        ) : historyError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#efd08e]">
            <span>Could not load innings history.</span>
            <button
              type="button"
              onClick={() => setHistoryRetryTick((n) => n + 1)}
              className="kb-btn kb-btn-secondary min-h-[32px] px-2.5 text-[11px]"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Retry
            </button>
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {completedEntries.map((entry) => {
              const isSelected =
                selected?.cycle === entry.cycle && selected?.innings === entry.innings;
              return (
                <button
                  key={`${entry.cycle}-${entry.innings}`}
                  type="button"
                  onClick={() =>
                    setSelected({ cycle: entry.cycle, innings: entry.innings })
                  }
                  aria-pressed={isSelected}
                  className={`kb-inset flex w-full flex-col gap-1 px-3 py-2.5 text-left transition hover:border-border-strong ${
                    isSelected ? "border-ai/50 bg-ai/5" : ""
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-text-primary">
                      Cycle {entry.cycle} · Inn {entry.innings}
                    </span>
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                        entry.hasSummary
                          ? "bg-ai/15 text-ai"
                          : "bg-surface-elevated text-text-secondary"
                      }`}
                    >
                      {entry.hasSummary ? "AI Recap" : "Generate"}
                    </span>
                  </div>
                  <div className="flex w-full items-baseline justify-between gap-2 text-[11px] text-text-secondary">
                    <span className="truncate">
                      {entry.battingTeam ?? "Archived innings"}
                    </span>
                    {entry.deliveries > 0 && (
                      <span className="shrink-0 font-mono font-semibold text-text-primary tabular-nums">
                        {entry.runs}/{entry.wickets} ({entry.overs})
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
