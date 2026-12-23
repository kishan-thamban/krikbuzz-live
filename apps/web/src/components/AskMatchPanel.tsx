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

export function AskMatchPanel({ matchId }: { matchId: string }) {
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<QaItem[]>([]);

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
      setHistory((prev) => [
        { id: Date.now(), question: parsed.data.question, answer: res.answer },
        ...prev,
      ]);
      setQuestion("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 503) {
          setError("Ask the Match is currently unavailable because no AI provider is configured.");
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
    <div className="flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#111720]">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <Sparkles className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
          Ask the Match
        </div>
        <span className="text-[11px] text-slate-500">Grounded in match data</span>
      </div>

      <div className="space-y-3 p-3.5">
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTED_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={loading}
              onClick={() => void submitQuestion(q)}
              className="rounded-full border border-white/[0.09] bg-[#0A0E13] px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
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
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask about score, batters, bowlers…"
            className="h-10 flex-1 rounded-lg border border-white/[0.1] bg-[#0A0E13] px-3 text-xs text-white placeholder-slate-500 focus:border-sky-400"
          />
          <button
            type="submit"
            disabled={loading || question.trim().length === 0}
            aria-label="Ask the match"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-sky-500 text-[#041C2B] transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-45"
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
            className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="feed-scroll max-h-[280px] space-y-2.5 overflow-y-auto">
          {history.length === 0 ? (
            <p className="py-4 text-center text-xs text-slate-500">
              Ask any question grounded in persisted match statistics.
            </p>
          ) : (
            history.map((item) => (
              <div
                key={item.id}
                className="animate-ball-enter rounded-lg border border-white/[0.06] bg-[#0A0E13]/80 p-3 text-xs"
              >
                <p className="font-semibold text-slate-300">{item.question}</p>
                <p className="mt-1.5 leading-relaxed text-sky-100">{item.answer}</p>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
