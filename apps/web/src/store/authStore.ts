import type { AuthResponse, AuthUser } from "@krikbuzz/shared";
import { create } from "zustand";
import { api, ApiError, configureApiAuth } from "../lib/api.ts";

export const AUTH_STORAGE_KEY = "krikbuzz_auth_v1";

export type AuthStatus = "hydrating" | "authenticated" | "unauthenticated";

interface PersistedAuth {
  token: string;
  user: AuthUser;
}

function isValidAuthUser(value: unknown): value is AuthUser {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate["id"] !== "string" ||
    candidate["id"].trim().length === 0 ||
    typeof candidate["email"] !== "string" ||
    candidate["email"].trim().length === 0 ||
    typeof candidate["name"] !== "string" ||
    candidate["name"].trim().length === 0 ||
    (candidate["role"] !== "fan" && candidate["role"] !== "admin") ||
    typeof candidate["createdAt"] !== "string" ||
    Number.isNaN(Date.parse(candidate["createdAt"]))
  ) {
    return false;
  }
  return true;
}

/**
 * Best-effort client-side expiry check ONLY to skip useless startup requests
 * for obviously expired tokens. Never trusted for authorization.
 */
export function isJwtExpired(token: string, nowMs = Date.now()): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000 <= nowMs;
    }
    return false;
  } catch {
    return false;
  }
}

export function readStoredAuth(): PersistedAuth | null {
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      typeof candidate["token"] !== "string" ||
      candidate["token"].trim().length === 0 ||
      !isValidAuthUser(candidate["user"])
    ) {
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
    return {
      token: candidate["token"],
      user: {
        id: candidate["user"].id,
        email: candidate["user"].email,
        name: candidate["user"].name,
        role: candidate["user"].role,
        createdAt: candidate["user"].createdAt,
      },
    };
  } catch {
    try {
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    return null;
  }
}

function writeStoredAuth(auth: PersistedAuth | null): void {
  try {
    if (!auth) {
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth));
    }
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
  authStatus: AuthStatus;
  authModalOpen: boolean;
  authModalMode: "login" | "signup";
  sessionExpiredNotice: boolean;
  setSession: (session: AuthResponse) => void;
  hydrateSession: () => Promise<void>;
  logout: (expired?: boolean, options?: { callServer?: boolean }) => void;
  openAuthModal: (mode?: "login" | "signup") => void;
  closeAuthModal: () => void;
  clearExpiredNotice: () => void;
}

let sessionGeneration = 0;
let pendingLogoutPromise: Promise<void> | null = null;
const PENDING_LOGOUT_WAIT_MS = 3000;

/**
 * Waits briefly for an in-flight POST /api/auth/logout before a subsequent login
 * so a delayed logout cannot increment tokenVersion after the new login signs a JWT.
 */
