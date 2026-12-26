import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { AlertCircle, ArrowLeft, RefreshCw, WifiOff } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import type { CapabilitiesResponse } from "@krikbuzz/shared";
import { AskMatchPanel } from "../components/AskMatchPanel.tsx";
import { BallFeed } from "../components/BallFeed.tsx";
import { ChatPanel } from "../components/ChatPanel.tsx";
import { InningsHistoryPanel } from "../components/InningsHistoryPanel.tsx";
import { MatchFigures } from "../components/MatchFigures.tsx";
import { PredictionsPanel } from "../components/PredictionsPanel.tsx";
import { ScoreboardHeader } from "../components/ScoreboardHeader.tsx";
import { WicketAlertsButton } from "../components/WicketAlertsButton.tsx";
import { useMatchStream } from "../hooks/useMatchStream.ts";
import { api } from "../lib/api.ts";
import { deriveLiveMatchView } from "../lib/matchState.ts";
import {
  loadScorecardSnapshot,
  saveScorecardSnapshot,
} from "../lib/scorecardCache.ts";

type MobileTab = "live" | "predict" | "chat" | "ask";
type DesktopRailTab = "predict" | "chat" | "ask";

export function MatchPage() {
  const { id } = useParams<{ id: string }>();
  if (!id) {
    return null;
  }
  return <MatchView key={id} id={id} />;
}

function subscribeMediaQuery(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const mql = window.matchMedia("(min-width: 1024px)");
  mql.addEventListener("change", onStoreChange);
  return () => mql.removeEventListener("change", onStoreChange);
}

function getIsDesktopSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(min-width: 1024px)").matches;
}

