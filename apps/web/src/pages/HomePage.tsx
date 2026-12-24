import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Radio, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { formatOvers, type BallEvent } from "@krikbuzz/shared";
import { api, type MatchScoreboardView } from "../lib/api.ts";
import { BallBadge } from "../components/BallBadge.tsx";
import { BrandMark } from "../components/ui/BrandMark.tsx";
import { MatchCard } from "../components/ui/MatchCard.tsx";
import { TeamMonogram } from "../components/ui/TeamMonogram.tsx";

const HOME_POLL_LIVE_INTERVAL_MS = 10_000;
const HOME_POLL_IDLE_INTERVAL_MS = 60_000;
const HOME_RECENT_BALLS_LIMIT = 6;

function pickFeaturedMatch(
  matches: readonly MatchScoreboardView[],
): MatchScoreboardView | null {
  return (
    matches.find((m) => m.id === "demo") ??
    matches.find((m) => m.status === "live") ??
    matches[0] ??
    null
  );
}

function getStatusBadge(status: MatchScoreboardView["status"]): {
  className: string;
  label: string;
} {
  if (status === "live") {
    return { className: "kb-badge kb-badge-live", label: "Live" };
  }
  if (status === "completed") {
    return { className: "kb-badge kb-badge-neutral", label: "Completed" };
  }
  return { className: "kb-badge kb-badge-warning", label: "Upcoming" };
}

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

