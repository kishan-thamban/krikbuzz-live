import { formatOvers, type BallEvent, type DerivedMatchState } from "@krikbuzz/shared";
import type { MatchScoreboardView } from "../lib/api.ts";
import type { MatchWsStatus } from "../lib/matchState.ts";
import { BallBadge } from "./BallBadge.tsx";
import { ConnectionBadge } from "./ConnectionBadge.tsx";
import { TeamMonogram } from "./ui/TeamMonogram.tsx";

function formatStartTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getMatchPhase(
  match: MatchScoreboardView,
  state: DerivedMatchState,
): { label: string; badgeClass: string; isInningsBreak: boolean; isUpcoming: boolean; isCompleted: boolean } {
  const isCompleted = match.status === "completed" || state.isCycleComplete;
  const isUpcoming =
    !isCompleted &&
    match.status === "upcoming" &&
    state.innings1.totalDeliveries === 0 &&
    state.innings2.totalDeliveries === 0;
  const maxLegalBalls = match.oversLimit * 6;
  const innings1Complete =
    state.innings1.legalBalls >= maxLegalBalls || state.innings1.wickets >= 10;
  const isInningsBreak =
    !isCompleted &&
    !isUpcoming &&
    ((state.innings === 1 && innings1Complete) ||
      (state.innings === 2 &&
        state.innings2.totalDeliveries === 0 &&
        state.innings1.totalDeliveries > 0));

  if (isCompleted) {
    return {
      label: "Completed",
      badgeClass: "kb-badge kb-badge-neutral",
      isInningsBreak: false,
      isUpcoming: false,
      isCompleted: true,
    };
  }
  if (isUpcoming) {
    return {
      label: "Upcoming",
      badgeClass: "kb-badge kb-badge-warning",
      isInningsBreak: false,
      isUpcoming: true,
      isCompleted: false,
    };
  }
  if (isInningsBreak) {
    return {
      label: "Innings Break",
      badgeClass: "kb-badge kb-badge-warning",
      isInningsBreak: true,
      isUpcoming: false,
      isCompleted: false,
    };
  }
  return {
    label: "Live",
    badgeClass: "kb-badge kb-badge-live",
    isInningsBreak: false,
    isUpcoming: false,
    isCompleted: false,
  };
}

