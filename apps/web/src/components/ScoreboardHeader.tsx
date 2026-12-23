import type { BallEvent, DerivedMatchState } from "@krikbuzz/shared";
import type { MatchScoreboardView } from "../lib/api.ts";
import type { MatchWsStatus } from "../lib/matchState.ts";
import { BallBadge } from "./BallBadge.tsx";
import { ConnectionBadge } from "./ConnectionBadge.tsx";

export function ScoreboardHeader({
  match,
  state,
  activeCycle,
  recentBalls,
  wsStatus,
}: {
  match: MatchScoreboardView;
  state: DerivedMatchState;
  activeCycle: number;
  recentBalls: readonly BallEvent[];
  wsStatus: MatchWsStatus;
}) {
  const activeScore = state.innings === 1 ? state.innings1 : state.innings2;
  const requiredRuns =
    state.target !== null && !state.isCycleComplete
      ? Math.max(0, state.target - state.innings2.runs)
      : null;
  const ballsRemaining =
    state.target !== null && !state.isCycleComplete
      ? Math.max(0, match.oversLimit * 6 - state.innings2.legalBalls)
      : null;

  return (
    <section
      aria-label="Live scoreboard"
      className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111720]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5 sm:px-5">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <span className="font-medium text-slate-200">{match.name}</span>
          {match.competition && (
            <>
              <span aria-hidden="true">•</span>
              <span>{match.competition}</span>
            </>
          )}
          <span aria-hidden="true">•</span>
          <span className="font-mono text-[11px] text-slate-500">
            Innings {state.innings} · {match.oversLimit} ov
            {activeCycle > 1 ? ` · Cycle ${activeCycle}` : ""}
          </span>
        </div>
        <ConnectionBadge status={wsStatus} />
      </div>

      <div className="p-4 sm:p-5">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
              {state.battingTeam} batting
            </p>
            <div className="mt-1 flex items-baseline gap-3">
              <span
                className="font-mono text-4xl font-extrabold tracking-tight text-white tabular-nums sm:text-5xl"
                aria-live="polite"
              >
                {activeScore.runs}/{activeScore.wickets}
              </span>
              <span className="font-mono text-lg font-medium text-slate-400 tabular-nums">
                ({activeScore.overs} ov)
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
              <span>
                CRR{" "}
                <strong className="font-mono text-slate-100 tabular-nums">
                  {activeScore.runRate.toFixed(2)}
                </strong>
              </span>
              <span>
                Extras{" "}
                <strong className="font-mono text-slate-100 tabular-nums">
                  {activeScore.extras.total}
                </strong>
              </span>
              {state.target !== null && (
                <span>
                  Target{" "}
                  <strong className="font-mono text-amber-300 tabular-nums">
                    {state.target}
                  </strong>
                </span>
              )}
              {requiredRuns !== null && ballsRemaining !== null && (
                <span className="font-medium text-amber-200">
                  Need {requiredRuns} off {ballsRemaining} balls
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 rounded-lg border border-white/[0.06] bg-[#0A0E13]/70 px-3.5 py-2.5 text-xs sm:min-w-[260px]">
            <div>
              <p className="text-[10px] uppercase tracking-wider text-slate-500">
                At the crease
              </p>
              <p className="mt-0.5 truncate font-semibold text-white">
                {state.striker} <span className="text-emerald-400">*</span>
              </p>
              <p className="truncate text-slate-400">{state.nonStriker}</p>
            </div>
            <div className="border-l border-white/[0.06] pl-3">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">
                Bowling
              </p>
              <p className="mt-0.5 truncate font-semibold text-white">
                {state.bowler}
              </p>
              <p className="truncate text-slate-500">{state.bowlingTeam}</p>
            </div>
          </div>
        </div>

        {/* Team 1 summary during chase */}
        {state.innings === 2 && (
          <div className="mt-3 flex items-center gap-2 text-xs text-slate-400">
            <span>{match.teamA}:</span>
            <span className="font-mono font-semibold text-slate-200 tabular-nums">
              {state.innings1.runs}/{state.innings1.wickets} ({state.innings1.overs})
            </span>
          </div>
        )}

        {/* Recent deliveries strip */}
        <div className="mt-4 flex items-center gap-2 border-t border-white/[0.06] pt-3">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Recent
          </span>
          {recentBalls.length === 0 ? (
            <span className="text-xs text-slate-500">Waiting for first delivery…</span>
          ) : (
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {recentBalls.map((ball) => (
                <BallBadge key={ball.seq} ball={ball} size="sm" />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
