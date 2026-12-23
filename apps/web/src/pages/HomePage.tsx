import { useEffect, useState } from "react";
import { AlertCircle, ArrowRight, RefreshCw, Radio } from "lucide-react";
import { Link } from "react-router-dom";
import type { BallEvent } from "@krikbuzz/shared";
import { api, type MatchScoreboardView } from "../lib/api.ts";
import { BallBadge } from "../components/BallBadge.tsx";

function statusPill(status: MatchScoreboardView["status"]): string {
  if (status === "live") {
    return "border-emerald-500/35 bg-emerald-500/12 text-emerald-300";
  }
  if (status === "completed") {
    return "border-white/10 bg-white/[0.05] text-slate-400";
  }
  return "border-sky-500/30 bg-sky-500/10 text-sky-300";
}

export function HomePage() {
  const [matches, setMatches] = useState<MatchScoreboardView[]>([]);
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadMatches() {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listMatches();
      setMatches(res.matches);
      const featured =
        res.matches.find((m) => m.id === "demo") ??
        res.matches.find((m) => m.status === "live") ??
        res.matches[0];
      if (featured) {
        try {
          const ballsRes = await api.getBalls(
            featured.id,
            Math.max(0, featured.lastSeq - 6),
          );
          setRecentBalls(ballsRes.balls);
        } catch {
          setRecentBalls([]);
        }
      } else {
        setRecentBalls([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load matches.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const res = await api.listMatches();
        if (cancelled) return;
        setMatches(res.matches);
        setError(null);
        const featuredMatch =
          res.matches.find((m) => m.id === "demo") ??
          res.matches.find((m) => m.status === "live") ??
          res.matches[0];
        if (featuredMatch) {
          try {
            const ballsRes = await api.getBalls(
              featuredMatch.id,
              Math.max(0, featuredMatch.lastSeq - 6),
            );
            if (!cancelled) setRecentBalls(ballsRes.balls);
          } catch {
            if (!cancelled) setRecentBalls([]);
          }
        } else {
          setRecentBalls([]);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load matches.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  const featured =
    matches.find((m) => m.id === "demo") ??
    matches.find((m) => m.status === "live") ??
    matches[0] ??
    null;

  const otherMatches = featured
    ? matches.filter((m) => m.id !== featured.id)
    : [];

  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-white sm:text-3xl">
            Live Match Centre
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Ball-by-ball updates, AI commentary, over predictions, and fan chat.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadMatches()}
          className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-white/[0.1] bg-[#111720] px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-white/25 hover:text-white"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Refresh
        </button>
      </div>

      {loading ? (
        <div className="space-y-4" aria-busy="true" aria-label="Loading matches">
          <div className="h-52 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720]" />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-32 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720]"
              />
            ))}
          </div>
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex flex-col items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-5 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-2.5 text-sm text-red-200">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Unable to reach match feed</p>
              <p className="mt-0.5 text-xs text-red-200/80">{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadMatches()}
            className="min-h-[40px] rounded-lg bg-red-500/20 px-4 text-xs font-semibold text-red-100 ring-1 ring-red-500/40 transition hover:bg-red-500/30"
          >
            Try again
          </button>
        </div>
      ) : !featured ? (
        <div className="rounded-xl border border-dashed border-white/[0.12] bg-[#111720]/60 p-10 text-center">
          <Radio className="mx-auto h-8 w-8 text-slate-500" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-white">
            No matches scheduled yet
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Start the demo simulator or open the demo match directly once seeded.
          </p>
          <Link
            to="/matches/demo"
            className="mt-4 inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-[#062016] transition hover:bg-emerald-400"
          >
            Open demo match
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
      ) : (
        <>
          {/* Featured Live Match Hero */}
          <section
            aria-label="Featured match"
            className="overflow-hidden rounded-xl border border-emerald-500/25 bg-[#111720]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${statusPill(featured.status)}`}
                >
                  {featured.status === "live" && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-live-pulse" />
                  )}
                  {featured.status}
                </span>
                {featured.competition && (
                  <span className="text-xs text-slate-400">
                    {featured.competition}
                  </span>
                )}
              </div>
              <span className="font-mono text-xs text-slate-500">
                {featured.oversLimit} overs · ID: {featured.id}
              </span>
            </div>

            <div className="p-5 sm:p-6">
              <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                    {featured.battingTeam} batting · Innings {featured.currentInnings}
                  </p>
                  <h2 className="text-xl font-bold text-white sm:text-2xl">
                    {featured.teamA}{" "}
                    <span className="font-normal text-slate-500">vs</span>{" "}
                    {featured.teamB}
                  </h2>

                  {(() => {
                    const active =
                      featured.currentInnings === 1
                        ? featured.innings1
                        : featured.innings2;
                    return (
                      <div className="flex flex-wrap items-baseline gap-3 pt-1">
                        <span className="font-mono text-4xl font-extrabold text-white tabular-nums sm:text-5xl">
                          {active.runs}/{active.wickets}
                        </span>
                        <span className="font-mono text-lg text-slate-400 tabular-nums">
                          ({active.overs} ov)
                        </span>
                        <span className="text-xs text-slate-400">
                          CRR{" "}
                          <strong className="font-mono text-slate-200 tabular-nums">
                            {active.runRate.toFixed(2)}
                          </strong>
                        </span>
                      </div>
                    );
                  })()}

                  <p className="text-xs text-slate-400">
                    <span className="text-slate-200">{featured.striker}*</span> &{" "}
                    <span>{featured.nonStriker}</span> · Bowling:{" "}
                    <span className="text-slate-200">{featured.bowler}</span>
                  </p>
                </div>

                <div className="flex flex-col items-start gap-4 lg:items-end">
                  {recentBalls.length > 0 && (
                    <div>
                      <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500 lg:text-right">
                        Recent deliveries
                      </p>
                      <div className="flex items-center gap-1.5">
                        {recentBalls.map((b) => (
                          <BallBadge key={b.seq} ball={b} size="sm" />
                        ))}
                      </div>
                    </div>
                  )}

                  <Link
                    to={`/matches/${encodeURIComponent(featured.id)}`}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-emerald-500 px-5 text-sm font-semibold text-[#062016] transition hover:bg-emerald-400"
                  >
                    Open Match Centre
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </div>
              </div>
            </div>
          </section>

          {/* Other Matches Grid */}
          {otherMatches.length > 0 && (
            <section aria-label="All matches" className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                More Matches
              </h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {otherMatches.map((m) => {
                  const score = m.currentInnings === 1 ? m.innings1 : m.innings2;
                  return (
                    <Link
                      key={m.id}
                      to={`/matches/${encodeURIComponent(m.id)}`}
                      className="group rounded-xl border border-white/[0.07] bg-[#111720] p-4 transition hover:border-emerald-500/35 hover:bg-[#151D29]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${statusPill(m.status)}`}
                        >
                          {m.status}
                        </span>
                        <span className="font-mono text-[11px] text-slate-500">
                          {m.oversLimit} ov
                        </span>
                      </div>
                      <p className="mt-2.5 text-sm font-bold text-white group-hover:text-emerald-200">
                        {m.teamA} vs {m.teamB}
                      </p>
                      <p className="mt-1 font-mono text-lg font-bold text-slate-100 tabular-nums">
                        {score.runs}/{score.wickets}{" "}
                        <span className="text-xs font-normal text-slate-400">
                          ({score.overs})
                        </span>
                      </p>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </main>
  );
}