export function ScoreboardHeader({
  match,
  state,
  activeCycle,
  recentBalls,
  wsStatus,
  firstInningsBattingTeam,
}: {
  match: MatchScoreboardView;
  state: DerivedMatchState;
  activeCycle: number;
  recentBalls: readonly BallEvent[];
  wsStatus: MatchWsStatus;
  firstInningsBattingTeam?: string | null;
}) {
  const phase = getMatchPhase(match, state);
  const activeScore = state.innings === 1 ? state.innings1 : state.innings2;
  const maxLegalBalls = match.oversLimit * 6;
  const activeBallsRemaining = Math.max(0, maxLegalBalls - activeScore.legalBalls);
  const requiredRuns =
    state.innings === 2 && state.target !== null && !phase.isCompleted
      ? Math.max(0, state.target - state.innings2.runs)
      : null;
  const chaseBallsRemaining =
    state.innings === 2 && state.target !== null && !phase.isCompleted
      ? Math.max(0, maxLegalBalls - state.innings2.legalBalls)
      : null;
  const requiredRunRate =
    requiredRuns !== null && chaseBallsRemaining !== null && chaseBallsRemaining > 0
      ? Math.round((requiredRuns / (chaseBallsRemaining / 6)) * 100) / 100
      : null;

  const startLabel = formatStartTime(match.startTime);
  const inn1Label = firstInningsBattingTeam ?? match.teamA;
  const hasCreaseInfo =
    !phase.isUpcoming &&
    Boolean(state.striker || state.nonStriker || state.bowler);

  return (
    <section
      aria-label="Live scoreboard"
      className="kb-card relative overflow-hidden"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-[radial-gradient(ellipse_70%_90%_at_18%_0%,rgba(154,185,86,0.1),transparent_70%)]"
      />

      {/* Top match metadata strip */}
      <div className="relative flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-text-secondary">
          <span className={phase.badgeClass}>
            {!phase.isCompleted && !phase.isUpcoming && !phase.isInningsBreak && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-accent animate-live-pulse"
                aria-hidden="true"
              />
            )}
            {phase.label}
          </span>
          <span className="truncate font-display font-semibold text-text-primary">
            {match.name}
          </span>
          {match.competition && (
            <>
              <span className="hidden text-text-muted sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="hidden text-text-secondary sm:inline">
                {match.competition}
              </span>
            </>
          )}
          <span className="hidden text-text-muted sm:inline" aria-hidden="true">
            ·
          </span>
          <span className="font-mono text-[11px] text-text-muted tabular-nums">
            Inn {state.innings} · {match.oversLimit} ov
            {activeCycle > 1 ? ` · Cycle ${activeCycle}` : ""}
          </span>
        </div>

        <ConnectionBadge status={wsStatus} />
      </div>

      {/* Main scoreboard stage */}
      <div className="relative space-y-4 p-4 sm:p-6">
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
          <div className="min-w-0 space-y-2.5">
            <div className="flex items-center gap-3">
              <div className="flex shrink-0 items-center -space-x-2">
                <TeamMonogram
                  name={match.teamA}
                  size="md"
                  active={!phase.isCompleted && !phase.isUpcoming && state.battingTeam === match.teamA}
                />
                <TeamMonogram
                  name={match.teamB}
                  size="md"
                  active={!phase.isCompleted && !phase.isUpcoming && state.battingTeam === match.teamB}
                />
              </div>
              <div className="min-w-0">
                <p
                  className={`truncate text-[11px] font-semibold uppercase tracking-[0.06em] ${
                    phase.isCompleted
                      ? "text-text-secondary"
                      : phase.isInningsBreak || phase.isUpcoming
                        ? "text-warning"
                        : "text-accent"
                  }`}
                >
                  {phase.isUpcoming
                    ? startLabel ?? "Scheduled"
                    : phase.isInningsBreak
                      ? `End of Innings 1 · ${state.innings === 2 ? state.battingTeam : state.bowlingTeam} to chase`
                      : phase.isCompleted
                        ? "Final score"
                        : `${state.battingTeam} batting`}
                </p>
                <p className="truncate font-display text-sm font-semibold text-text-primary sm:text-base">
                  {match.teamA}{" "}
                  <span className="font-normal text-text-muted">vs</span>{" "}
                  {match.teamB}
                </p>
              </div>
            </div>

            {phase.isUpcoming ? (
              <p className="py-1 text-sm text-text-secondary">
                Waiting for the first delivery to begin live scoring.
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span
                    className="kb-score font-mono text-4xl font-extrabold text-text-primary tabular-nums sm:text-5xl"
                    aria-live="polite"
                  >
                    {activeScore.runs}/{activeScore.wickets}
                  </span>
                  <span className="font-mono text-base font-medium text-text-secondary tabular-nums sm:text-lg">
                    ({activeScore.overs} ov)
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-text-secondary">
                  {activeScore.legalBalls > 0 && (
                    <span>
                      CRR{" "}
                      <strong className="font-mono font-semibold text-text-primary tabular-nums">
                        {activeScore.runRate.toFixed(2)}
                      </strong>
                    </span>
                  )}
                  {requiredRunRate !== null && (
                    <span>
                      RRR{" "}
                      <strong className="font-mono font-semibold text-warning tabular-nums">
                        {requiredRunRate.toFixed(2)}
                      </strong>
                    </span>
                  )}
                  <span>
                    Extras{" "}
                    <strong className="font-mono font-semibold text-text-primary tabular-nums">
                      {activeScore.extras.total}
                    </strong>
                  </span>
                  {!phase.isCompleted && !phase.isInningsBreak && (
                    <span>
                      Rem{" "}
                      <strong className="font-mono font-semibold text-text-primary tabular-nums">
                        {formatOvers(activeBallsRemaining)} ov
                      </strong>
                    </span>
                  )}
                  {state.target !== null && (
                    <span>
                      Target{" "}
                      <strong className="font-mono font-semibold text-warning tabular-nums">
                        {state.target}
                      </strong>
                    </span>
                  )}
                  {requiredRuns !== null && chaseBallsRemaining !== null && (
                    <span className="font-medium text-warning tabular-nums">
                      Need {requiredRuns} off {chaseBallsRemaining}{" "}
                      {chaseBallsRemaining === 1 ? "ball" : "balls"}
                    </span>
                  )}
                </div>

                {state.innings === 2 && (
                  <p className="text-xs text-text-secondary tabular-nums">
                    {inn1Label}:{" "}
                    <strong className="font-mono font-semibold text-text-primary">
                      {state.innings1.runs}/{state.innings1.wickets} ({state.innings1.overs})
                    </strong>
                  </p>
                )}
              </>
            )}
          </div>

          {hasCreaseInfo && (
            <div className="kb-inset grid grid-cols-2 gap-3 px-4 py-3 text-xs lg:min-w-[290px]">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                  At the crease
                </p>
                <p className="mt-1 truncate font-semibold text-text-primary">
                  {state.striker}
                  <span className="ml-0.5 text-accent" aria-hidden="true">*</span>
                  <span className="sr-only"> (on strike)</span>
                </p>
                {state.nonStriker && (
                  <p className="mt-0.5 truncate text-text-secondary">
                    {state.nonStriker}
                  </p>
                )}
              </div>
              <div className="min-w-0 border-l border-border-subtle pl-3">
                <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                  Bowling
                </p>
                <p className="mt-1 truncate font-semibold text-text-primary">
                  {state.bowler || "—"}
                </p>
                <p className="mt-0.5 truncate text-text-muted">
                  {state.bowlingTeam}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Recent deliveries ribbon */}
        <div className="flex items-center gap-3 border-t border-border-subtle pt-3.5">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
            Recent
          </span>
          {recentBalls.length === 0 ? (
            <span className="text-xs text-text-muted">
              Waiting for first delivery…
            </span>
          ) : (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 px-0.5 py-0.5">
              {recentBalls.map((ball, index) => {
                const isDesktopOnly = index < recentBalls.length - 6;
                return (
                  <span
                    key={ball.seq}
                    className={isDesktopOnly ? "hidden sm:inline-flex" : "inline-flex"}
                  >
                    <BallBadge ball={ball} size="sm" />
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
