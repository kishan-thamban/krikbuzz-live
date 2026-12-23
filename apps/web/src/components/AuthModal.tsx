import { useEffect, useState, type FormEvent } from "react";
import { AlertCircle, Loader2, X } from "lucide-react";
import { loginRequestSchema, signupRequestSchema } from "@krikbuzz/shared";
import { api, ApiError } from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

export function AuthModal() {
  const {
    authModalOpen,
    authModalMode,
    sessionExpiredNotice,
    setSession,
    closeAuthModal,
    openAuthModal,
    clearExpiredNotice,
  } = useAuthStore();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeAuthModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authModalOpen, closeAuthModal]);

  if (!authModalOpen) return null;

  const isSignup = authModalMode === "signup";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    clearExpiredNotice();

    if (isSignup) {
      const parsed = signupRequestSchema.safeParse({ email, password, name });
      if (!parsed.success) {
        setError(parsed.error.issues[0]?.message ?? "Please check your details.");
        return;
      }
      setSubmitting(true);
      try {
        const res = await api.signup(parsed.data);
        setSession(res);
        setName("");
        setEmail("");
        setPassword("");
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.message
            : "Unable to create account right now.",
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const parsed = loginRequestSchema.safeParse({ email, password });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Please check your details.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.login(parsed.data);
      setSession(res);
      setPassword("");
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Unable to log in right now.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeAuthModal();
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-white/[0.1] bg-[#111720] p-6 shadow-2xl">
        <div className="flex items-start justify-between">
          <div>
            <h2 id="auth-modal-title" className="text-lg font-bold text-white">
              {isSignup ? "Join Krikbuzz Live" : "Welcome back"}
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              {isSignup
                ? "Create a fan account to submit predictions and join live chat."
                : "Log in to predict upcoming overs and chat with fans."}
            </p>
          </div>
          <button
            type="button"
            onClick={closeAuthModal}
            aria-label="Close authentication dialog"
            className="rounded-md p-1.5 text-slate-400 transition hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-5 grid grid-cols-2 rounded-lg border border-white/[0.07] bg-[#0A0E13] p-1">
          <button
            type="button"
            onClick={() => {
              setError(null);
              openAuthModal("login");
            }}
            className={`min-h-[38px] rounded-md text-sm font-medium transition ${
              !isSignup
                ? "bg-[#161E2A] text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            Log in
          </button>
          <button
            type="button"
            onClick={() => {
              setError(null);
              openAuthModal("signup");
            }}
            className={`min-h-[38px] rounded-md text-sm font-medium transition ${
              isSignup
                ? "bg-[#161E2A] text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            Sign up
          </button>
        </div>

        {sessionExpiredNotice && (
          <div
            role="alert"
            className="mt-4 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Your session expired. Please log in again.</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-4 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5" noValidate>
          {isSignup && (
            <div>
              <label
                htmlFor="auth-name"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Display name
              </label>
              <input
                id="auth-name"
                type="text"
                autoComplete="name"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Priya"
                className="h-11 w-full rounded-lg border border-white/[0.1] bg-[#0A0E13] px-3 text-sm text-white placeholder-slate-500 focus:border-emerald-500"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="auth-email"
              className="mb-1 block text-xs font-medium text-slate-300"
            >
              Email
            </label>
            <input
              id="auth-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="fan@example.com"
              className="h-11 w-full rounded-lg border border-white/[0.1] bg-[#0A0E13] px-3 text-sm text-white placeholder-slate-500 focus:border-emerald-500"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1 block text-xs font-medium text-slate-300"
            >
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              autoComplete={isSignup ? "new-password" : "current-password"}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={isSignup ? "Minimum 8 characters" : "Enter password"}
              className="h-11 w-full rounded-lg border border-white/[0.1] bg-[#0A0E13] px-3 text-sm text-white placeholder-slate-500 focus:border-emerald-500"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 text-sm font-semibold text-[#062016] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSignup ? "Create account" : "Log in"}
          </button>
        </form>
      </div>
    </div>
  );
}
