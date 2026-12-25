import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertCircle, Eye, EyeOff, Loader2, X } from "lucide-react";
import { loginRequestSchema, signupRequestSchema } from "@krikbuzz/shared";
import { api, ApiError } from "../lib/api.ts";
import { awaitPendingLogout, useAuthStore } from "../store/authStore.ts";
import { BrandMark } from "./ui/BrandMark.tsx";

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
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const loginTabRef = useRef<HTMLButtonElement | null>(null);
  const signupTabRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!authModalOpen) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;

    // Focus the first form input inside the dialog on open.
    const raf = window.requestAnimationFrame(() => {
      const firstInput = dialogRef.current?.querySelector<HTMLElement>("input");
      firstInput?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeAuthModal();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [authModalOpen, closeAuthModal]);

  if (!authModalOpen) return null;

  const isSignup = authModalMode === "signup";

  const handleModeTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    setError(null);
    if (e.key === "Home") {
      openAuthModal("login");
      loginTabRef.current?.focus();
    } else if (e.key === "End") {
      openAuthModal("signup");
      signupTabRef.current?.focus();
    } else if (isSignup) {
      openAuthModal("login");
      loginTabRef.current?.focus();
    } else {
      openAuthModal("signup");
      signupTabRef.current?.focus();
    }
  };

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
        setShowPassword(false);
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
      await awaitPendingLogout();
      const res = await api.login(parsed.data);
      setSession(res);
      setPassword("");
      setShowPassword(false);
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
      <div
        ref={dialogRef}
        className="kb-card-elevated w-full max-w-md p-6 shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-2">
            <BrandMark />
            <div>
              <h2
                id="auth-modal-title"
                className="font-display text-lg font-bold tracking-[-0.02em] text-text-primary"
              >
                {isSignup ? "Join Krikbuzz Live" : "Welcome back"}
              </h2>
              <p className="mt-0.5 text-xs text-text-secondary">
                {isSignup
                  ? "Create a fan account to submit predictions and join live chat."
                  : "Log in to predict upcoming overs and chat with fans."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeAuthModal}
            aria-label="Close authentication dialog"
            className="kb-btn kb-btn-ghost h-10 min-h-[40px] w-10 shrink-0 px-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Authentication mode"
          className="mt-5 grid grid-cols-2 gap-1 rounded-full border border-border-subtle bg-canvas-subtle p-1"
        >
          <button
            ref={loginTabRef}
            type="button"
            role="tab"
            tabIndex={!isSignup ? 0 : -1}
            aria-selected={!isSignup}
            onClick={() => {
              setError(null);
              openAuthModal("login");
            }}
            onKeyDown={handleModeTabKeyDown}
            className={`kb-pill-tab min-h-[38px] w-full ${
              !isSignup ? "kb-pill-tab-active" : ""
            }`}
          >
            Log in
          </button>
          <button
            ref={signupTabRef}
            type="button"
            role="tab"
            tabIndex={isSignup ? 0 : -1}
            aria-selected={isSignup}
            onClick={() => {
              setError(null);
              openAuthModal("signup");
            }}
            onKeyDown={handleModeTabKeyDown}
            className={`kb-pill-tab min-h-[38px] w-full ${
              isSignup ? "kb-pill-tab-active" : ""
            }`}
          >
            Sign up
          </button>
        </div>

        {sessionExpiredNotice && (
          <div
            role="alert"
            className="kb-inset mt-4 flex items-center gap-2 border-warning/35 bg-warning-soft px-3 py-2.5 text-xs text-[#efd08e]"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <span>Your session expired. Please log in again.</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="kb-inset mt-4 flex items-center gap-2 border-danger/35 bg-danger-soft px-3 py-2.5 text-xs text-[#f2b3ae]"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5" noValidate>
          {isSignup && (
            <div>
              <label
                htmlFor="auth-name"
                className="mb-1.5 block text-xs font-medium text-text-secondary"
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
                className="kb-input"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="auth-email"
              className="mb-1.5 block text-xs font-medium text-text-secondary"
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
              className="kb-input"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1.5 block text-xs font-medium text-text-secondary"
            >
              Password
            </label>
            <div className="relative">
              <input
                id="auth-password"
                type={showPassword ? "text" : "password"}
                autoComplete={isSignup ? "new-password" : "current-password"}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isSignup ? "Minimum 8 characters" : "Enter password"}
                className="kb-input pr-11"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted transition hover:bg-white/[0.06] hover:text-text-primary"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="kb-btn kb-btn-primary mt-2 h-11 w-full text-sm"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSignup ? "Create account" : "Log in"}
          </button>
        </form>
      </div>
    </div>
  );
}
