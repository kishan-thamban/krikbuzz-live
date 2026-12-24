import { useEffect, useState } from "react";
import { AlertCircle, ArrowLeft, RefreshCw } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import type { CapabilitiesResponse } from "@krikbuzz/shared";
import { AskMatchPanel } from "../components/AskMatchPanel.tsx";
import { BallFeed } from "../components/BallFeed.tsx";
import { ChatPanel } from "../components/ChatPanel.tsx";
import { MatchFigures } from "../components/MatchFigures.tsx";
import { PredictionsPanel } from "../components/PredictionsPanel.tsx";
import { ScoreboardHeader } from "../components/ScoreboardHeader.tsx";
import { useMatchStream } from "../hooks/useMatchStream.ts";
import { api } from "../lib/api.ts";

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
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getCapabilities()
      .then((res) => {
        if (!cancelled) setCapabilities(res);
      })
      .catch(() => {
        if (!cancelled) setCapabilities(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const firstInningsBattingTeam = derived
    ? stream.orderedBalls.find(
        (b) => b.cycle === derived.activeCycle && b.innings === 1,
      )?.battingTeam ?? null
    : null;

  return (
    <main className="mx-auto max-w-[1360px] space-y-5 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/"
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-transparent px-3 text-xs font-medium text-text-secondary transition hover:border-border-subtle hover:bg-surface hover:text-text-primary"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          All matches
        </Link>
        {stream.wsError && (
          <span role="alert" className="kb-badge kb-badge-warning max-w-full truncate">
            {stream.wsError}
          </span>
        )}
      </div>

      {loading && !matchMeta ? (
        <div className="space-y-5" aria-busy="true" aria-label="Loading match">
          <div className="kb-card h-48 animate-pulse" />
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="kb-card h-72 animate-pulse lg:col-span-8" />
            <div className="kb-card h-72 animate-pulse lg:col-span-4" />
          </div>
        </div>
      ) : error || !matchMeta || !derived ? (
        <div
          role="alert"
          className="kb-card flex flex-col items-start justify-between gap-4 border-danger/35 bg-danger-soft p-6 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-3 text-sm text-[#f3b6b1]">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden="true" />
            <div>
              <p className="font-display font-semibold text-text-primary">
                Unable to load match
              </p>
              <p className="mt-0.5 text-xs text-[#e8a7a1]">
                {error ?? "Match not found."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={retry}
            className="kb-btn kb-btn-secondary min-h-[40px] border-danger/40 bg-danger/15 px-4 text-xs text-text-primary hover:bg-danger/25"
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
            firstInningsBattingTeam={firstInningsBattingTeam}
          />

          {/* Mobile segmented tab bar */}
          <div
            role="tablist"
            aria-label="Match sections"
            className="grid grid-cols-4 gap-1 rounded-full border border-border-subtle bg-canvas-subtle p-1 lg:hidden"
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
                className={`kb-pill-tab min-h-[40px] w-full px-1 text-xs ${
                  mobileTab === key ? "kb-pill-tab-active" : ""
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Primary broadcast column */}
            <div
              className={`min-w-0 space-y-5 lg:col-span-8 ${
                mobileTab === "live" ? "block" : "hidden lg:block"
              }`}
            >
              <MatchFigures
                balls={stream.orderedBalls}
                cycle={derived.activeCycle}
                innings={derived.state.innings}
                innings1Score={derived.state.innings1}
                innings2Score={derived.state.innings2}
                striker={derived.state.striker}
                nonStriker={derived.state.nonStriker}
              />
              <BallFeed
                balls={stream.orderedBalls}
                loading={false}
                commentaryEnabled={capabilities?.commentary}
              />
            </div>

            {/* Interactive fan rail (desktop tabs + mobile tab switch — kept mounted) */}
            <aside
              aria-label="Fan interactions"
              className={`min-w-0 space-y-3 lg:sticky lg:top-[80px] lg:col-span-4 lg:self-start ${
                mobileTab === "live" ? "hidden lg:block" : "block"
              }`}
            >
              <div
                role="tablist"
                aria-label="Fan panels"
                className="hidden grid-cols-3 gap-1 rounded-full border border-border-subtle bg-canvas-subtle p-1 lg:grid"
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
                    className={`kb-pill-tab min-h-[38px] w-full px-2 text-xs ${
                      railTab === key ? "kb-pill-tab-active" : ""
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
                  moderationConfigured={capabilities?.chatModeration}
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
                <AskMatchPanel
                  matchId={matchMeta.id}
                  providerConfigured={capabilities?.askMatch}
                />
              </div>
            </aside>
          </div>
        </>
      )}
    </main>
  );
}
