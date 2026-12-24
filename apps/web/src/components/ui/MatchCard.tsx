import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { MatchScoreboardView } from "../../lib/api.ts";
import { TeamMonogram } from "./TeamMonogram.tsx";

function getStatusBadge(status: MatchScoreboardView["status"]): {
  className: string;
  label: string;
} {
  if (status === "live") {
    return { className: "kb-badge kb-badge-live", label: "Live" };
  }
  if (status === "completed") {
    return { className: "kb-badge kb-badge-neutral", label: "Final" };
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

export function MatchCard({ match }: { match: MatchScoreboardView }) {
  const badge = getStatusBadge(match.status);
  const isUpcoming = match.status === "upcoming";
  const hasInnings2 =
    match.innings2.totalDeliveries > 0 || match.currentInnings === 2;
  const activeScore = match.currentInnings === 1 ? match.innings1 : match.innings2;
  const formattedStart = formatStartTime(match.startTime);

  return (
    <Link
      to={`/matches/${encodeURIComponent(match.id)}`}
      className="kb-card group flex h-full flex-col justify-between p-4 transition duration-150 hover:border-border-strong hover:bg-surface-elevated"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <span className={badge.className}>
            {match.status === "live" && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-accent animate-live-pulse"
                aria-hidden="true"
              />
            )}
            {badge.label}
          </span>
          <span className="font-mono text-[11px] text-text-muted tabular-nums">
            {match.oversLimit} ov
          </span>
        </div>

        <div className="mt-4 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <TeamMonogram
                name={match.teamA}
                size="sm"
                active={match.status === "live" && match.battingTeam === match.teamA}
              />
              <span
                className={`truncate font-display text-sm font-semibold ${
                  match.status === "completed" ? "text-text-secondary" : "text-text-primary"
                }`}
              >
                {match.teamA}
              </span>
            </div>
            {!isUpcoming && (
              <span
                className={`shrink-0 font-mono text-sm tabular-nums ${
                  match.currentInnings === 1 && match.status === "live"
                    ? "font-bold text-text-primary"
                    : "font-medium text-text-secondary"
                }`}
              >
                {match.innings1.runs}/{match.innings1.wickets}
                <span className="ml-1 text-[11px] text-text-muted">
                  ({match.innings1.overs})
                </span>
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <TeamMonogram
                name={match.teamB}
                size="sm"
                active={match.status === "live" && match.battingTeam === match.teamB}
              />
              <span
                className={`truncate font-display text-sm font-semibold ${
                  match.status === "completed" ? "text-text-secondary" : "text-text-primary"
                }`}
              >
                {match.teamB}
              </span>
            </div>
            {!isUpcoming && (
              <span
                className={`shrink-0 font-mono text-sm tabular-nums ${
                  match.currentInnings === 2 && match.status === "live"
                    ? "font-bold text-text-primary"
                    : "font-medium text-text-muted"
                }`}
              >
                {hasInnings2
                  ? `${match.innings2.runs}/${match.innings2.wickets}`
                  : "—"}
                {hasInnings2 && (
                  <span className="ml-1 text-[11px] text-text-muted">
                    ({match.innings2.overs})
                  </span>
                )}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-border-subtle pt-3 text-xs">
        <span className="truncate text-text-muted tabular-nums">
          {isUpcoming
            ? formattedStart ?? "Scheduled"
            : match.status === "live"
              ? `CRR ${activeScore.runRate.toFixed(2)}`
              : match.competition ?? "Match completed"}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-text-secondary transition group-hover:text-text-primary">
          View
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </div>
    </Link>
  );
}
