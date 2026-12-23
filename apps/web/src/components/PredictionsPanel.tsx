import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, Lock, Trophy } from "lucide-react";
import { PREDICTION_BUCKETS, type PredictionBucket } from "@krikbuzz/shared";
import {
  api,
  ApiError,
  type LeaderboardEntry,
  type PredictionRecord,
} from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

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
  } | null>(null);

  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState<string | null>(null);

  const targetKey = expectedOver
    ? `${activeCycle}:${expectedOver.innings}:${expectedOver.over}`
    : null;
  const submittedForCurrent = targetKey ? submittedByKey[targetKey] : undefined;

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
      setSubmittedByKey((prev) => ({ ...prev, [key]: res.prediction }));
      setFeedback({
        type: "success",
        text: `Locked in "${res.prediction.bucket}" for Innings ${res.prediction.innings}, Over ${res.prediction.over + 1}.`,
        forKey: key,
      });
      setSelectedBucket(null);
    } catch (err) {
      setFeedback({
        type: "error",
        text:
          err instanceof ApiError
            ? err.message
            : "Could not submit prediction right now.",
        forKey: targetKey,
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-white/[0.08] bg-[#111720] p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white">Predict Next Over</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              10 pts exact · 3 pts adjacent · locks on first ball
            </p>
          </div>
          {expectedOver ? (
            <span className="shrink-0 whitespace-nowrap rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300 tabular-nums">
              Inn {expectedOver.innings} · Ov {expectedOver.over + 1}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-semibold text-slate-400">
              <Lock className="h-3 w-3" aria-hidden="true" />
              Locked
            </span>
          )}
        </div>

        {!expectedOver ? (
          <div className="mt-3 rounded-lg border border-white/[0.06] bg-[#0A0E13]/70 p-3 text-xs text-slate-400">
            Predictions are locked right now. The next eligible over will unlock automatically.
          </div>
        ) : submittedForCurrent ? (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
            <span>
              You predicted <strong className="font-mono">{submittedForCurrent.bucket}</strong>{" "}
              runs for Innings {submittedForCurrent.innings}, Over{" "}
              {submittedForCurrent.over + 1}. Good luck!
            </span>
          </div>
        ) : (
          <div className="mt-3 space-y-3">
            <div
              role="radiogroup"
              aria-label="Predicted runs bucket"
              className="grid grid-cols-3 gap-2"
            >
              {PREDICTION_BUCKETS.map((bucket) => {
                const active = selectedBucket === bucket;
                return (
                  <button
                    key={bucket}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      setSelectedBucket(bucket);
                      setFeedback(null);
                    }}
                    className={`min-h-[44px] rounded-lg border font-mono text-sm font-bold tabular-nums transition ${
                      active
                        ? "border-emerald-400 bg-emerald-500/20 text-emerald-200"
                        : "border-white/[0.1] bg-[#0A0E13] text-slate-300 hover:border-white/25 hover:text-white"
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
                className="flex min-h-[42px] w-full items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20"
              >
                Log in as a fan to predict
              </button>
            ) : user.role !== "fan" ? (
              <p className="rounded-lg border border-white/[0.06] bg-[#0A0E13]/70 px-3 py-2 text-xs text-slate-400">
                Predictions are reserved for fan accounts.
              </p>
            ) : (
              <button
                type="button"
                disabled={!selectedBucket || submitting}
                onClick={() => void handleSubmit()}
                className="flex min-h-[42px] w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 text-sm font-semibold text-[#062016] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-white/[0.08] disabled:text-slate-500"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                Submit prediction
              </button>
            )}
          </div>
        )}

        {feedback && feedback.forKey === targetKey && (
          <div
            role={feedback.type === "error" ? "alert" : "status"}
            className={`mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
              feedback.type === "error"
                ? "border-red-500/30 bg-red-500/10 text-red-200"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
            }`}
          >
            {feedback.type === "error" ? (
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>

      {/* Leaderboard */}
      <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#111720]">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
            <Trophy className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
            Leaderboard
          </div>
          <span className="text-[11px] text-slate-500">All cycles</span>
        </div>

        {lbLoading ? (
          <div className="space-y-2 p-4" aria-busy="true">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-8 animate-pulse rounded bg-white/[0.04]" />
            ))}
          </div>
        ) : lbError ? (
          <div role="alert" className="p-4 text-xs text-red-300">
            {lbError}
          </div>
        ) : leaderboard.length === 0 ? (
          <div className="p-5 text-center text-xs text-slate-500">
            No settled predictions yet. Be the first on the board!
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.05] text-[10px] uppercase tracking-wider text-slate-500">
                  <th className="px-3.5 py-2 font-medium">#</th>
                  <th className="px-2 py-2 font-medium">Fan</th>
                  <th className="px-2 py-2 text-right font-medium">Exact</th>
                  <th className="px-3.5 py-2 text-right font-medium">Pts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {leaderboard.slice(0, 15).map((entry) => {
                  const isMe = user?.id === entry.userId;
                  return (
                    <tr
                      key={entry.userId}
                      className={isMe ? "bg-emerald-500/10" : "hover:bg-white/[0.02]"}
                    >
                      <td className="px-3.5 py-2 font-mono font-bold text-slate-400 tabular-nums">
                        {entry.rank}
                      </td>
                      <td className="max-w-[130px] truncate px-2 py-2 font-medium text-white">
                        {entry.name}
                        {isMe && (
                          <span className="ml-1 text-[10px] text-emerald-400">(you)</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right font-mono text-slate-400 tabular-nums">
                        {entry.exactHits}
                      </td>
                      <td className="px-3.5 py-2 text-right font-mono font-bold text-emerald-300 tabular-nums">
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
