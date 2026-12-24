import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ChatMessageRecord, type MatchScoreboardView } from "../lib/api.ts";
import { MatchSocketClient } from "../lib/matchSocket.ts";
import {
  applyBallEvent,
  applyChatEvent,
  applyCommentaryEvent,
  applyLeaderboardEvent,
  createEmptyMatchStreamState,
  deriveLiveMatchView,
  mergeBallsSnapshot,
  type MatchStreamState,
  type MatchWsStatus,
} from "../lib/matchState.ts";

const FALLBACK_BASE_DELAY_MS = 4_000;
const FALLBACK_MAX_DELAY_MS = 30_000;
const FOREGROUND_RESUME_DEDUPE_MS = 500;
const STALE_RETRY_DELAY_MS = 5_000;

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function useMatchStream(matchId: string | undefined) {
  const [matchMeta, setMatchMeta] = useState<MatchScoreboardView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<MatchWsStatus>("disconnected");
  const [stream, setStream] = useState<MatchStreamState>(createEmptyMatchStreamState);

  const generationRef = useRef(0);
  const lastSeqRef = useRef(0);
  const matchMetaRef = useRef<MatchScoreboardView | null>(null);
  const wsStatusRef = useRef<MatchWsStatus>("disconnected");
  const isOfflineRef = useRef(isBrowserOffline());
  const socketRef = useRef<MatchSocketClient | null>(null);
  const catchUpInFlightGenRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const fallbackAttemptRef = useRef(0);
  const lastResumeAtRef = useRef(0);
  const scheduleFallbackPollRef = useRef<(id: string, gen: number) => void>(
    () => undefined,
  );

  const advanceLastSeq = useCallback((seq: number) => {
    if (seq > lastSeqRef.current) {
      lastSeqRef.current = seq;
    }
  }, []);

  const clearFallbackPoll = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  /**
   * Non-overlapping, generation-scoped catch-up fetch used on:
   * - initial mount & `retry()`
   * - `online`, `visibilitychange` (visible), and `pageshow` (bfcache restore)
   * - conservative WebSocket staleness check (verifies whether server has newer balls)
   * - guarded HTTP fallback polling with exponential backoff (4s -> 8s -> 16s -> 30s)
   */
  const runCatchUp = useCallback(
    async (
      id: string,
      gen: number,
      options: { showLoadingOnMissingMeta?: boolean; recycleIfMissed?: boolean } = {},
    ): Promise<"missed" | "healthy" | "skipped" | "error"> => {
      if (gen !== generationRef.current) return "skipped";
      if (catchUpInFlightGenRef.current === gen) return "skipped";
      catchUpInFlightGenRef.current = gen;

      if (options.showLoadingOnMissingMeta && matchMetaRef.current === null) {
        setLoading(true);
        setError(null);
      }

      let foundMissedBalls = false;
      let outcome: "missed" | "healthy" | "error" = "healthy";
      try {
        if (matchMetaRef.current === null) {
          // Recover match metadata + balls first; only request chat history AFTER
          // match metadata succeeds so unreachable APIs don't receive wasted chat calls.
          const [matchRes, ballsRes] = await Promise.all([
            api.getMatch(id),
            api.getBalls(id, 0),
          ]);
          if (gen !== generationRef.current) return "skipped";

          fallbackAttemptRef.current = 0;
          const prevSeq = lastSeqRef.current;
          let maxIncoming = prevSeq;
          for (const b of ballsRes.balls) {
            if (b.seq > maxIncoming) maxIncoming = b.seq;
          }
          foundMissedBalls = maxIncoming > prevSeq;
          // Advance synchronously BEFORE scheduling React state update.
          advanceLastSeq(maxIncoming);

          matchMetaRef.current = matchRes.match;
          setMatchMeta(matchRes.match);
          setError(null);
          setStream((prev) => mergeBallsSnapshot(prev, ballsRes.balls));

          // Now hydrate approved chat history without blocking or delaying scoreboard.
          void api
            .getChatHistory(id, 50)
            .then((chatRes) => {
              if (gen !== generationRef.current || chatRes.messages.length === 0) {
                return;
              }
              setStream((prev) => {
                let next = prev;
                for (const msg of chatRes.messages) {
                  next = applyChatEvent(next, msg);
                }
                return next;
              });
            })
            .catch(() => undefined);
        } else {
          const since = lastSeqRef.current;
          const ballsRes = await api.getBalls(id, since);
          if (gen !== generationRef.current) return "skipped";

          fallbackAttemptRef.current = 0;
          if (ballsRes.balls.length > 0) {
            let maxIncoming = since;
            for (const b of ballsRes.balls) {
              if (b.seq > maxIncoming) maxIncoming = b.seq;
            }
            foundMissedBalls = maxIncoming > since;
            // Advance synchronously BEFORE scheduling React state update and reconnectNow().
            advanceLastSeq(maxIncoming);
            setStream((prev) => mergeBallsSnapshot(prev, ballsRes.balls));
          }
        }

        outcome = foundMissedBalls ? "missed" : "healthy";

        // Objective zombie detection: ONLY recycle an OPEN socket when HTTP
        // proves newer deliveries exist that the socket failed to deliver.
        if (options.recycleIfMissed && foundMissedBalls && socketRef.current?.isOpen()) {
          socketRef.current.reconnectNow();
        } else if (options.recycleIfMissed && !foundMissedBalls && socketRef.current?.isOpen()) {
          socketRef.current.markHealthy();
        }
      } catch (err) {
        if (gen !== generationRef.current) return "skipped";
        outcome = "error";
        fallbackAttemptRef.current = Math.min(fallbackAttemptRef.current + 1, 10);
        if (matchMetaRef.current === null) {
          setError(
            err instanceof Error ? err.message : "Failed to load match data.",
          );
        }
      } finally {
        if (catchUpInFlightGenRef.current === gen) {
          catchUpInFlightGenRef.current = null;
        }
        if (gen === generationRef.current) {
          setLoading(false);
        }
      }

      return outcome;
    },
    [advanceLastSeq],
  );

  const scheduleFallbackPoll = useCallback(
    (id: string, gen: number) => {
      if (
        gen !== generationRef.current ||
        isOfflineRef.current ||
        wsStatusRef.current === "connected" ||
        (typeof document !== "undefined" && document.hidden) ||
        isBrowserOffline()
      ) {
        clearFallbackPoll();
        return;
      }

      // Keep an already-armed fallback timer alive so repeated "reconnecting"
      // status updates during WS backoff never starve the HTTP fallback poll.
      if (fallbackTimerRef.current !== null) {
        return;
      }

      const delayMs = Math.min(
        FALLBACK_MAX_DELAY_MS,
        FALLBACK_BASE_DELAY_MS * Math.pow(2, fallbackAttemptRef.current),
      );

      fallbackTimerRef.current = window.setTimeout(() => {
        fallbackTimerRef.current = null;
        if (
          gen !== generationRef.current ||
          isOfflineRef.current ||
          wsStatusRef.current === "connected" ||
          (typeof document !== "undefined" && document.hidden) ||
          isBrowserOffline()
        ) {
          return;
        }
        void runCatchUp(id, gen).finally(() => {
          scheduleFallbackPollRef.current(id, gen);
        });
      }, delayMs);
    },
    [clearFallbackPoll, runCatchUp],
  );

  useEffect(() => {
    scheduleFallbackPollRef.current = scheduleFallbackPoll;
  }, [scheduleFallbackPoll]);

  useEffect(() => {
    if (!matchId) return;

    const gen = generationRef.current + 1;
    generationRef.current = gen;
    const isCurrent = () => gen === generationRef.current;

    lastSeqRef.current = 0;
    matchMetaRef.current = null;
    wsStatusRef.current = "disconnected";
    isOfflineRef.current = isBrowserOffline();
    catchUpInFlightGenRef.current = null;
    fallbackAttemptRef.current = 0;
    lastResumeAtRef.current = 0;

    const updateStatus = (status: MatchWsStatus) => {
      if (!isCurrent()) return;
      wsStatusRef.current = status;
      setWsStatus(status);
      if (status === "connected") {
        fallbackAttemptRef.current = 0;
        clearFallbackPoll();
      } else if (
        !isOfflineRef.current &&
        !isBrowserOffline() &&
        (typeof document === "undefined" || !document.hidden)
      ) {
        scheduleFallbackPoll(matchId, gen);
      }
    };

    const start = async () => {
      // Reset state cleanly for matchId changes inside async flow (avoids sync setState in effect).
      await Promise.resolve();
      if (!isCurrent()) return;
      setMatchMeta(null);
      setStream(createEmptyMatchStreamState());
      setError(null);
      setLoading(true);

      if (!isOfflineRef.current) {
        await runCatchUp(matchId, gen, { showLoadingOnMissingMeta: true });
      } else {
        setLoading(false);
        setError("You appear to be offline.");
      }
      if (!isCurrent()) return;

      const client = new MatchSocketClient(matchId, {
        getLastBallSeq: () => lastSeqRef.current,
        onStatusChange: updateStatus,
        onBall: (event) => {
          if (!isCurrent()) return;
          // Advance synchronously BEFORE scheduling React state update.
          advanceLastSeq(event.seq);
          setStream((prev) => applyBallEvent(prev, event));
        },
        onCommentary: (event) => {
          if (!isCurrent()) return;
          setStream((prev) => applyCommentaryEvent(prev, event));
        },
        onChat: (event) => {
          if (!isCurrent()) return;
          setStream((prev) => applyChatEvent(prev, event));
        },
        onLeaderboard: (event) => {
          if (!isCurrent()) return;
          setStream((prev) => applyLeaderboardEvent(prev, event));
        },
        onError: (message) => {
          if (!isCurrent()) return;
          setStream((prev) => ({ ...prev, wsError: message }));
        },
        onStaleCheck: () => {
          if (!isCurrent()) return;
          void runCatchUp(matchId, gen, { recycleIfMissed: true }).then((result) => {
            if (!isCurrent()) return;
            if (result === "skipped") {
              socketRef.current?.rescheduleStaleCheck(STALE_RETRY_DELAY_MS);
            }
          });
        },
      });

      socketRef.current = client;
      client.connect();
    };

    const handleOnline = () => {
      if (!isCurrent()) return;
      isOfflineRef.current = false;
      fallbackAttemptRef.current = 0;
      void runCatchUp(matchId, gen);
      socketRef.current?.reconnectNow();
    };

    const handleOffline = () => {
      if (!isCurrent()) return;
      isOfflineRef.current = true;
      clearFallbackPoll();
      socketRef.current?.handleOffline();
      clearFallbackPoll();
    };

    const handleForegroundResume = () => {
      if (!isCurrent()) return;
      const now = Date.now();
      // Deduplicate rapid visibilitychange + pageshow pairs on mobile wake/bfcache.
      if (now - lastResumeAtRef.current < FOREGROUND_RESUME_DEDUPE_MS) {
        return;
      }
      lastResumeAtRef.current = now;

      if (isBrowserOffline()) {
        handleOffline();
        return;
      }
      isOfflineRef.current = false;

      const client = socketRef.current;
      if (!client) {
        void runCatchUp(matchId, gen);
        return;
      }
      if (client.isConnecting()) {
        // Do not tear down an actively connecting handshake.
        void runCatchUp(matchId, gen);
      } else if (!client.isOpen()) {
        void runCatchUp(matchId, gen);
        client.reconnectNow();
      } else {
        client.resumeWatchdog();
        // Verify via HTTP first; only recycle socket if missed balls exist.
        void runCatchUp(matchId, gen, { recycleIfMissed: true }).then((result) => {
          if (!isCurrent()) return;
          if (result === "skipped") {
            socketRef.current?.rescheduleStaleCheck(STALE_RETRY_DELAY_MS);
          }
        });
      }
      if (wsStatusRef.current !== "connected") {
        scheduleFallbackPoll(matchId, gen);
      }
    };

    const handleVisibilityChange = () => {
      if (!isCurrent()) return;
      if (document.hidden) {
        clearFallbackPoll();
        socketRef.current?.pauseWatchdog();
      } else {
        handleForegroundResume();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (!isCurrent()) return;
      if (event.persisted || !socketRef.current?.isOpen()) {
        handleForegroundResume();
      }
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pageshow", handlePageShow);

    void start();

    return () => {
      // Advance generation so any in-flight responses/callbacks from this effect are ignored.
      generationRef.current += 1;
      catchUpInFlightGenRef.current = null;
      clearFallbackPoll();
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pageshow", handlePageShow);
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [matchId, runCatchUp, advanceLastSeq, clearFallbackPoll, scheduleFallbackPoll]);

  const retry = useCallback(() => {
    if (!matchId) return;
    isOfflineRef.current = isBrowserOffline();
    fallbackAttemptRef.current = 0;
    const gen = generationRef.current;
    void runCatchUp(matchId, gen, { showLoadingOnMissingMeta: true });
    socketRef.current?.reconnectNow();
  }, [matchId, runCatchUp]);

  const appendAcceptedChat = useCallback((message: ChatMessageRecord) => {
    setStream((prev) => applyChatEvent(prev, message));
  }, []);

  const derived =
    matchMeta !== null
      ? deriveLiveMatchView(matchMeta, stream.orderedBalls)
      : null;

  return {
    matchMeta,
    derived,
    stream,
    wsStatus,
    loading,
    error,
    retry,
    appendAcceptedChat,
  };
}
