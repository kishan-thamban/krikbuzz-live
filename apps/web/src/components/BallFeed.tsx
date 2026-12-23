import { Sparkles } from "lucide-react";
import { deriveExtrasSummary, type BallEvent } from "@krikbuzz/shared";
import { BallBadge } from "./BallBadge.tsx";

export function BallFeed({
  balls,
  loading,
}: {
  balls: readonly BallEvent[];
  loading: boolean;
}) {
  if (loading) {
    return (
      <div className="space-y-2.5" aria-busy="true" aria-label="Loading ball feed">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="h-16 animate-pulse rounded-lg border border-white/[0.05] bg-[#111720]"
          />
        ))}
      </div>
    );
  }

  if (balls.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-white/[0.1] bg-[#111720]/50 p-8 text-center">
        <p className="text-sm font-medium text-slate-300">
          No deliveries recorded yet
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Deliveries will stream here live the moment the match starts.
        </p>
      </div>
    );
  }

  // Visual newest-first while underlying store tracks ascending `seq`.
  const newestFirst = balls.slice().sort((a, b) => b.seq - a.seq);

  return (
    <section aria-label="Ball-by-ball commentary" className="space-y-2">
      <div className="flex items-center justify-between px-0.5">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Ball-by-Ball
        </h2>
        <span className="font-mono text-[11px] text-slate-500 tabular-nums">
          {balls.length} {balls.length === 1 ? "delivery" : "deliveries"}
        </span>
      </div>

      <ol className="space-y-2">
        {newestFirst.map((ball) => {
          const extrasTags = deriveExtrasSummary(ball);
          return (
            <li
              key={ball.seq}
              className="animate-ball-enter rounded-lg border border-white/[0.06] bg-[#111720] px-3.5 py-3 transition hover:border-white/[0.11]"
            >
              <div className="flex items-start gap-3">
                <div className="flex flex-col items-center gap-1 pt-0.5">
                  <BallBadge ball={ball} />
                  <span className="font-mono text-[10px] font-medium text-slate-500 tabular-nums">
                    {ball.over}.{ball.ball}
                  </span>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                    <span className="font-semibold text-white">
                      {ball.bowler} to {ball.batter}
                    </span>
                    <span className="text-xs text-slate-400">
                      {ball.totalRuns} run{ball.totalRuns === 1 ? "" : "s"}
                      {extrasTags.length > 0 ? ` (${extrasTags.join(", ")})` : ""}
                    </span>
                    {ball.wicket && (
                      <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-300">
                        OUT · {ball.dismissalType ?? "WICKET"}
                        {ball.dismissedBatter ? ` (${ball.dismissedBatter})` : ""}
                      </span>
                    )}
                  </div>

                  {ball.commentary ? (
                    <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed text-slate-300">
                      <Sparkles
                        className="mt-0.5 h-3 w-3 shrink-0 text-sky-400"
                        aria-hidden="true"
                      />
                      <span>{ball.commentary}</span>
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-slate-600">
                      {ball.battingTeam} · Innings {ball.innings} · Seq #{ball.seq}
                    </p>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