function formatExtrasBreakdown(
  extras: MatchScoreboardView["innings1"]["extras"],
): string | null {
  const parts: string[] = [];
  if (extras.wideRuns > 0) parts.push(`W ${extras.wideRuns}`);
  if (extras.noBallRuns > 0) parts.push(`NB ${extras.noBallRuns}`);
  if (extras.byeRuns > 0) parts.push(`B ${extras.byeRuns}`);
  if (extras.legByeRuns > 0) parts.push(`LB ${extras.legByeRuns}`);
  if (extras.penaltyRuns > 0) parts.push(`P ${extras.penaltyRuns}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function HomePage() {
  const [matches, setMatches] = useState<MatchScoreboardView[]>([]);
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const pollIntervalRef = useRef<number>(HOME_POLL_LIVE_INTERVAL_MS);
  const lastBallsKeyRef = useRef<string | null>(null);
  const fetchMatchesRef = useRef<
    (options?: { background?: boolean; forceBalls?: boolean }) => Promise<void>
  >(async () => undefined);

  const clearScheduledPoll = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const fetchMatches = useCallback(
    async (options: { background?: boolean; forceBalls?: boolean } = {}) => {
      const { background = false, forceBalls = false } = options;
      if (inFlightRef.current) return;

      inFlightRef.current = true;
      clearScheduledPoll();

      if (!background) {
        if (hasLoadedRef.current) {
          setRefreshing(true);
        } else {
          setLoading(true);
        }
        setError(null);
      }

      try {
        const res = await api.listMatches();
        if (!mountedRef.current) return;

        hasLoadedRef.current = true;
        setMatches(res.matches);
        setError(null);
        pollIntervalRef.current = res.matches.some((m) => m.status === "live")
          ? HOME_POLL_LIVE_INTERVAL_MS
          : HOME_POLL_IDLE_INTERVAL_MS;

        const featuredMatch = pickFeaturedMatch(res.matches);
        if (!featuredMatch) {
          lastBallsKeyRef.current = null;
          setRecentBalls([]);
          return;
        }

        const ballsKey = `${featuredMatch.id}:${featuredMatch.cycle}:${featuredMatch.lastSeq}`;
        if (forceBalls || ballsKey !== lastBallsKeyRef.current) {
          try {
            const ballsRes = await api.getBalls(
              featuredMatch.id,
              Math.max(0, featuredMatch.lastSeq - HOME_RECENT_BALLS_LIMIT),
              {
                limit: HOME_RECENT_BALLS_LIMIT,
                cycle: featuredMatch.cycle,
              },
            );
            if (!mountedRef.current) return;
            lastBallsKeyRef.current = ballsKey;
            setRecentBalls(ballsRes.balls);
          } catch {
            if (!mountedRef.current) return;
            if (!background || lastBallsKeyRef.current === null) {
              lastBallsKeyRef.current = null;
              setRecentBalls([]);
            }
          }
        }
      } catch (err) {
        if (!mountedRef.current) return;
        // Keep existing live scoreboard visible during transient background poll failures.
        if (!background || !hasLoadedRef.current) {
          setError(err instanceof Error ? err.message : "Failed to load matches.");
        }
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
          if (!document.hidden) {
            clearScheduledPoll();
            timerRef.current = window.setTimeout(() => {
              void fetchMatchesRef.current({ background: true });
            }, pollIntervalRef.current);
          }
        }
      }
    },
    [clearScheduledPoll],
  );

  useEffect(() => {
    fetchMatchesRef.current = fetchMatches;
  }, [fetchMatches]);

  useEffect(() => {
    mountedRef.current = true;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearScheduledPoll();
      } else {
        void fetchMatches({ background: true });
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    // Defer initial fetch to a microtask so strict/lint rules never flag sync setState in effect.
    timerRef.current = window.setTimeout(() => {
      void fetchMatches({ background: true });
    }, 0);

    return () => {
      mountedRef.current = false;
      clearScheduledPoll();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [clearScheduledPoll, fetchMatches]);

  const handleManualRefresh = () => {
    void fetchMatches({ background: false, forceBalls: true });
  };

  const featured = pickFeaturedMatch(matches);
  const otherMatches = featured
    ? matches.filter((m) => m.id !== featured.id)
    : [];
  const liveCount = matches.filter((m) => m.status === "live").length;

  const active = featured
    ? featured.currentInnings === 1
      ? featured.innings1
      : featured.innings2
    : null;
  const maxLegalBalls = featured ? featured.oversLimit * 6 : 0;
  const ballsRemaining =
    featured && active ? Math.max(0, maxLegalBalls - active.legalBalls) : 0;
  const requiredRuns =
    featured &&
    active &&
    featured.currentInnings === 2 &&
    featured.target !== null &&
    featured.status === "live"
      ? Math.max(0, featured.target - active.runs)
      : null;
  const requiredRunRate =
    requiredRuns !== null && ballsRemaining > 0
      ? Math.round((requiredRuns / (ballsRemaining / 6)) * 100) / 100
      : null;
  const extrasDetail = active ? formatExtrasBreakdown(active.extras) : null;
  const featuredBadge = featured ? getStatusBadge(featured.status) : null;
  const featuredStart = featured ? formatStartTime(featured.startTime) : null;

  return (
    <div className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-[1360px] flex-col px-4 py-6 sm:px-6 sm:py-8">
      <main className="flex-1 space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-text-muted">
              Cricket Match Centre
            </p>
            <h1 className="mt-1 text-2xl font-bold tracking-[-0.03em] text-text-primary sm:text-3xl">
              Live Match Centre
            </h1>
            <p className="mt-1 text-sm text-text-secondary">
              Ball-by-ball updates, AI commentary, over predictions, and fan chat.
            </p>
          </div>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={refreshing}
            className="kb-btn kb-btn-secondary min-h-[40px] px-4 text-xs"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>

        {loading ? (
          <div
            className="grid gap-5 lg:grid-cols-12"
            aria-busy="true"
            aria-label="Loading matches"
          >
            <div className="kb-card h-72 animate-pulse lg:col-span-8" />
            <div className="kb-card h-72 animate-pulse lg:col-span-4" />
            <div className="grid gap-4 sm:grid-cols-2 lg:col-span-12 lg:grid-cols-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="kb-card h-36 animate-pulse" />
              ))}
            </div>
          </div>
        ) : error ? (
          <div
            role="alert"
            className="kb-card flex flex-col items-start justify-between gap-4 border-danger/35 bg-danger-soft p-5 sm:flex-row sm:items-center sm:p-6"
          >
            <div className="flex items-start gap-3 text-sm text-[#f3b6b1]">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden="true" />
              <div>
                <p className="font-display font-semibold text-text-primary">
                  Unable to reach match feed
                </p>
                <p className="mt-0.5 text-xs text-[#e8a7a1]">{error}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleManualRefresh}
              className="kb-btn kb-btn-secondary min-h-[40px] border-danger/40 bg-danger/15 px-4 text-xs text-text-primary hover:bg-danger/25"
            >
              Try again
            </button>
          </div>
        ) : !featured || !active || !featuredBadge ? (
          <div className="kb-card border-dashed border-border-strong bg-canvas-subtle/60 px-6 py-12 text-center">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-border-subtle bg-surface text-text-muted">
              <Radio className="h-5 w-5" aria-hidden="true" />
            </span>
            <h2 className="mt-4 text-base font-semibold text-text-primary">
              No matches scheduled yet
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-sm text-text-secondary">
              Start the demo simulator or open the demo match directly once seeded.
            </p>
            <Link
              to="/matches/demo"
              className="kb-btn kb-btn-primary mt-5 min-h-[44px] px-5"
            >
              Open demo match
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>
        ) : (
          <>
            {/* Asymmetric Clutch Lens featured dashboard */}
            <div className="grid gap-5 lg:grid-cols-12">
              {/* Primary featured match stage (8 columns) */}
              <section
                aria-label="Featured match"
                className="kb-card relative flex flex-col justify-between overflow-hidden lg:col-span-8"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-[radial-gradient(ellipse_75%_90%_at_20%_0%,rgba(154,185,86,0.11),transparent_70%)]"
                />

                <div className="relative flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-5 py-3.5 sm:px-6">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className={featuredBadge.className}>
                      {featured.status === "live" && (
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-accent animate-live-pulse"
                          aria-hidden="true"
                        />
                      )}
                      {featuredBadge.label}
                    </span>
                    {featured.competition && (
                      <span className="text-xs font-medium text-text-secondary">
                        {featured.competition}
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[11px] text-text-muted tabular-nums">
                    {featured.oversLimit} overs · {featured.id}
                  </span>
                </div>

                <div className="relative flex flex-1 flex-col justify-between gap-6 p-5 sm:p-6">
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex items-center -space-x-2">
                        <TeamMonogram
                          name={featured.teamA}
                          size="lg"
                          active={
                            featured.status === "live" &&
                            featured.battingTeam === featured.teamA
                          }
                        />
                        <TeamMonogram
                          name={featured.teamB}
                          size="lg"
                          active={
                            featured.status === "live" &&
                            featured.battingTeam === featured.teamB
                          }
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-accent">
                          {featured.status === "upcoming"
                            ? featuredStart ?? "Scheduled"
                            : featured.status === "completed"
                              ? "Match completed"
                              : `${featured.battingTeam} batting · Innings ${featured.currentInnings}`}
                        </p>
                        <h2 className="mt-0.5 text-xl font-bold tracking-[-0.025em] text-text-primary sm:text-2xl">
                          {featured.teamA}{" "}
                          <span className="font-normal text-text-muted">vs</span>{" "}
                          {featured.teamB}
                        </h2>
                      </div>
                    </div>

                    {featured.status !== "upcoming" ? (
                      <div className="space-y-2.5 pt-1">
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <span className="kb-score font-mono text-4xl font-extrabold text-text-primary tabular-nums sm:text-5xl">
                            {active.runs}/{active.wickets}
                          </span>
                          <span className="font-mono text-base text-text-secondary tabular-nums sm:text-lg">
                            ({active.overs} ov)
                          </span>
                          <span className="text-xs text-text-secondary">
                            CRR{" "}
                            <strong className="font-mono font-semibold text-text-primary tabular-nums">
                              {active.runRate.toFixed(2)}
                            </strong>
                          </span>
                          {requiredRunRate !== null && (
                            <span className="text-xs text-text-secondary">
                              RRR{" "}
                              <strong className="font-mono font-semibold text-warning tabular-nums">
                                {requiredRunRate.toFixed(2)}
                              </strong>
                            </span>
                          )}
                        </div>

                        {featured.currentInnings === 2 && (
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary">
                            <span>
                              1st Inn:{" "}
                              <strong className="font-mono text-text-primary tabular-nums">
                                {featured.innings1.runs}/{featured.innings1.wickets} (
                                {featured.innings1.overs})
                              </strong>
                            </span>
                            {featured.target !== null && (
                              <span>
                                Target{" "}
                                <strong className="font-mono text-text-primary tabular-nums">
                                  {featured.target}
                                </strong>
                              </span>
                            )}
                            {requiredRuns !== null && (
                              <span className="font-medium text-warning tabular-nums">
                                Need {requiredRuns} off {ballsRemaining}{" "}
                                {ballsRemaining === 1 ? "ball" : "balls"}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-sm text-text-secondary">
                        First delivery has not started yet. Open the match centre for live updates as soon as play begins.
                      </p>
                    )}

                    {featured.status !== "upcoming" &&
                      (featured.striker || featured.nonStriker || featured.bowler) && (
                        <div className="kb-inset grid gap-3 px-4 py-3 text-xs sm:grid-cols-2">
                          <div className="min-w-0">
                            <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                              At the crease
                            </p>
                            <p className="mt-1 truncate text-text-primary">
                              <span className="font-semibold">{featured.striker}</span>
                              <span className="ml-0.5 text-accent">*</span>
                              {featured.nonStriker && (
                                <span className="text-text-secondary">
                                  {" "}
                                  &amp; {featured.nonStriker}
                                </span>
                              )}
                            </p>
                          </div>
                          {featured.bowler && (
                            <div className="min-w-0 sm:border-l sm:border-border-subtle sm:pl-4">
                              <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                                Bowling
                              </p>
                              <p className="mt-1 truncate font-semibold text-text-primary">
                                {featured.bowler}
                              </p>
                            </div>
                          )}
                        </div>
                      )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <Link
                      to={`/matches/${encodeURIComponent(featured.id)}`}
                      className="kb-btn kb-btn-primary min-h-[44px] px-5"
                    >
                      Open Match Centre
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                    {featured.cycle > 1 && (
                      <span className="font-mono text-[11px] text-text-muted tabular-nums">
                        Cycle {featured.cycle}
                      </span>
                    )}
                  </div>
                </div>
              </section>

              {/* Secondary Match Pulse rail (4 columns) — 100% real data */}
              <aside
                aria-label="Match pulse"
                className="kb-card flex flex-col justify-between p-5 lg:col-span-4"
              >
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-text-primary">
                      Match Pulse
                    </h2>
                    <span className="font-mono text-[11px] text-text-muted tabular-nums">
                      {liveCount} live · {matches.length} total
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="kb-inset p-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                        Wickets
                      </p>
                      <p className="mt-1 font-mono text-xl font-bold text-text-primary tabular-nums">
                        {active.wickets}
                        <span className="text-xs font-normal text-text-muted">/10</span>
                      </p>
                    </div>
                    <div className="kb-inset p-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                        Run Rate
                      </p>
                      <p className="mt-1 font-mono text-xl font-bold text-text-primary tabular-nums">
                        {active.legalBalls > 0 ? active.runRate.toFixed(2) : "—"}
                      </p>
                    </div>
                    <div className="kb-inset p-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                        Extras
                      </p>
                      <p className="mt-1 font-mono text-xl font-bold text-text-primary tabular-nums">
                        {active.extras.total}
                      </p>
                      {extrasDetail && (
                        <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted tabular-nums">
                          {extrasDetail}
                        </p>
                      )}
                    </div>
                    <div className="kb-inset p-3">
                      <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                        Overs Left
                      </p>
                      <p className="mt-1 font-mono text-xl font-bold text-text-primary tabular-nums">
                        {featured.status === "completed"
                          ? "0.0"
                          : formatOvers(ballsRemaining)}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="mt-5 border-t border-border-subtle pt-4">
                  <div className="mb-2.5 flex items-center justify-between">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                      Recent deliveries
                    </p>
                    {featured.lastSeq > 0 && (
                      <span className="font-mono text-[11px] text-text-muted tabular-nums">
                        Innings {featured.currentInnings}
                      </span>
                    )}
                  </div>
                  {recentBalls.length > 0 ? (
                    <div className="no-scrollbar flex min-w-0 items-center gap-2 overflow-x-auto px-0.5 py-0.5">
                      {recentBalls.map((b) => (
                        <BallBadge key={b.seq} ball={b} size="sm" />
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-text-muted">
                      Waiting for the next recorded delivery.
                    </p>
                  )}
                </div>
              </aside>
            </div>

            {/* Other Matches Grid */}
            {otherMatches.length > 0 && (
              <section aria-label="All matches" className="space-y-3.5 pt-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-text-secondary">
                    More Matches
                  </h2>
                  <span className="font-mono text-[11px] text-text-muted tabular-nums">
                    {otherMatches.length} {otherMatches.length === 1 ? "match" : "matches"}
                  </span>
                </div>
                <div
                  className={`grid gap-4 sm:grid-cols-2 ${
                    otherMatches.length === 2 ? "lg:grid-cols-2" : "lg:grid-cols-3"
                  }`}
                >
                  {otherMatches.map((m) => (
                    <MatchCard key={m.id} match={m} />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </main>

      <footer className="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-border-subtle pt-5 text-xs text-text-muted">
        <div className="flex items-center gap-3">
          <BrandMark />
          <span className="hidden text-text-muted sm:inline">
            Live cricket match centre with real-time updates.
          </span>
        </div>
        <div className="flex items-center gap-4">
          <Link to="/" className="transition hover:text-text-primary">
            Matches
          </Link>
          <Link to="/matches/demo" className="transition hover:text-text-primary">
            Demo Live
          </Link>
        </div>
      </footer>
    </div>
  );
}
