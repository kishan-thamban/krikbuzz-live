import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Loader2, MessageSquare, Send, ShieldAlert } from "lucide-react";
import { chatRequestSchema } from "@krikbuzz/shared";
import { api, ApiError, type ChatMessageRecord } from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

export function ChatPanel({
  matchId,
  messages,
  onMessageAccepted,
}: {
  matchId: string;
  messages: readonly ChatMessageRecord[];
  onMessageAccepted?: (message: ChatMessageRecord) => void;
}) {
  const { user, openAuthModal } = useAuthStore();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ kind: "rate" | "mod" | "unavail" | "generic"; message: string } | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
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
    <div className="flex h-[460px] flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#111720]">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <MessageSquare className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
          Fan Chat
        </div>
        <span className="text-[11px] text-slate-500">Moderated · 5 / 10s</span>
      </div>

      <div
        className="feed-scroll flex-1 space-y-2.5 overflow-y-auto p-3.5"
        aria-live="polite"
        aria-label="Fan chat messages"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <MessageSquare className="h-6 w-6 text-slate-600" aria-hidden="true" />
            <p className="mt-2 text-xs font-medium text-slate-400">
              No live messages yet
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Messages accepted by moderation appear here in real time.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMe = user?.id === msg.userId;
            return (
              <div
                key={msg.id}
                className={`animate-ball-enter rounded-lg px-3 py-2 text-xs ${
                  isMe
                    ? "bg-emerald-500/12 ring-1 ring-emerald-500/25"
                    : "bg-[#0A0E13]/80 ring-1 ring-white/[0.05]"
                }`}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    className={`font-semibold ${
                      isMe ? "text-emerald-300" : "text-slate-200"
                    }`}
                  >
                    {msg.userName}
                  </span>
                  <span className="font-mono text-[10px] text-slate-500 tabular-nums">
                    {new Date(msg.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                </div>
                <p className="mt-0.5 break-words text-slate-200">{msg.text}</p>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      <div className="border-t border-white/[0.06] bg-[#0D131B] p-3">
        {error && (
          <div
            role="alert"
            className={`mb-2 flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11px] ${
              error.kind === "mod"
                ? "border-red-500/35 bg-red-500/10 text-red-200"
                : error.kind === "rate" || error.kind === "unavail"
                  ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                  : "border-red-500/30 bg-red-500/10 text-red-200"
            }`}
          >
            {error.kind === "mod" ? (
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{error.message}</span>
          </div>
        )}

        {!user ? (
          <button
            type="button"
            onClick={() => openAuthModal("login")}
            className="flex min-h-[42px] w-full items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20"
          >
            Log in to join the conversation
          </button>
        ) : user.role !== "fan" ? (
          <p className="text-center text-xs text-slate-400">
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
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Cheer, react, discuss…"
              className="h-10 flex-1 rounded-lg border border-white/[0.1] bg-[#0A0E13] px-3 text-xs text-white placeholder-slate-500 focus:border-emerald-500"
            />
            <button
              type="submit"
              disabled={sending || text.trim().length === 0}
              aria-label="Send chat message"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-500 text-[#062016] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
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
