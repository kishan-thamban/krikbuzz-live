import { useState, type FormEvent } from "react";
import { AlertCircle, Loader2, Send, Sparkles } from "lucide-react";
import { askRequestSchema } from "@krikbuzz/shared";
import { api, ApiError } from "../lib/api.ts";

const SUGGESTED_QUESTIONS = [
  "Who is the top scorer?",
  "What is the current run rate?",
  "How many wickets have fallen?",
  "Who took the most wickets?",
];

interface QaItem {
  id: number;
  question: string;
  answer: string;
}

export function AskMatchPanel({
  matchId,
  providerConfigured,
}: {
  matchId: string;
  providerConfigured?: boolean;
}) {
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [providerUnavailable, setProviderUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<QaItem[]>([]);

  const unavailable = providerUnavailable || providerConfigured === false;

  async function submitQuestion(rawQuestion: string) {
    setError(null);
    const parsed = askRequestSchema.safeParse({ question: rawQuestion });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Enter a valid question.");
      return;
    }

    setLoading(true);
    try {
      const res = await api.askMatch(matchId, parsed.data.question);
      setProviderUnavailable(false);
      setHistory((prev) => [
        { id: Date.now(), question: parsed.data.question, answer: res.answer },
        ...prev,
      ]);
      setQuestion("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 503) {
          setProviderUnavailable(true);
          setError(
            "Ask the Match is currently unavailable because no AI provider is configured.",
          );
        } else if (err.status === 429) {
          setError(
            err.retryAfterSeconds
              ? `Too many questions. Try again in ${err.retryAfterSeconds}s.`
              : "Too many questions. Please slow down.",
          );
        } else {
          setError(err.message);
        }
      } else {
        setError("Unable to get an answer right now.");
      }
    } finally {
      setLoading(false);
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void submitQuestion(question);
  }

  return (
    <div className="kb-card flex min-h-[360px] flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-text-primary">
          <Sparkles className="h-3.5 w-3.5 text-ai" aria-hidden="true" />
          Ask the Match
        </div>
        <span className="kb-badge kb-badge-neutral px-2 py-0.5">
          {unavailable ? "Unavailable" : "AI Provider"}
        </span>
      </div>

      {/* Honest provider requirement strip */}
      <div
        className={`flex items-start gap-2 border-b border-border-subtle px-4 py-2 text-[11px] leading-snug ${
          unavailable
            ? "bg-warning-soft/60 text-[#efd08e]"
            : "bg-canvas-subtle/35 text-text-muted"
        }`}
      >
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {unavailable
            ? "No LLM provider is configured on the server."
            : "Requires a configured AI provider. Grounded in persisted match data."}
        </span>
      </div>

      <div className="flex flex-1 flex-col gap-3.5 p-4">
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTED_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={loading || unavailable}
              onClick={() => void submitQuestion(q)}
              className="inline-flex min-h-[40px] items-center rounded-full border border-border-subtle bg-canvas-subtle px-3.5 text-xs font-medium text-text-secondary transition hover:border-border-strong hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[36px] sm:text-[11px]"
            >
              {q}
            </button>
          ))}
        </div>

        <form onSubmit={handleFormSubmit} className="flex items-center gap-2">
          <label htmlFor="ask-input" className="sr-only">
            Ask a question about this match
          </label>
          <input
            id="ask-input"
            type="text"
            maxLength={500}
            disabled={unavailable}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              unavailable
                ? "Unavailable until an AI provider is configured"
                : "Ask about score, batters, bowlers…"
            }
            className="kb-input min-h-[42px] flex-1 py-0 text-xs disabled:cursor-not-allowed disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={loading || unavailable || question.trim().length === 0}
            aria-label="Ask the match"
            className="kb-btn kb-btn-primary h-[42px] w-[42px] shrink-0 px-0"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </form>

        {error && (
          <div
            role="alert"
            className="kb-inset flex items-start gap-2 border-warning/35 bg-warning-soft px-3 py-2.5 text-xs leading-snug text-[#efd08e]"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="feed-scroll max-h-[280px] flex-1 space-y-2.5 overflow-y-auto">
          {history.length === 0 ? (
            <div className="kb-inset border-dashed border-border-strong bg-canvas-subtle/40 px-4 py-6 text-center">
              <p className="text-xs font-medium text-text-secondary">
                No questions answered yet
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                When an LLM provider is configured, answers are grounded strictly in live match data.
              </p>
            </div>
          ) : (
            history.map((item) => (
              <div key={item.id} className="kb-inset animate-ball-enter p-3 text-xs">
                <p className="font-semibold text-text-primary">{item.question}</p>
                <p className="mt-1.5 leading-relaxed text-text-secondary">
                  {item.answer}
                </p>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
