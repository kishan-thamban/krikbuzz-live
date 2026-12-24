import { Sparkles } from "lucide-react";
import { deriveExtrasSummary, type BallEvent } from "@krikbuzz/shared";
import { BallBadge } from "./BallBadge.tsx";

interface OverGroup {
  key: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  runs: number;
  wickets: number;
  bowler: string;
  balls: BallEvent[];
}

function groupBallsByOverNewestFirst(balls: readonly BallEvent[]): OverGroup[] {
  // Underlying list is sorted ascending by seq; reverse so latest delivery appears first.
  const newestFirst = balls.slice().sort((a, b) => b.seq - a.seq);
  const groups = new Map<string, OverGroup>();

  for (const ball of newestFirst) {
    const key = `${ball.cycle}:${ball.innings}:${ball.over}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        cycle: ball.cycle,
        innings: ball.innings,
        over: ball.over,
        runs: 0,
        wickets: 0,
        bowler: ball.bowler,
        balls: [],
      };
      groups.set(key, group);
    }
    group.balls.push(ball);
    group.runs += ball.totalRuns;
    if (ball.wicket) group.wickets += 1;
  }

  return Array.from(groups.values());
}

function getRowAccentClass(ball: BallEvent): string {
  if (ball.wicket) {
    return "border-l-2 border-l-danger bg-danger-soft/25";
  }
  if (ball.runs === 6 && ball.legalBall) {
    return "border-l-2 border-l-warning bg-warning-soft/20";
  }
  if (ball.runs === 4 && ball.legalBall) {
    return "border-l-2 border-l-success bg-success-soft/20";
  }
  return "border-l-2 border-l-transparent";
}

function formatDismissalLabel(ball: BallEvent): string {
  const type = ball.dismissalType
    ? ball.dismissalType.replace(/_/g, " ")
    : "WICKET";
  return ball.dismissedBatter ? `${type} · ${ball.dismissedBatter}` : type;
}

export function BallFeed({
  balls,
  loading,
  commentaryEnabled,
}: {
  balls: readonly BallEvent[];
  loading: boolean;
  commentaryEnabled?: boolean;
}) {
  if (loading) {
    return (
      <div className="space-y-2.5" aria-busy="true" aria-label="Loading ball feed">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="kb-card h-16 animate-pulse" />
        ))}
      </div>
    );
  }

  if (balls.length === 0) {
    return (
      <div className="kb-card border-dashed border-border-strong bg-canvas-subtle/60 px-6 py-10 text-center">
        <p className="text-sm font-semibold text-text-primary">
          No deliveries recorded yet
        </p>
        <p className="mt-1 text-xs text-text-muted">
          Deliveries will stream here live the moment the match starts.
        </p>
      </div>
    );
  }

  const latestSeq = balls.reduce((max, b) => (b.seq > max ? b.seq : max), 0);
  const overGroups = groupBallsByOverNewestFirst(balls);

  return (
    <section aria-label="Ball-by-ball commentary" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-text-secondary">
            Ball-by-Ball
          </h2>
          {commentaryEnabled === false && (
            <span className="kb-badge kb-badge-neutral px-2 py-0.5 text-[10px]">
              AI commentary off
            </span>
          )}
        </div>
        <span className="font-mono text-[11px] text-text-muted tabular-nums">
          {balls.length} {balls.length === 1 ? "delivery" : "deliveries"}
        </span>
      </div>

      <div className="space-y-3">
        {overGroups.map((group) => (
          <div key={group.key} className="kb-card overflow-hidden">
            {/* Over summary header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/70 px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-display font-semibold text-text-primary tabular-nums">
                  Over {group.over + 1}
                </span>
                <span className="text-text-muted" aria-hidden="true">
                  ·
                </span>
                <span className="text-text-secondary">Innings {group.innings}</span>
                <span className="hidden text-text-muted sm:inline" aria-hidden="true">
                  ·
                </span>
                <span className="hidden truncate text-text-muted sm:inline">
                  {group.bowler}
                </span>
              </div>
              <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-text-primary">
                  {group.runs} {group.runs === 1 ? "run" : "runs"}
                </span>
                {group.wickets > 0 && (
                  <span className="kb-badge kb-badge-danger px-2 py-0.5">
                    {group.wickets} {group.wickets === 1 ? "wkt" : "wkts"}
                  </span>
                )}
              </div>
            </div>

            <ol className="divide-y divide-border-subtle">
              {group.balls.map((ball) => {
                const extrasTags = deriveExtrasSummary(ball);
                const isLatest = ball.seq === latestSeq;
                return (
                  <li
                    key={ball.seq}
                    className={`animate-ball-enter px-3.5 py-3 transition hover:bg-surface-elevated/60 sm:px-4 ${getRowAccentClass(ball)}`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex w-10 shrink-0 flex-col items-center gap-1 pt-0.5">
                        <BallBadge ball={ball} />
                        <span className="font-mono text-[11px] font-medium text-text-muted tabular-nums">
                          {ball.over}.{ball.ball}
                        </span>
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                          <span className="font-semibold text-text-primary">
                            {ball.bowler}{" "}
                            <span className="font-normal text-text-muted">to</span>{" "}
                            {ball.batter}
                          </span>
                          <span className="font-mono text-xs text-text-secondary tabular-nums">
                            {ball.totalRuns} run{ball.totalRuns === 1 ? "" : "s"}
                            {extrasTags.length > 0 ? ` (${extrasTags.join(", ")})` : ""}
                          </span>
                          {isLatest && (
                            <span className="kb-badge kb-badge-live px-2 py-0.5">
                              Latest
                            </span>
                          )}
                          {ball.wicket && (
                            <span className="kb-badge kb-badge-danger px-2 py-0.5">
                              OUT · {formatDismissalLabel(ball)}
                            </span>
                          )}
                        </div>

                        {ball.commentary ? (
                          <p className="flex items-start gap-1.5 text-[13px] leading-relaxed text-text-secondary">
                            <Sparkles
                              className="mt-1 h-3 w-3 shrink-0 text-ai"
                              aria-hidden="true"
                            />
                            <span>{ball.commentary}</span>
                          </p>
                        ) : (
                          <p className="text-xs text-text-muted">
                            {ball.battingTeam} · {ball.legalBall ? "Legal delivery" : "Extra delivery"}
                          </p>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        ))}
      </div>
    </section>
  );
}
