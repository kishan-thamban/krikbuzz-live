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

export function useMatchStream(matchId: string | undefined) {
  const [matchMeta, setMatchMeta] = useState<MatchScoreboardView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<MatchWsStatus>("disconnected");
  const [stream, setStream] = useState<MatchStreamState>(createEmptyMatchStreamState);

  const lastSeqRef = useRef(0);
  const socketRef = useRef<MatchSocketClient | null>(null);

  const fetchSnapshot = useCallback(async (id: string) => {
    const [matchRes, ballsRes, chatRes] = await Promise.all([
      api.getMatch(id),
      api.getBalls(id, 0),
      api.getChatHistory(id, 50).catch(() => ({ messages: [] as ChatMessageRecord[] })),
    ]);
    return {
      match: matchRes.match,
      balls: ballsRes.balls,
      chatMessages: chatRes.messages,
    };
  }, []);

  const loadSnapshot = useCallback(
    async (id: string) => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchSnapshot(id);
        setMatchMeta(data.match);
        setStream((prev) => {
          let merged = mergeBallsSnapshot(prev, data.balls);
          for (const msg of data.chatMessages) {
            merged = applyChatEvent(merged, msg);
          }
          lastSeqRef.current = merged.lastBallSeq;
          return merged;
        });
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to load match data.",
        );
      } finally {
        setLoading(false);
      }
    },
    [fetchSnapshot],
  );

  useEffect(() => {
    if (!matchId) return;

    let cancelled = false;
    lastSeqRef.current = 0;

    const start = async () => {
      try {
        const data = await fetchSnapshot(matchId);
        if (cancelled) return;
        setError(null);
        setMatchMeta(data.match);
        let initialStream = mergeBallsSnapshot(
          createEmptyMatchStreamState(),
          data.balls,
        );
        for (const msg of data.chatMessages) {
          initialStream = applyChatEvent(initialStream, msg);
        }
        lastSeqRef.current = initialStream.lastBallSeq;
        setStream(initialStream);
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : "Failed to load match data.",
        );
      } finally {
        if (!cancelled) setLoading(false);
      }

      if (cancelled) return;

      const client = new MatchSocketClient(matchId, {
        getLastBallSeq: () => lastSeqRef.current,
        onStatusChange: (status) => {
          if (!cancelled) setWsStatus(status);
        },
        onBall: (event) => {
          if (cancelled) return;
          setStream((prev) => {
            const next = applyBallEvent(prev, event);
            lastSeqRef.current = next.lastBallSeq;
            return next;
          });
        },
        onCommentary: (event) => {
          if (cancelled) return;
          setStream((prev) => applyCommentaryEvent(prev, event));
        },
        onChat: (event) => {
          if (cancelled) return;
          setStream((prev) => applyChatEvent(prev, event));
        },
        onLeaderboard: (event) => {
          if (cancelled) return;
          setStream((prev) => applyLeaderboardEvent(prev, event));
        },
        onError: (message) => {
          if (cancelled) return;
          setStream((prev) => ({ ...prev, wsError: message }));
        },
      });

      socketRef.current = client;
      client.connect();
    };

    void start();

    return () => {
      cancelled = true;
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [matchId, fetchSnapshot]);

  const retry = useCallback(() => {
    if (!matchId) return;
    void loadSnapshot(matchId);
  }, [matchId, loadSnapshot]);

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
