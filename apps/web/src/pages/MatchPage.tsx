import { useState } from "react";
import { AlertCircle, ArrowLeft, RefreshCw } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { AskMatchPanel } from "../components/AskMatchPanel.tsx";
import { BallFeed } from "../components/BallFeed.tsx";
import { ChatPanel } from "../components/ChatPanel.tsx";
import { MatchFigures } from "../components/MatchFigures.tsx";
import { PredictionsPanel } from "../components/PredictionsPanel.tsx";
import { ScoreboardHeader } from "../components/ScoreboardHeader.tsx";
import { useMatchStream } from "../hooks/useMatchStream.ts";

type MobileTab = "live" | "predict" | "chat" | "ask";
type DesktopRailTab = "predict" | "chat" | "ask";

export function MatchPage() {
  const { id } = useParams<{ id: string }>();
  if (!id) {
    return null;
  }
  return <MatchView key={id} id={id} />;
}

function MatchView({ id }: { id: string }) {
  const {
    matchMeta,
    derived,
    stream,
    wsStatus,
    loading,
    error,
    retry,
    appendAcceptedChat,
  } = useMatchStream(id);

  const [mobileTab, setMobileTab] = useState<MobileTab>("live");
  const [railTab, setRailTab] = useState<DesktopRailTab>("predict");

  return (
    <main className="mx-auto max-w-7xl space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex items-center justify-between gap-2">
        <Link
          to="/"
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md px-2 text-xs font-medium text-slate-400 transition hover:bg-white/[0.05] hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          All matches
        </Link>
        {stream.wsError && (
          <span
            role="alert"
            className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] text-amber-200"
          >
            {stream.wsError}
          </span>
        )}
      </div>

      {loading && !matchMeta ? (
        <div className="space-y-4" aria-busy="true" aria-label="Loading match">
          <div className="h-44 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720]" />
          <div className="grid gap-4 lg:grid-cols-12">
            <div className="h-64 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720] lg:col-span-8" />
            <div className="h-64 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720] lg:col-span-4" />
          </div>
        </div>
      ) : error || !matchMeta || !derived ? (
        <div
          role="alert"
          className="flex flex-col items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-6 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-2.5 text-sm text-red-200">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Unable to load match</p>
              <p className="mt-0.5 text-xs text-red-200/80">
                {error ?? "Match not found."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={retry}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-red-500/20 px-4 text-xs font-semibold text-red-100 ring-1 ring-red-500/40 transition hover:bg-red-500/30"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : (
        <>
          <ScoreboardHeader
            match={matchMeta}
            state={derived.state}
            activeCycle={derived.activeCycle}
            recentBalls={stream.orderedBalls.slice(-8)}
            wsStatus={wsStatus}
          />

          {/* Mobile segmented tab bar */}
          <div
            role="tablist"
            aria-label="Match sections"
            className="grid grid-cols-4 rounded-xl border border-white/[0.08] bg-[#111720] p-1 lg:hidden"
          >
            {(
              [
                ["live", "Live"],
                ["predict", "Predict"],
                ["chat", "Chat"],
                ["ask", "Ask AI"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={mobileTab === key}
                onClick={() => setMobileTab(key)}
                className={`min-h-[40px] rounded-lg text-xs font-semibold transition ${
                  mobileTab === key
                    ? "bg-emerald-500/18 text-emerald-300"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Primary broadcast column */}
            <div
              className={`space-y-4 lg:col-span-8 ${
                mobileTab === "live" ? "block" : "hidden lg:block"
              }`}
            >
              <MatchFigures
                balls={stream.orderedBalls}
                cycle={derived.activeCycle}
                innings={derived.state.innings}
              />
              <BallFeed balls={stream.orderedBalls} loading={false} />
            </div>

            {/* Interactive fan rail (desktop tabs + mobile tab switch) */}
            <aside
              aria-label="Fan interactions"
              className={`space-y-3 lg:col-span-4 ${
                mobileTab === "live" ? "hidden lg:block" : "block"
              }`}
            >
              <div
                role="tablist"
                aria-label="Fan panels"
                className="hidden grid-cols-3 rounded-xl border border-white/[0.08] bg-[#111720] p-1 lg:grid"
              >
                {(
                  [
                    ["predict", "Predict"],
                    ["chat", "Chat"],
                    ["ask", "Ask AI"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={railTab === key}
                    onClick={() => setRailTab(key)}
                    className={`min-h-[38px] rounded-lg text-xs font-semibold transition ${
                      railTab === key
                        ? "bg-white/[0.09] text-white"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div
                className={
                  mobileTab === "predict"
                    ? "block"
                    : railTab === "predict"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <PredictionsPanel
                  matchId={matchMeta.id}
                  activeCycle={derived.activeCycle}
                  expectedOver={derived.expectedPredictionOver}
                  leaderboardVersion={stream.leaderboardVersion}
                />
              </div>

              <div
                className={
                  mobileTab === "chat"
                    ? "block"
                    : railTab === "chat"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <ChatPanel
                  matchId={matchMeta.id}
                  messages={stream.chatMessages}
                  onMessageAccepted={appendAcceptedChat}
                />
              </div>

              <div
                className={
                  mobileTab === "ask"
                    ? "block"
                    : railTab === "ask"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <AskMatchPanel matchId={matchMeta.id} />
              </div>
            </aside>
          </div>
        </>
      )}
    </main>
  );
}