function useIsDesktop(): boolean {
  return useSyncExternalStore(
    subscribeMediaQuery,
    getIsDesktopSnapshot,
    () => false,
  );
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
  const isDesktop = useIsDesktop();
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const mobileTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const railTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectMobileTab = (key: MobileTab) => {
    setMobileTab(key);
    if (key !== "live") {
      setRailTab(key);
    }
  };

  const selectRailTab = (key: DesktopRailTab) => {
    setRailTab(key);
    setMobileTab(key);
  };

  // Persist last successfully loaded live scorecard for offline viewing (never shown as live).
  useEffect(() => {
    if (!loading && !error && matchMeta) {
      saveScorecardSnapshot(id, matchMeta, stream.orderedBalls);
    }
  }, [id, loading, error, matchMeta, stream.orderedBalls]);

  const cachedSnapshot = useMemo(() => {
    if (!error && matchMeta) return null;
    return loadScorecardSnapshot(id);
  }, [id, error, matchMeta]);

  const cachedDerived = useMemo(() => {
    if (!cachedSnapshot) return null;
    return deriveLiveMatchView(cachedSnapshot.match, cachedSnapshot.balls);
  }, [cachedSnapshot]);

  const showingOfflineSnapshot = Boolean(
    (!matchMeta || error) && cachedSnapshot && cachedDerived,
  );
  const displayMatch = showingOfflineSnapshot ? cachedSnapshot!.match : matchMeta;
  const displayDerived = showingOfflineSnapshot ? cachedDerived : derived;
  const displayBalls = showingOfflineSnapshot
    ? cachedSnapshot!.balls
    : stream.orderedBalls;
  const displayWsStatus = showingOfflineSnapshot ? "disconnected" : wsStatus;

  const mobileTabs = [
    ["live", "Live"],
    ["predict", "Predict"],
    ["chat", "Chat"],
    ["ask", "Ask AI"],
  ] as const;

  const railTabs = [
    ["predict", "Predict"],
    ["chat", "Chat"],
    ["ask", "Ask AI"],
  ] as const;

  const handleRovingTabKeyDown = <T extends string>(
    e: KeyboardEvent<HTMLButtonElement>,
    items: ReadonlyArray<readonly [T, string]>,
    idx: number,
    refs: Array<HTMLButtonElement | null>,
    select: (key: T) => void,
  ) => {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = items.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = items[nextIdx]?.[0];
    if (target) {
      select(target);
      refs[nextIdx]?.focus();
    }
  };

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

  const firstInningsBattingTeam = displayDerived
    ? displayBalls.find(
        (b) => b.cycle === displayDerived.activeCycle && b.innings === 1,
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
        <div className="flex flex-wrap items-center gap-2">
          {displayMatch && !showingOfflineSnapshot && (
            <WicketAlertsButton
              matchId={displayMatch.id}
              serverEnabled={capabilities?.wicketPush}
            />
          )}
          {stream.wsError && (
            <span role="alert" className="kb-badge kb-badge-warning max-w-full truncate">
              {stream.wsError}
            </span>
          )}
        </div>
      </div>

      {loading && !displayMatch ? (
        <div className="space-y-5" aria-busy="true" aria-label="Loading match">
          <div className="kb-card h-48 animate-pulse" />
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="kb-card h-72 animate-pulse lg:col-span-8" />
            <div className="kb-card h-72 animate-pulse lg:col-span-4" />
          </div>
        </div>
      ) : !displayMatch || !displayDerived ? (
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
          {showingOfflineSnapshot && cachedSnapshot && (
            <div
              role="status"
              className="kb-card flex flex-col items-start justify-between gap-3 border-warning/40 bg-warning-soft/75 px-4 py-3 text-xs text-[#efd08e] sm:flex-row sm:items-center"
            >
              <div className="flex items-start gap-2.5">
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  <strong className="font-semibold text-text-primary">
                    Offline snapshot · Not live.
                  </strong>{" "}
                  Showing last saved scorecard from{" "}
                  <span className="font-mono tabular-nums">
                    {new Date(cachedSnapshot.savedAt).toLocaleString()}
                  </span>
                  . Reconnect to resume live updates.
                </span>
              </div>
              <button
                type="button"
                onClick={retry}
                className="kb-btn kb-btn-secondary min-h-[36px] shrink-0 border-warning/40 px-3 text-xs text-text-primary"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Retry live
              </button>
            </div>
          )}

          <ScoreboardHeader
            match={displayMatch}
            state={displayDerived.state}
            activeCycle={displayDerived.activeCycle}
            recentBalls={displayBalls.slice(-8)}
            wsStatus={displayWsStatus}
            firstInningsBattingTeam={firstInningsBattingTeam}
          />

          {/* Mobile segmented tab bar */}
          <div
            role="tablist"
            aria-label="Match sections"
            className="grid grid-cols-4 gap-1 rounded-full border border-border-subtle bg-canvas-subtle p-1 lg:hidden"
          >
            {mobileTabs.map(([key, label], idx) => (
              <button
                key={key}
                id={`match-mobile-tab-${key}`}
                ref={(el) => {
                  mobileTabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                tabIndex={mobileTab === key ? 0 : -1}
                aria-selected={mobileTab === key}
                aria-controls={`match-panel-${key}`}
                onClick={() => selectMobileTab(key)}
                onKeyDown={(e) =>
                  handleRovingTabKeyDown(
                    e,
                    mobileTabs,
                    idx,
                    mobileTabRefs.current,
                    selectMobileTab,
                  )
                }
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
              id="match-panel-live"
              role={isDesktop ? undefined : "tabpanel"}
              aria-labelledby={isDesktop ? undefined : "match-mobile-tab-live"}
              className={`min-w-0 space-y-5 lg:col-span-8 ${
                mobileTab === "live" ? "block" : "hidden lg:block"
              }`}
            >
              <MatchFigures
                key={displayDerived.activeCycle}
                matchId={displayMatch.id}
                balls={displayBalls}
                cycle={displayDerived.activeCycle}
                innings={displayDerived.state.innings}
                innings1Score={displayDerived.state.innings1}
                innings2Score={displayDerived.state.innings2}
                striker={displayDerived.state.striker}
                nonStriker={displayDerived.state.nonStriker}
                matchCompleted={displayDerived.state.isCycleComplete}
                aiSummaryEnabled={capabilities?.askMatch}
              />
              {!showingOfflineSnapshot && (
                <InningsHistoryPanel
                  matchId={displayMatch.id}
                  activeCycle={displayDerived.activeCycle}
                  currentInnings={displayDerived.state.innings}
                />
              )}
              <BallFeed
                balls={displayBalls}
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
                {railTabs.map(([key, label], idx) => (
                  <button
                    key={key}
                    id={`match-rail-tab-${key}`}
                    ref={(el) => {
                      railTabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    tabIndex={railTab === key ? 0 : -1}
                    aria-selected={railTab === key}
                    aria-controls={`match-panel-${key}`}
                    onClick={() => selectRailTab(key)}
                    onKeyDown={(e) =>
                      handleRovingTabKeyDown(
                        e,
                        railTabs,
                        idx,
                        railTabRefs.current,
                        selectRailTab,
                      )
                    }
                    className={`kb-pill-tab min-h-[38px] w-full px-2 text-xs ${
                      railTab === key ? "kb-pill-tab-active" : ""
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div
                id="match-panel-predict"
                role="tabpanel"
                aria-labelledby={
                  isDesktop ? "match-rail-tab-predict" : "match-mobile-tab-predict"
                }
                className={
                  mobileTab === "predict"
                    ? "block"
                    : railTab === "predict"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <PredictionsPanel
                  matchId={displayMatch.id}
                  activeCycle={displayDerived.activeCycle}
                  expectedOver={
                    showingOfflineSnapshot ? null : displayDerived.expectedPredictionOver
                  }
                  leaderboardVersion={stream.leaderboardVersion}
                />
              </div>

              <div
                id="match-panel-chat"
                role="tabpanel"
                aria-labelledby={
                  isDesktop ? "match-rail-tab-chat" : "match-mobile-tab-chat"
                }
                className={
                  mobileTab === "chat"
                    ? "block"
                    : railTab === "chat"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <ChatPanel
                  matchId={displayMatch.id}
                  messages={stream.chatMessages}
                  onMessageAccepted={appendAcceptedChat}
                  moderationConfigured={capabilities?.chatModeration}
                />
              </div>

              <div
                id="match-panel-ask"
                role="tabpanel"
                aria-labelledby={
                  isDesktop ? "match-rail-tab-ask" : "match-mobile-tab-ask"
                }
                className={
                  mobileTab === "ask"
                    ? "block"
                    : railTab === "ask"
                      ? "hidden lg:block"
                      : "hidden"
                }
              >
                <AskMatchPanel
                  matchId={displayMatch.id}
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
