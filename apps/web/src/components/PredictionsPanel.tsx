import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { AlertCircle, CheckCircle2, Loader2, Lock, Trophy } from "lucide-react";
import { PREDICTION_BUCKETS, type PredictionBucket } from "@krikbuzz/shared";
import {
  api,
  ApiError,
  type LeaderboardEntry,
  type PredictionRecord,
} from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

function getRankBadgeClass(rank: number): string {
  if (rank === 1) {
    return "border-warning/45 bg-warning-soft text-[#f0cf89]";
  }
  if (rank === 2) {
    return "border-white/25 bg-white/10 text-text-primary";
  }
  if (rank === 3) {
    return "border-[#c48f65]/40 bg-[#c48f65]/15 text-[#e2b48d]";
  }
  return "border-transparent bg-transparent text-text-muted";
}

export function PredictionsPanel({
  matchId,
  activeCycle,
  expectedOver,
  leaderboardVersion,
}: {
  matchId: string;
  activeCycle: number;
  expectedOver: { innings: 1 | 2; over: number } | null;
  leaderboardVersion: number;
}) {
  const { user, openAuthModal } = useAuthStore();
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket | null>(null);
  const [submittedByKey, setSubmittedByKey] = useState<Record<string, PredictionRecord>>({});
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: "error" | "success";
    text: string;
    forKey: string | null;
    userId: string | null;
  } | null>(null);

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState<string | null>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleBucketKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = PREDICTION_BUCKETS.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % count;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextBucket = PREDICTION_BUCKETS[nextIdx];
    if (nextBucket) {
      setSelectedBucket(nextBucket);
      setFeedback(null);
      radioRefs.current[nextIdx]?.focus();
    }
  };

  const targetKey = expectedOver
    ? `${activeCycle}:${expectedOver.innings}:${expectedOver.over}`
    : null;
  const submittedForCurrent =
    user && targetKey ? submittedByKey[`${user.id}:${targetKey}`] : undefined;

  useEffect(() => {
    let cancelled = false;
    if (!user || user.role !== "fan") {
      return;
    }

    const loadMine = async () => {
      try {
        const res = await api.getMyPredictions(matchId, activeCycle);
        if (cancelled) return;
        const restored: Record<string, PredictionRecord> = {};
        for (const prediction of res.predictions) {
          const key = `${prediction.userId}:${prediction.cycle}:${prediction.innings}:${prediction.over}`;
          restored[key] = prediction;
        }
        setSubmittedByKey((prev) => ({ ...prev, ...restored }));
      } catch {
        // Keep panel usable even if restoration fails temporarily.
      }
    };
    void loadMine();

    return () => {
      cancelled = true;
    };
  }, [matchId, activeCycle, user]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await api.getLeaderboard(matchId);
        if (!cancelled) {
          setLeaderboard(res.leaderboard);
          setLbError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setLbError(
            err instanceof Error ? err.message : "Unable to load leaderboard.",
          );
        }
      } finally {
        if (!cancelled) setLbLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [matchId, leaderboardVersion]);

  async function handleSubmit() {
    if (!expectedOver || !selectedBucket) return;
    if (!user) {
      openAuthModal("login");
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await api.submitPrediction(matchId, {
        innings: expectedOver.innings,
        over: expectedOver.over,
        bucket: selectedBucket,
      });
      const key = `${res.prediction.cycle}:${res.prediction.innings}:${res.prediction.over}`;
      setSubmittedByKey((prev) => ({ ...prev, [`${res.prediction.userId}:${key}`]: res.prediction }));
      setFeedback({
        type: "success",
        text: `Locked in "${res.prediction.bucket}" for Innings ${res.prediction.innings}, Over ${res.prediction.over + 1}.`,
        forKey: key,
        userId: res.prediction.userId,
      });
      setSelectedBucket(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const res = await api.getMyPredictions(matchId, activeCycle);
          const restored: Record<string, PredictionRecord> = {};
          for (const prediction of res.predictions) {
            const key = `${prediction.userId}:${prediction.cycle}:${prediction.innings}:${prediction.over}`;
            restored[key] = prediction;
          }
          setSubmittedByKey((prev) => ({ ...prev, ...restored }));
        } catch {
          // Fall through to showing the server conflict message.
        }
      }
      setFeedback({
        type: "error",
        text:
          err instanceof ApiError
            ? err.message
            : "Could not submit prediction right now.",
        forKey: targetKey,
        userId: user.id,
      });
    } finally {
      setSubmitting(false);
    }
  }

  // Count how many displayed entries share each rank/points value so ties are explicit.
  const rankCounts = new Map<number, number>();
  for (const entry of leaderboard) {
    rankCounts.set(entry.rank, (rankCounts.get(entry.rank) ?? 0) + 1);
  }

  return (
    <div className="space-y-4">
      <div className="kb-card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-display text-sm font-bold text-text-primary">
              Predict Next Over
            </h3>
            <p className="mt-0.5 text-xs text-text-secondary">
              10 pts exact · 3 pts adjacent · locks on first ball
            </p>
          </div>
          {expectedOver ? (
            <span className="kb-badge kb-badge-live shrink-0 font-mono tabular-nums">
              Inn {expectedOver.innings} · Ov {expectedOver.over + 1}
            </span>
          ) : (
            <span className="kb-badge kb-badge-neutral shrink-0">
              <Lock className="h-3 w-3" aria-hidden="true" />
              Locked
            </span>
          )}
        </div>

        {!expectedOver ? (
          <div className="kb-inset mt-4 p-3.5 text-xs leading-relaxed text-text-secondary">
            Predictions are locked right now. The next eligible over will unlock automatically.
          </div>
        ) : submittedForCurrent ? (
          <div className="kb-inset mt-4 flex items-start gap-2.5 border-accent-border bg-accent-soft p-3.5 text-xs text-[#d6e8a9]">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <span>
              You predicted{" "}
              <strong className="font-mono font-bold text-text-primary">
                {submittedForCurrent.bucket}
              </strong>{" "}
              runs for Innings {submittedForCurrent.innings}, Over{" "}
              {submittedForCurrent.over + 1}. Good luck!
            </span>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div
              role="radiogroup"
              aria-label="Predicted runs bucket"
              className="grid grid-cols-3 gap-2"
            >
              {PREDICTION_BUCKETS.map((bucket, idx) => {
                const active = selectedBucket === bucket;
                const isTabStop = active || (selectedBucket === null && idx === 0);
                return (
                  <button
                    key={bucket}
                    ref={(el) => {
                      radioRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={isTabStop ? 0 : -1}
                    aria-checked={active}
                    onClick={() => {
                      setSelectedBucket(bucket);
                      setFeedback(null);
                    }}
                    onKeyDown={(e) => handleBucketKeyDown(e, idx)}
                    className={`min-h-[48px] rounded-xl border font-mono text-sm font-bold tabular-nums transition ${
                      active
                        ? "border-transparent bg-pill-active-bg text-pill-active-fg"
                        : "border-border-subtle bg-canvas-subtle text-text-secondary hover:border-border-strong hover:text-text-primary"
                    }`}
                  >
                    {bucket}
                  </button>
                );
              })}
            </div>

            {!user ? (
              <button
                type="button"
                onClick={() => openAuthModal("login")}
                className="kb-btn kb-btn-primary min-h-[44px] w-full text-xs sm:text-sm"
              >
                Log in as a fan to predict
              </button>
            ) : user.role !== "fan" ? (
              <p className="kb-inset px-3.5 py-2.5 text-xs text-text-secondary">
                Predictions are reserved for fan accounts.
              </p>
            ) : (
              <button
                type="button"
                disabled={!selectedBucket || submitting}
                onClick={() => void handleSubmit()}
                className="kb-btn kb-btn-accent min-h-[44px] w-full text-sm"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                Submit prediction
              </button>
            )}
          </div>
        )}

        {feedback &&
          feedback.forKey === targetKey &&
          feedback.userId === (user?.id ?? null) && (
          <div
            role={feedback.type === "error" ? "alert" : "status"}
            className={`kb-inset mt-3 flex items-start gap-2 px-3 py-2.5 text-xs ${
              feedback.type === "error"
                ? "border-danger/35 bg-danger-soft text-[#f2b3ae]"
                : "border-success/35 bg-success-soft text-[#a8dfa9]"
            }`}
          >
            {feedback.type === "error" ? (
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>

      {/* Leaderboard */}
      <div className="kb-card overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-text-primary">
            <Trophy className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
            Leaderboard
          </div>
          <span className="font-mono text-[11px] text-text-muted">All cycles</span>
        </div>

        {lbLoading ? (
          <div className="space-y-2 p-4" aria-busy="true">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-9 animate-pulse rounded-lg bg-white/[0.04]" />
            ))}
          </div>
        ) : lbError ? (
          <div role="alert" className="p-4 text-xs text-[#f2b3ae]">
            {lbError}
          </div>
        ) : leaderboard.length === 0 ? (
          <div className="px-5 py-8 text-center">
            <p className="text-xs font-medium text-text-secondary">
              No settled predictions yet
            </p>
            <p className="mt-1 text-[11px] text-text-muted">
              Be the first on the board once an over finishes.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] uppercase tracking-[0.05em] text-text-muted">
                  <th className="px-4 py-2 font-medium">#</th>
                  <th className="px-2 py-2 font-medium">Fan</th>
                  <th className="px-2 py-2 text-right font-medium">Exact</th>
                  <th className="px-4 py-2 text-right font-medium">Pts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70">
                {leaderboard.slice(0, 15).map((entry) => {
                  const isMe = user?.id === entry.userId;
                  const isTied = (rankCounts.get(entry.rank) ?? 0) > 1;
                  return (
                    <tr
                      key={entry.userId}
                      className={`transition ${
                        isMe
                          ? "bg-accent-soft"
                          : "hover:bg-surface-elevated/70"
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <span
                          title={isTied ? `Tied for rank ${entry.rank}` : undefined}
                          className={`inline-flex h-6 min-w-[24px] items-center justify-center rounded-full border px-1.5 font-mono text-[11px] font-bold tabular-nums ${getRankBadgeClass(entry.rank)}`}
                        >
                          {isTied ? `=${entry.rank}` : entry.rank}
                        </span>
                      </td>
                      <td className="max-w-[140px] truncate px-2 py-2.5 font-medium text-text-primary">
                        {entry.name}
                        {isMe && (
                          <span className="ml-1.5 text-[11px] font-semibold text-accent">
                            (you)
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono text-text-secondary tabular-nums">
                        {entry.exactHits}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-sm font-bold text-text-primary tabular-nums">
                        {entry.points}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
