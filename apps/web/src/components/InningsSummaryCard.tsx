import { useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { Innings, InningsSummaryResponse } from "@krikbuzz/shared";
import { api } from "../lib/api.ts";

interface SummaryFetchState {
  key: string;
  loading: boolean;
  data: InningsSummaryResponse | null;
  failed: boolean;
}

/**
 * Fetches and renders a cached AI-generated recap for a completed innings.
 * Strictly keyed on `(matchId, cycle, innings)` so stale summaries from a
 * previous innings or cycle are never displayed. Falls back cleanly to a
 * subtle note while the deterministic 3-highlight strip remains visible.
 */
export function InningsSummaryCard({
  matchId,
  cycle,
  innings,
  completed,
  aiEnabled,
}: {
  matchId?: string;
  cycle: number;
  innings: Innings;
  completed: boolean;
  aiEnabled?: boolean;
}) {
  const requestKey = matchId ? `${matchId}:${cycle}:${innings}` : null;
  const shouldFetch = Boolean(matchId && completed && aiEnabled !== false);
  const [state, setState] = useState<SummaryFetchState | null>(null);

  useEffect(() => {
    if (!shouldFetch || !matchId || !requestKey) {
      return;
    }
    const controller = new AbortController();
    let cancelled = false;

    api
      .getInningsSummary(matchId, innings, cycle, controller.signal)
      .then((res) => {
        if (cancelled) return;
        setState({ key: requestKey, loading: false, data: res, failed: false });
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setState({ key: requestKey, loading: false, data: null, failed: true });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [shouldFetch, matchId, requestKey, innings, cycle]);

  if (!shouldFetch || !requestKey) {
    return null;
  }

  // Strictly ignore any state belonging to a different match/cycle/innings.
  const current = state?.key === requestKey ? state : null;

  if (!current || current.loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="kb-card flex items-center gap-2.5 border-ai/20 bg-canvas-subtle/50 px-4 py-3 text-xs text-text-secondary"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-ai" aria-hidden="true" />
        <span>Generating AI innings recap…</span>
      </div>
    );
  }

  if (current.data?.status === "ready" && current.data.summary) {
    const { summary } = current.data;
    return (
      <article
        aria-label={`AI recap for innings ${innings}`}
        className="kb-card overflow-hidden border-ai/25"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-2.5">
          <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-text-primary">
            <Sparkles className="h-3.5 w-3.5 text-ai" aria-hidden="true" />
            <span>Innings {innings} Recap</span>
          </div>
          <span className="kb-badge kb-badge-neutral px-2 py-0.5 text-[10px]">
            AI-generated
          </span>
        </div>

        <div className="space-y-3 p-4">
          <div>
            <h3 className="font-display text-sm font-semibold text-text-primary">
              {summary.headline}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-text-secondary">
              {summary.overview}
            </p>
          </div>

          <dl className="grid gap-2.5 sm:grid-cols-2">
            <div className="kb-inset px-3 py-2">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                Batting
              </dt>
              <dd className="mt-1 text-xs leading-relaxed text-text-secondary">
                {summary.batting}
              </dd>
            </div>
            <div className="kb-inset px-3 py-2">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                Bowling
              </dt>
              <dd className="mt-1 text-xs leading-relaxed text-text-secondary">
                {summary.bowling}
              </dd>
            </div>
          </dl>

          {summary.turningPoints && (
            <div className="kb-inset px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-[0.06em] text-text-muted">
                Partnerships &amp; Turning Points
              </p>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                {summary.turningPoints}
              </p>
            </div>
          )}
        </div>
      </article>
    );
  }

  // Fallback: keep the deterministic 3-highlight strip above cleanly visible.
  if (
    current.failed ||
    current.data?.status === "fallback"
  ) {
    return (
      <p className="px-1 text-[11px] text-text-muted">
        AI recap unavailable for innings {innings} — showing deterministic match highlights.
      </p>
    );
  }

  return null;
}