export async function awaitPendingLogout(
  timeoutMs = PENDING_LOGOUT_WAIT_MS,
): Promise<void> {
  const pending = pendingLogoutPromise;
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function computeInitialState(): Pick<AuthState, "token" | "user" | "authStatus"> {
  const stored = readStoredAuth();
  if (!stored) {
    return { token: null, user: null, authStatus: "unauthenticated" };
  }
  if (isJwtExpired(stored.token)) {
    writeStoredAuth(null);
    return { token: null, user: null, authStatus: "unauthenticated" };
  }
  // Do NOT expose stored `user` as verified until GET /api/auth/me succeeds.
  return { token: stored.token, user: null, authStatus: "hydrating" };
}

const initial = computeInitialState();

export const useAuthStore = create<AuthState>((set, get) => ({
  token: initial.token,
  user: initial.user,
  authStatus: initial.authStatus,
  authModalOpen: false,
  authModalMode: "login",
  sessionExpiredNotice: false,

  setSession(session) {
    sessionGeneration += 1;
    writeStoredAuth({ token: session.token, user: session.user });
    set({
      token: session.token,
      user: session.user,
      authStatus: "authenticated",
      authModalOpen: false,
      sessionExpiredNotice: false,
    });
  },

  async hydrateSession() {
    const tokenAtStart = get().token;
    if (!tokenAtStart) {
      set({ user: null, authStatus: "unauthenticated" });
      return;
    }

    if (isJwtExpired(tokenAtStart)) {
      sessionGeneration += 1;
      writeStoredAuth(null);
      set({ token: null, user: null, authStatus: "unauthenticated" });
      return;
    }

    const gen = ++sessionGeneration;
    set({ authStatus: "hydrating", user: null });

    try {
      const res = await api.getMe(tokenAtStart);
      if (gen !== sessionGeneration || get().token !== tokenAtStart) {
        return;
      }
      if (!isValidAuthUser(res.user)) {
        writeStoredAuth(null);
        set({ token: null, user: null, authStatus: "unauthenticated" });
        return;
      }
      writeStoredAuth({ token: tokenAtStart, user: res.user });
      set({
        token: tokenAtStart,
        user: res.user,
        authStatus: "authenticated",
      });
    } catch (err) {
      if (gen !== sessionGeneration || get().token !== tokenAtStart) {
        return;
      }
      if (err instanceof ApiError && err.status === 401) {
        // Server explicitly rejected token (expired, invalid, revoked, or user deleted).
        writeStoredAuth(null);
        set({
          token: null,
          user: null,
          authStatus: "unauthenticated",
          sessionExpiredNotice: false,
        });
        return;
      }
      // Transient outage (e.g., cold start / offline): keep user unverified in UI,
      // but preserve stored token so a subsequent refresh can verify cleanly.
      set({ user: null, authStatus: "unauthenticated" });
    }
  },

  logout(expired = false, options) {
    const previousToken = get().token;
    sessionGeneration += 1;
    writeStoredAuth(null);
    set({
      token: null,
      user: null,
      authStatus: "unauthenticated",
      sessionExpiredNotice: expired,
      ...(expired ? { authModalOpen: true, authModalMode: "login" as const } : {}),
    });

    if (!expired && options?.callServer !== false && previousToken) {
      const logoutRequest = api
        .logout(previousToken)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          if (pendingLogoutPromise === logoutRequest) {
            pendingLogoutPromise = null;
          }
        });
      pendingLogoutPromise = logoutRequest;
    }
  },

  openAuthModal(mode = "login") {
    set({ authModalOpen: true, authModalMode: mode });
  },

  closeAuthModal() {
    set({ authModalOpen: false });
  },

  clearExpiredNotice() {
    set({ sessionExpiredNotice: false });
  },
}));

/**
 * Synchronizes auth state across browser tabs when `localStorage` changes.
 */
export function handleAuthStorageEvent(event: StorageEvent): void {
  if (event.key !== AUTH_STORAGE_KEY && event.key !== null) {
    return;
  }
  const next = readStoredAuth();
  const state = useAuthStore.getState();

  if (!next || isJwtExpired(next.token)) {
    writeStoredAuth(null);
    sessionGeneration += 1;
    useAuthStore.setState({
      token: null,
      user: null,
      authStatus: "unauthenticated",
      sessionExpiredNotice: false,
    });
    return;
  }

  if (next.token !== state.token) {
    sessionGeneration += 1;
    useAuthStore.setState({
      token: next.token,
      user: null,
      authStatus: "hydrating",
      sessionExpiredNotice: false,
      authModalOpen: false,
    });
    void useAuthStore.getState().hydrateSession();
    return;
  }

  if (state.authStatus === "authenticated") {
    useAuthStore.setState({ user: next.user });
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", handleAuthStorageEvent);
}

configureApiAuth({
  getToken: () => useAuthStore.getState().token,
  onUnauthorized: (failedToken) => {
    const state = useAuthStore.getState();
    // Stale-401 guard: only invalidate the session that actually sent the failed token.
    if (!failedToken || !state.token || state.token !== failedToken) {
      return;
    }
    state.logout(true, { callServer: false });
  },
});
