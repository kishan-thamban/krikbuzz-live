import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Loader2, MessageSquare, Send, ShieldAlert } from "lucide-react";
import { chatRequestSchema } from "@krikbuzz/shared";
import { api, ApiError, type ChatMessageRecord } from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

export function ChatPanel({
  matchId,
  messages,
  onMessageAccepted,
  moderationConfigured,
}: {
  matchId: string;
  messages: readonly ChatMessageRecord[];
  onMessageAccepted?: (message: ChatMessageRecord) => void;
  moderationConfigured?: boolean;
}) {
  const { user, openAuthModal } = useAuthStore();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [moderationPaused, setModerationPaused] = useState(false);
  const [error, setError] = useState<{
    kind: "rate" | "mod" | "unavail" | "generic";
    message: string;
  } | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const unavailable = moderationPaused || moderationConfigured === false;

  useEffect(() => {
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    endRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "nearest",
    });
  }, [messages.length]);

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!user) {
      openAuthModal("login");
      return;
    }

    const parsed = chatRequestSchema.safeParse({ text });
    if (!parsed.success) {
      setError({
        kind: "generic",
        message: parsed.error.issues[0]?.message ?? "Enter a message (1–500 chars).",
      });
      return;
    }

    // Never display the message optimistically — wait for backend acceptance.
    setSending(true);
    try {
      const res = await api.sendChatMessage(matchId, parsed.data.text);
      setModerationPaused(false);
      onMessageAccepted?.(res.message);
      setText("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429) {
          setError({
            kind: "rate",
            message: err.retryAfterSeconds
              ? `Rate limit reached. Try again in ${err.retryAfterSeconds}s.`
              : "Rate limit reached (max 5 messages per 10 seconds).",
          });
        } else if (err.status === 422) {
          const reason =
            typeof (err.details as { reason?: unknown } | undefined)?.reason === "string"
              ? (err.details as { reason: string }).reason
              : null;
          setError({
            kind: "mod",
            message: reason
              ? `Message blocked by moderation: ${reason}`
              : "Message blocked by moderation policy.",
          });
        } else if (err.status === 503) {
          setModerationPaused(true);
          setError({
            kind: "unavail",
            message:
              "Chat moderation is currently unavailable. Messages are paused safely until moderation recovers.",
          });
        } else {
          setError({ kind: "generic", message: err.message });
        }
      } else {
        setError({
          kind: "generic",
          message: "Unable to send message right now.",
        });
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="kb-card flex h-[480px] flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-text-primary">
          <MessageSquare className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
          Fan Chat
        </div>
        <span className="kb-badge kb-badge-neutral px-2 py-0.5 font-mono">
          5 / 10s
        </span>
      </div>

      {/* Honest moderation policy strip */}
      <div
        className={`flex items-start gap-2 border-b border-border-subtle px-4 py-2 text-[11px] leading-snug ${
          unavailable
            ? "bg-warning-soft/60 text-[#efd08e]"
            : "bg-canvas-subtle/35 text-text-muted"
        }`}
      >
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {unavailable
            ? "Sending is paused until server moderation is configured."
            : "Fail-closed chat: messages require server moderation before posting."}
        </span>
      </div>

      <div
        role="log"
        aria-live="polite"
        aria-label="Fan chat messages"
        className="feed-scroll flex-1 space-y-2.5 overflow-y-auto p-3.5"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <span className="flex h-10 w-10 items-center justify-center rounded-full border border-border-subtle bg-canvas-subtle text-text-muted">
              <MessageSquare className="h-4 w-4" aria-hidden="true" />
            </span>
            <p className="mt-3 text-xs font-semibold text-text-secondary">
              No live messages yet
            </p>
            <p className="mt-1 max-w-[230px] text-[11px] leading-relaxed text-text-muted">
              Messages accepted by moderation appear here in real time.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMe = user?.id === msg.userId;
            return (
              <div
                key={msg.id}
                className={`animate-ball-enter rounded-xl border px-3 py-2 text-xs ${
                  isMe
                    ? "border-accent-border bg-accent-soft"
                    : "border-border-subtle bg-canvas-subtle/80"
                }`}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    className={`truncate font-semibold ${
                      isMe ? "text-[#d6e8a9]" : "text-text-primary"
                    }`}
                  >
                    {msg.userName}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-text-muted tabular-nums">
                    {new Date(msg.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                </div>
                <p className="mt-1 break-words leading-relaxed text-text-secondary">
                  {msg.text}
                </p>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      <div className="border-t border-border-subtle bg-canvas-subtle/80 p-3">
        {error && (
          <div
            role="alert"
            className={`kb-inset mb-2.5 flex items-start gap-2 px-3 py-2 text-[11px] leading-snug ${
              error.kind === "mod" || error.kind === "generic"
                ? "border-danger/35 bg-danger-soft text-[#f2b3ae]"
                : "border-warning/35 bg-warning-soft text-[#efd08e]"
            }`}
          >
            {error.kind === "mod" ? (
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
            ) : (
              <AlertCircle
                className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                  error.kind === "generic" ? "text-danger" : "text-warning"
                }`}
                aria-hidden="true"
              />
            )}
            <span>{error.message}</span>
          </div>
        )}

        {!user ? (
          <button
            type="button"
            onClick={() => openAuthModal("login")}
            className="kb-btn kb-btn-primary min-h-[42px] w-full text-xs"
          >
            Log in to join the conversation
          </button>
        ) : user.role !== "fan" ? (
          <p className="py-1 text-center text-xs text-text-secondary">
            Fan chat posting is restricted to fan accounts.
          </p>
        ) : (
          <form onSubmit={handleSend} className="flex items-center gap-2">
            <label htmlFor="chat-input" className="sr-only">
              Chat message
            </label>
            <input
              id="chat-input"
              type="text"
              maxLength={500}
              disabled={moderationConfigured === false}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (moderationPaused) setModerationPaused(false);
              }}
              placeholder={
                unavailable
                  ? "Chat paused until moderation is configured"
                  : "Cheer, react, discuss…"
              }
              className="kb-input min-h-[42px] flex-1 py-0 text-xs disabled:cursor-not-allowed disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={sending || unavailable || text.trim().length === 0}
              aria-label="Send chat message"
              className="kb-btn kb-btn-primary h-[42px] w-[42px] shrink-0 px-0"
            >
              {sending ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
