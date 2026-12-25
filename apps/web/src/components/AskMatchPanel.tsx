import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Loader2, Mic, MicOff, Send, Sparkles, Volume2, VolumeX } from "lucide-react";
import { askRequestSchema } from "@krikbuzz/shared";
import { api, ApiError } from "../lib/api.ts";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<ArrayLike<SpeechRecognitionAlternativeLike>>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function hasSpeechSynthesis(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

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
  const [transientUnavailable, setTransientUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<QaItem[]>([]);
  const [listening, setListening] = useState(false);
  const [speakingId, setSpeakingId] = useState<number | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const speechRecSupported = getSpeechRecognitionCtor() !== null;
  const ttsSupported = hasSpeechSynthesis();

  // Strictly distinguish unconfigured server (form disabled) from transient 503 (retryable).
  const unconfigured = providerConfigured === false;

  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      if (hasSpeechSynthesis()) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  function toggleListening() {
    if (unconfigured) return;
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    setError(null);
    try {
      const recognition = new Ctor();
      recognition.lang = "en-US";
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event) => {
        const transcript = event.results[0]?.[0]?.transcript?.trim();
        if (transcript) {
          setQuestion(transcript.slice(0, 500));
        }
      };
      recognition.onerror = () => {
        setListening(false);
        setError("Voice input could not capture your question. Please type instead.");
      };
      recognition.onend = () => {
        setListening(false);
      };
      recognitionRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      setListening(false);
      setError("Voice input is unavailable in this browser. Please type your question.");
    }
  }

  function toggleSpeak(item: QaItem) {
    if (!hasSpeechSynthesis()) return;
    if (speakingId === item.id) {
      window.speechSynthesis.cancel();
      setSpeakingId(null);
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(item.answer);
    utterance.onend = () => setSpeakingId(null);
    utterance.onerror = () => setSpeakingId(null);
    setSpeakingId(item.id);
    window.speechSynthesis.speak(utterance);
  }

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
      setTransientUnavailable(false);
      setHistory((prev) => [
        { id: Date.now(), question: parsed.data.question, answer: res.answer },
        ...prev,
      ]);
      setQuestion("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 503) {
          setTransientUnavailable(true);
          setError(
            unconfigured
              ? "Ask the Match is currently unavailable because no AI provider is configured."
              : err.retryAfterSeconds
                ? `Ask the Match is temporarily unavailable. Try again in ${err.retryAfterSeconds}s.`
                : "Ask the Match is temporarily unavailable. Please try again shortly.",
          );
        } else if (err.status === 429) {
          setError(
            err.retryAfterSeconds
              ? `${err.message || "Too many questions."} Try again in ${err.retryAfterSeconds}s.`
              : err.message || "Too many questions. Please slow down.",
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

  const badgeLabel = unconfigured
    ? "Unavailable"
    : transientUnavailable
      ? "Temp Offline"
      : "AI Provider";

  return (
    <div className="kb-card flex min-h-[360px] flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-canvas-subtle/60 px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-text-primary">
          <Sparkles className="h-3.5 w-3.5 text-ai" aria-hidden="true" />
          Ask the Match
        </div>
        <span className="kb-badge kb-badge-neutral px-2 py-0.5">
          {badgeLabel}
        </span>
      </div>

      {/* Honest provider requirement strip */}
      <div
        className={`flex items-start gap-2 border-b border-border-subtle px-4 py-2 text-[11px] leading-snug ${
          unconfigured || transientUnavailable
            ? "bg-warning-soft/60 text-[#efd08e]"
            : "bg-canvas-subtle/35 text-text-muted"
        }`}
      >
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {unconfigured
            ? "No LLM provider is configured on the server."
            : transientUnavailable
              ? "AI provider temporarily unavailable or busy. You can retry shortly."
              : "Requires a configured AI provider. Grounded in persisted match data."}
        </span>
      </div>

      <div className="flex flex-1 flex-col gap-3.5 p-4">
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTED_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={loading || unconfigured}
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
            disabled={unconfigured}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              unconfigured
                ? "Unavailable until an AI provider is configured"
                : listening
                  ? "Listening for your question…"
                  : "Ask about score, batters, bowlers…"
            }
            className="kb-input min-h-[42px] flex-1 py-0 text-xs disabled:cursor-not-allowed disabled:opacity-60"
          />
          {speechRecSupported && !unconfigured && (
            <button
              type="button"
              onClick={toggleListening}
              aria-pressed={listening}
              aria-label={listening ? "Stop voice input" : "Speak your question"}
              className={`kb-btn h-[42px] w-[42px] shrink-0 px-0 ${
                listening ? "kb-btn-accent" : "kb-btn-secondary"
              }`}
            >
              {listening ? (
                <MicOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Mic className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          )}
          <button
            type="submit"
            disabled={loading || unconfigured || question.trim().length === 0}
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
                <div className="flex items-start justify-between gap-2">
                  <p className="font-semibold text-text-primary">{item.question}</p>
                  {ttsSupported && (
                    <button
                      type="button"
                      onClick={() => toggleSpeak(item)}
                      aria-label={
                        speakingId === item.id ? "Stop reading answer" : "Read answer aloud"
                      }
                      aria-pressed={speakingId === item.id}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted transition hover:bg-white/[0.06] hover:text-text-primary"
                    >
                      {speakingId === item.id ? (
                        <VolumeX className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>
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
