import type { AuthResponse, AuthUser } from "@krikbuzz/shared";
import { create } from "zustand";
import { configureApiAuth } from "../lib/api.ts";

const STORAGE_KEY = "krikbuzz_auth_v1";

interface PersistedAuth {
  token: string;
  user: AuthUser;
}

function readStoredAuth(): PersistedAuth | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAuth>;
    if (
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      !parsed.user ||
      typeof parsed.user.id !== "string" ||
      typeof parsed.user.email !== "string"
    ) {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return { token: parsed.token, user: parsed.user };
  } catch {
    return null;
  }
}

function writeStoredAuth(auth: PersistedAuth | null): void {
  try {
    if (!auth) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(auth));
    }
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
  authModalOpen: boolean;
  authModalMode: "login" | "signup";
  sessionExpiredNotice: boolean;
  setSession: (session: AuthResponse) => void;
  logout: (expired?: boolean) => void;
  openAuthModal: (mode?: "login" | "signup") => void;
  closeAuthModal: () => void;
  clearExpiredNotice: () => void;
}

const initial = readStoredAuth();

export const useAuthStore = create<AuthState>((set) => ({
  token: initial?.token ?? null,
  user: initial?.user ?? null,
  authModalOpen: false,
  authModalMode: "login",
  sessionExpiredNotice: false,

  setSession(session) {
    writeStoredAuth({ token: session.token, user: session.user });
    set({
      token: session.token,
      user: session.user,
      authModalOpen: false,
      sessionExpiredNotice: false,
    });
  },

  logout(expired = false) {
    writeStoredAuth(null);
    set({
      token: null,
      user: null,
      sessionExpiredNotice: expired,
      ...(expired ? { authModalOpen: true, authModalMode: "login" as const } : {}),
    });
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

configureApiAuth({
  getToken: () => useAuthStore.getState().token,
  onUnauthorized: () => {
    if (useAuthStore.getState().token) {
      useAuthStore.getState().logout(true);
    }
  },
});
