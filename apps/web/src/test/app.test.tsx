import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { BallEvent } from "@krikbuzz/shared";
import { ApiError, api, type MatchScoreboardView } from "../lib/api.ts";
import {
  AUTH_STORAGE_KEY,
  handleAuthStorageEvent,
  readStoredAuth,
  useAuthStore,
} from "../store/authStore.ts";
import { HomePage } from "../pages/HomePage.tsx";
import { AuthModal } from "../components/AuthModal.tsx";
import { BallFeed } from "../components/BallFeed.tsx";
import { MatchFigures } from "../components/MatchFigures.tsx";
import { Navbar } from "../components/Navbar.tsx";
import { PredictionsPanel } from "../components/PredictionsPanel.tsx";
import { ScoreboardHeader } from "../components/ScoreboardHeader.tsx";
import { ChatPanel } from "../components/ChatPanel.tsx";
import { AskMatchPanel } from "../components/AskMatchPanel.tsx";
import {
  loadScorecardSnapshot,
  saveScorecardSnapshot,
  SCORECARD_CACHE_PREFIX,
} from "../lib/scorecardCache.ts";
import { App } from "../App.tsx";

const sampleMatch: MatchScoreboardView = {
  id: "demo",
  name: "Mumbai Strikers vs Delhi Royals",
  teamA: "Mumbai Strikers",
  teamB: "Delhi Royals",
  status: "live",
  oversLimit: 5,
  cycle: 1,
  nextSeq: 3,
  competition: "Krikbuzz Live Demo",
  startTime: "2026-12-23T04:00:00.000Z",
  currentInnings: 1,
  target: null,
  innings1: { cycle: 1, innings: 1, runs: 10, extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 }, wickets: 1, legalBalls: 2, overs: "0.2", runRate: 30, lastSeq: 2, totalDeliveries: 2 },
  innings2: { cycle: 1, innings: 2, runs: 0, extras: { wideRuns: 0, noBallRuns: 0, byeRuns: 0, legByeRuns: 0, penaltyRuns: 0, total: 0 }, wickets: 0, legalBalls: 0, overs: "0.0", runRate: 0, lastSeq: 0, totalDeliveries: 0 },
  battingTeam: "Mumbai Strikers",
  bowlingTeam: "Delhi Royals",
  striker: "A. Sharma",
  nonStriker: "R. Verma",
  bowler: "K. Singh",
  lastSeq: 2,
};

const sampleBalls: BallEvent[] = [
  {
    id: "b1",
    matchId: "demo",
    seq: 1,
    cycle: 1,
    innings: 1,
    over: 0,
    ball: 1,
    battingTeam: "Mumbai Strikers",
    bowlingTeam: "Delhi Royals",
    batter: "A. Sharma",
    bowler: "K. Singh",
    runs: 6,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    extras: 0,
    totalRuns: 6,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    legalBall: true,
    commentary: "Launched straight over long-on for six!",
    commentaryAt: "2026-12-23T05:00:02.000Z",
    timestamp: "2026-12-23T05:00:00.000Z",
  },
  {
    id: "b2",
    matchId: "demo",
    seq: 2,
    cycle: 1,
    innings: 1,
    over: 0,
    ball: 2,
    battingTeam: "Mumbai Strikers",
    bowlingTeam: "Delhi Royals",
    batter: "A. Sharma",
    bowler: "K. Singh",
    runs: 4,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    penaltyRuns: 0,
    extras: 0,
    totalRuns: 4,
    wicket: false,
    dismissalType: null,
    dismissedBatter: null,
    legalBall: true,
    commentary: null,
    commentaryAt: null,
    timestamp: "2026-12-23T05:00:03.000Z",
  },
];

class StubWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  public onopen: (() => void) | null = null;
  public onmessage: ((e: { data: string }) => void) | null = null;
  public onerror: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public readyState = 1;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  close() {
    this.readyState = 3;
  }
}

beforeEach(() => {
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  useAuthStore.setState({
    token: null,
    user: null,
    authStatus: "unauthenticated",
    authModalOpen: false,
    authModalMode: "login",
    sessionExpiredNotice: false,
  });
  vi.stubGlobal("WebSocket", StubWebSocket);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HomePage", () => {
  it("renders featured demo match and handles empty and error+retry states", async () => {
    const listSpy = vi
      .spyOn(api, "listMatches")
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce({ matches: [] })
      .mockResolvedValueOnce({ matches: [sampleMatch] });
    vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });

    render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>,
    );

    // Error state first
    expect(await screen.findByText(/Unable to reach match feed/i)).toBeInTheDocument();
    expect(screen.getByText(/Network down/i)).toBeInTheDocument();

    // Retry -> empty state
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(await screen.findByText(/No matches scheduled yet/i)).toBeInTheDocument();

    // Refresh -> featured demo match
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    expect(
      await screen.findByRole("heading", { name: /Mumbai Strikers vs Delhi Royals/i }),
    ).toBeInTheDocument();
    expect(screen.getByText("10/1")).toBeInTheDocument();
    expect(listSpy).toHaveBeenCalledTimes(3);
  });

  it("auto-updates live scores every 10s with bounded recent-ball options, skips redundant fetches, avoids overlaps, and cleans up on unmount", async () => {
    vi.useFakeTimers();
    try {
      const updatedMatch: MatchScoreboardView = {
        ...sampleMatch,
        lastSeq: 3,
        nextSeq: 4,
        innings1: {
          ...sampleMatch.innings1,
          runs: 16,
          legalBalls: 3,
          overs: "0.3",
          runRate: 32,
          lastSeq: 3,
          totalDeliveries: 3,
        },
      };

      let resolveDeferred: ((v: { matches: MatchScoreboardView[] }) => void) | null = null;
      const listSpy = vi
        .spyOn(api, "listMatches")
        .mockResolvedValueOnce({ matches: [sampleMatch] })
        .mockResolvedValueOnce({ matches: [sampleMatch] }) // same lastSeq -> skip getBalls
        .mockResolvedValueOnce({ matches: [updatedMatch] }) // new lastSeq -> fetch getBalls
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveDeferred = resolve;
            }),
        );
      const ballsSpy = vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });

      const { unmount } = render(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );

      // Initial load (deferred 0ms timer) uses bounded limit=6 and active cycle
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("10/1")).toBeInTheDocument();
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(ballsSpy).toHaveBeenCalledTimes(1);
      expect(ballsSpy).toHaveBeenNthCalledWith(1, "demo", 0, {
        limit: 6,
        cycle: sampleMatch.cycle,
      });

      // No premature poll at 3s or 9s
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // +10s poll with unchanged cycle:lastSeq -> no redundant getBalls call
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(ballsSpy).toHaveBeenCalledTimes(1);

      // +10s poll with updated score and lastSeq -> UI updates automatically & fetches bounded recent balls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);
      expect(ballsSpy).toHaveBeenCalledTimes(2);
      expect(ballsSpy).toHaveBeenNthCalledWith(2, "demo", 0, {
        limit: 6,
        cycle: updatedMatch.cycle,
      });
      expect(screen.getByText("16/1")).toBeInTheDocument();
      expect(screen.getByText("(0.3 ov)")).toBeInTheDocument();

      // Slow in-flight poll prevents overlapping manual Refresh request
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);
      fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
      expect(listSpy).toHaveBeenCalledTimes(4);

      await act(async () => {
        resolveDeferred?.({ matches: [updatedMatch] });
      });

      // Unmount cleans up timer so no further polls occur
      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls every 60s when no match is live and switches to 10s once a match becomes live", async () => {
    vi.useFakeTimers();
    try {
      const upcomingMatch: MatchScoreboardView = {
        ...sampleMatch,
        status: "upcoming",
        lastSeq: 0,
        nextSeq: 1,
        innings1: {
          ...sampleMatch.innings1,
          runs: 0,
          wickets: 0,
          legalBalls: 0,
          overs: "0.0",
          runRate: 0,
          lastSeq: 0,
          totalDeliveries: 0,
        },
      };
      const liveMatch: MatchScoreboardView = { ...sampleMatch, status: "live" };

      const listSpy = vi
        .spyOn(api, "listMatches")
        .mockResolvedValueOnce({ matches: [upcomingMatch] })
        .mockResolvedValueOnce({ matches: [liveMatch] })
        .mockResolvedValueOnce({ matches: [liveMatch] });
      vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });

      const { unmount } = render(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // No poll at 10s or 59s while only upcoming matches exist
      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // At 60s, poll discovers match transitioned to live
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("10/1")).toBeInTheDocument();

      // Polling automatically accelerates to 10s while live (no duplicate timers)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses polling when tab is hidden and refreshes immediately when visible again", async () => {
    vi.useFakeTimers();
    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let isHidden = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => isHidden,
    });

    try {
      const listSpy = vi.spyOn(api, "listMatches").mockResolvedValue({ matches: [sampleMatch] });
      vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });

      const { unmount } = render(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Hide tab -> polling stops
      isHidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Show tab -> immediate refresh and resumes 10s live polling
      isHidden = false;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      unmount();
    } finally {
      if (origHidden) {
        Object.defineProperty(document, "hidden", origHidden);
      } else {
        Reflect.deleteProperty(document, "hidden");
      }
      vi.useRealTimers();
    }
  });
});

describe("AuthModal", () => {
  it("validates input, handles login/signup, and displays expired session notice", async () => {
    const loginSpy = vi.spyOn(api, "login").mockResolvedValue({
      token: "jwt-123",
      user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
    });

    useAuthStore.setState({
      authModalOpen: true,
      authModalMode: "login",
      sessionExpiredNotice: true,
    });

    render(<AuthModal />);
    expect(screen.getByText(/Your session expired/i)).toBeInTheDocument();

    // Invalid email triggers validation error without calling API
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "bad-email" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    const submitBtn = screen.getByRole("button", { name: /^Log in$/i });
    fireEvent.click(submitBtn);
    expect(await screen.findByText(/invalid email/i)).toBeInTheDocument();
    expect(loginSpy).not.toHaveBeenCalled();

    // Valid login succeeds and stores session
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "priya@example.com" } });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(useAuthStore.getState().user?.name).toBe("Priya");
      expect(useAuthStore.getState().authModalOpen).toBe(false);
    });
    expect(loginSpy).toHaveBeenCalledWith({
      email: "priya@example.com",
      password: "password123",
    });
  });

  it("handles signup API failure gracefully", async () => {
    vi.spyOn(api, "signup").mockRejectedValue(
      new ApiError(409, "An account with this email already exists."),
    );

    useAuthStore.setState({ authModalOpen: true, authModalMode: "signup" });
    render(<AuthModal />);

    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Arjun" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "arjun@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "securepass1" } });
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));

    expect(
      await screen.findByText(/already exists/i),
    ).toBeInTheDocument();
  });
});

function makeUnsignedJwt(expOffsetSeconds: number): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: "u1",
    role: "fan",
    tokenVersion: 0,
    exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
  });
  return `${header}.${payload}.sig`;
}

describe("Auth session hydration, stale-401 protection, and cross-tab sync", () => {
  it("validates persisted auth strictly and removes corrupt entries", () => {
    window.localStorage.setItem(AUTH_STORAGE_KEY, "{not-json");
    expect(readStoredAuth()).toBeNull();
    expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: "tok",
        user: { id: "u1", email: "a@b.com", name: "A", role: "superadmin", createdAt: "2026-12-24T00:00:00.000Z" },
      }),
    );
    expect(readStoredAuth()).toBeNull();
    expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: "tok",
        user: { id: "u1", email: "a@b.com", name: "A", role: "fan", createdAt: "invalid-date" },
      }),
    );
    expect(readStoredAuth()).toBeNull();
    expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  });

  it("verifies stored token via /api/auth/me before showing authenticated UI and updates stale user", async () => {
    const validToken = makeUnsignedJwt(3600);
    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: validToken,
        user: {
          id: "u1",
          email: "priya@example.com",
          name: "Stale Name",
          role: "admin",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    );

    let resolveMe!: (value: { user: { id: string; email: string; name: string; role: "fan"; createdAt: string } }) => void;
    const meSpy = vi.spyOn(api, "getMe").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMe = resolve;
        }),
    );

    act(() => {
      useAuthStore.setState({ token: validToken, user: null, authStatus: "hydrating" });
    });

    render(
      <MemoryRouter>
        <Navbar />
      </MemoryRouter>,
    );

    // While hydrating, neither stale Admin/name nor Login button renders as verified.
    expect(screen.getByLabelText("Verifying session")).toBeInTheDocument();
    expect(screen.queryByText("Stale Name")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin")).not.toBeInTheDocument();

    const hydratePromise = useAuthStore.getState().hydrateSession();
    expect(meSpy).toHaveBeenCalledWith(validToken);

    await act(async () => {
      resolveMe({
        user: {
          id: "u1",
          email: "priya@example.com",
          name: "Priya Live",
          role: "fan",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      });
      await hydratePromise;
    });

    expect(useAuthStore.getState().authStatus).toBe("authenticated");
    expect(screen.getByText("Priya Live")).toBeInTheDocument();
    expect(screen.queryByText("Admin")).not.toBeInTheDocument();
    expect(readStoredAuth()?.user.name).toBe("Priya Live");
    expect(readStoredAuth()?.user.role).toBe("fan");
  });

  it("clears invalid/revoked and expired sessions cleanly during hydration", async () => {
    const expiredToken = makeUnsignedJwt(-60);
    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: expiredToken,
        user: { id: "u1", email: "a@b.com", name: "A", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      }),
    );
    const meSpy = vi.spyOn(api, "getMe");
    act(() => {
      useAuthStore.setState({ token: expiredToken, user: null, authStatus: "hydrating" });
    });
    await act(async () => {
      await useAuthStore.getState().hydrateSession();
    });
    expect(meSpy).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().authStatus).toBe("unauthenticated");
    expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();

    // Server 401 on non-expired revoked token clears storage cleanly
    const revokedToken = makeUnsignedJwt(3600);
    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: revokedToken,
        user: { id: "u1", email: "a@b.com", name: "A", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      }),
    );
    meSpy.mockRejectedValueOnce(new ApiError(401, "Invalid or expired token"));
    act(() => {
      useAuthStore.setState({ token: revokedToken, user: null, authStatus: "hydrating" });
    });
    await act(async () => {
      await useAuthStore.getState().hydrateSession();
    });
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().authStatus).toBe("unauthenticated");
    expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  });

  it("ignores stale 401 from an old session after another user signs in", async () => {
    const tokenA = makeUnsignedJwt(3600);
    const tokenB = makeUnsignedJwt(7200);
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    act(() => {
      useAuthStore.getState().setSession({
        token: tokenA,
        user: { id: "u1", email: "a@b.com", name: "Alice", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      });
    });

    const staleRequest = api.getMyPredictions("demo", 1).catch(() => null);

    // Switch session to User B before User A's request finishes with 401
    act(() => {
      useAuthStore.getState().setSession({
        token: tokenB,
        user: { id: "u2", email: "b@b.com", name: "Bob", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      });
    });

    await act(async () => {
      resolveFetch(
        new Response(JSON.stringify({ error: "Invalid or expired token" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await staleRequest;
    });

    // User B MUST remain authenticated!
    expect(useAuthStore.getState().token).toBe(tokenB);
    expect(useAuthStore.getState().user?.id).toBe("u2");
    expect(useAuthStore.getState().authStatus).toBe("authenticated");
    expect(useAuthStore.getState().sessionExpiredNotice).toBe(false);
    expect(useAuthStore.getState().authModalOpen).toBe(false);

    // A 401 matching the CURRENT token (User B) DOES log out and flag expired session
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "Invalid or expired token" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await act(async () => {
      await api.getMyPredictions("demo", 1).catch(() => null);
    });
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().sessionExpiredNotice).toBe(true);
    expect(useAuthStore.getState().authModalOpen).toBe(true);
  });

  it("synchronizes logout and account switching across tabs via storage events", async () => {
    const tokenA = makeUnsignedJwt(3600);
    const tokenB = makeUnsignedJwt(7200);
    const userA = { id: "u1", email: "a@b.com", name: "Alice", role: "fan" as const, createdAt: "2026-12-24T00:00:00.000Z" };
    const userB = { id: "u2", email: "b@b.com", name: "Bob", role: "admin" as const, createdAt: "2026-12-24T00:00:00.000Z" };

    act(() => {
      useAuthStore.getState().setSession({ token: tokenA, user: userA });
    });

    // Cross-tab logout (storage key removed)
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
    act(() => {
      handleAuthStorageEvent(new StorageEvent("storage", { key: AUTH_STORAGE_KEY }));
    });
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().authStatus).toBe("unauthenticated");

    // Cross-tab account switch (different token written -> re-verified via /api/auth/me)
    const meSpy = vi.spyOn(api, "getMe").mockResolvedValueOnce({ user: userB });
    window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: tokenB, user: userB }));
    await act(async () => {
      handleAuthStorageEvent(new StorageEvent("storage", { key: AUTH_STORAGE_KEY }));
      await Promise.resolve();
    });
    expect(meSpy).toHaveBeenCalledWith(tokenB);
    await waitFor(() => {
      expect(useAuthStore.getState().authStatus).toBe("authenticated");
      expect(useAuthStore.getState().user?.id).toBe("u2");
      expect(useAuthStore.getState().user?.role).toBe("admin");
    });
  });

  it("awaits an in-flight logout before submitting an immediate login", async () => {
    const tokenA = makeUnsignedJwt(3600);
    const tokenB = makeUnsignedJwt(7200);
    const events: string[] = [];

    let resolveLogout!: (value: { ok: boolean }) => void;
    vi.spyOn(api, "logout").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          events.push("logout:start");
          resolveLogout = (val) => {
            events.push("logout:end");
            resolve(val);
          };
        }),
    );
    const loginSpy = vi.spyOn(api, "login").mockImplementationOnce(async () => {
      events.push("login:start");
      return {
        token: tokenB,
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      };
    });

    act(() => {
      useAuthStore.getState().setSession({
        token: tokenA,
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      });
    });

    // Click logout (starts in-flight POST /api/auth/logout), then immediately submit login
    act(() => {
      useAuthStore.getState().logout(false);
      useAuthStore.setState({ authModalOpen: true, authModalMode: "login" });
    });

    render(<AuthModal />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "priya@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: /^Log in$/i }));

    // Login MUST NOT fire while logout is still in flight
    await Promise.resolve();
    expect(events).toEqual(["logout:start"]);
    expect(loginSpy).not.toHaveBeenCalled();

    // Once logout resolves, login proceeds cleanly and stores the new token
    await act(async () => {
      resolveLogout({ ok: true });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(events).toEqual(["logout:start", "logout:end", "login:start"]);
      expect(useAuthStore.getState().token).toBe(tokenB);
      expect(useAuthStore.getState().authStatus).toBe("authenticated");
    });
  });

  it("exits hydrating state on transient 503 while preserving stored token and ignoring stale hydration", async () => {
    const tokenA = makeUnsignedJwt(3600);
    const tokenB = makeUnsignedJwt(7200);
    window.localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        token: tokenA,
        user: { id: "u1", email: "a@b.com", name: "Alice", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      }),
    );

    vi.spyOn(api, "getMe").mockRejectedValueOnce(new ApiError(503, "Service unavailable"));
    act(() => {
      useAuthStore.setState({ token: tokenA, user: null, authStatus: "hydrating" });
    });

    const { unmount } = render(
      <MemoryRouter>
        <Navbar />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("Verifying session")).toBeInTheDocument();

    await act(async () => {
      await useAuthStore.getState().hydrateSession();
    });

    // Not stuck on "Verifying session", unverified UI not shown, stored token preserved
    expect(screen.queryByLabelText("Verifying session")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Log in$/i })).toBeInTheDocument();
    expect(useAuthStore.getState().authStatus).toBe("unauthenticated");
    expect(useAuthStore.getState().user).toBeNull();
    expect(readStoredAuth()?.token).toBe(tokenA);
    unmount();

    // Stale hydration response resolving AFTER a newer login MUST NOT overwrite the new session
    let resolveStaleMe!: (val: { user: { id: string; email: string; name: string; role: "fan"; createdAt: string } }) => void;
    vi.spyOn(api, "getMe").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleMe = resolve;
        }),
    );
    act(() => {
      useAuthStore.setState({ token: tokenA, user: null, authStatus: "hydrating" });
    });
    const staleHydration = useAuthStore.getState().hydrateSession();

    // New login completes before stale /me responds
    act(() => {
      useAuthStore.getState().setSession({
        token: tokenB,
        user: { id: "u2", email: "b@b.com", name: "Bob", role: "admin", createdAt: "2026-12-24T00:00:00.000Z" },
      });
    });

    await act(async () => {
      resolveStaleMe({
        user: { id: "u1", email: "a@b.com", name: "Alice", role: "fan", createdAt: "2026-12-24T00:00:00.000Z" },
      });
      await staleHydration;
    });

    expect(useAuthStore.getState().token).toBe(tokenB);
    expect(useAuthStore.getState().user?.id).toBe("u2");
    expect(useAuthStore.getState().user?.role).toBe("admin");
    expect(useAuthStore.getState().authStatus).toBe("authenticated");
  });
});

describe("PredictionsPanel", () => {
  it("submits prediction, renders leaderboard, and shows locked state when expectedOver is null", async () => {
    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
      });
    });
    vi.spyOn(api, "getMyPredictions").mockResolvedValue({
      matchId: "demo",
      cycle: 1,
      predictions: [],
    });
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      matchId: "demo",
      cycle: null,
      leaderboard: [
        { rank: 1, userId: "u1", name: "Priya", points: 13, predictionsCount: 2, exactHits: 1 },
      ],
    });
    const submitSpy = vi.spyOn(api, "submitPrediction").mockResolvedValue({
      prediction: {
        id: "p1",
        userId: "u1",
        matchId: "demo",
        cycle: 1,
        innings: 1,
        over: 1,
        bucket: "6-10",
        points: 0,
        settledAt: null,
        actualRuns: null,
        actualBucket: null,
        createdAt: "2026-12-23T05:00:00.000Z",
      },
    });

    const { rerender } = render(
      <PredictionsPanel
        matchId="demo"
        activeCycle={1}
        expectedOver={{ innings: 1, over: 1 }}
        leaderboardVersion={0}
      />,
    );

    expect(await screen.findByText("Priya")).toBeInTheDocument();
    expect(screen.getByText("13")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "6-10" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit prediction/i }));

    expect(await screen.findByText(/Locked in "6-10"/i)).toBeInTheDocument();
    expect(submitSpy).toHaveBeenCalledWith("demo", {
      innings: 1,
      over: 1,
      bucket: "6-10",
    });

    // Switching users or logging out must clear the previous user's confirmation feedback banner
    act(() => {
      useAuthStore.setState({
        token: "jwt-other-fan",
        user: { id: "u2", email: "arjun@example.com", name: "Arjun", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
      });
    });
    expect(screen.queryByText(/Locked in "6-10"/i)).not.toBeInTheDocument();

    rerender(
      <PredictionsPanel
        matchId="demo"
        activeCycle={1}
        expectedOver={null}
        leaderboardVersion={0}
      />,
    );
    expect(screen.getByText(/Predictions are locked right now/i)).toBeInTheDocument();
  });

  it("restores persisted prediction confirmation after remount and clears on logout", async () => {
    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
      });
    });
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      matchId: "demo",
      cycle: null,
      leaderboard: [],
    });
    const myPredSpy = vi.spyOn(api, "getMyPredictions").mockResolvedValue({
      matchId: "demo",
      cycle: 1,
      predictions: [
        {
          id: "p-persisted",
          userId: "u1",
          matchId: "demo",
          cycle: 1,
          innings: 1,
          over: 2,
          bucket: "11+",
          points: 0,
          settledAt: null,
          actualRuns: null,
          actualBucket: null,
          createdAt: "2026-12-23T05:00:00.000Z",
        },
      ],
    });

    const { unmount } = render(
      <PredictionsPanel
        matchId="demo"
        activeCycle={1}
        expectedOver={{ innings: 1, over: 2 }}
        leaderboardVersion={0}
      />,
    );

    expect(await screen.findByText(/You predicted/i)).toBeInTheDocument();
    expect(screen.getByText("11+")).toBeInTheDocument();
    expect(myPredSpy).toHaveBeenCalledWith("demo", 1);

    // Remount simulates browser refresh -> confirmation restored from backend
    unmount();
    render(
      <PredictionsPanel
        matchId="demo"
        activeCycle={1}
        expectedOver={{ innings: 1, over: 2 }}
        leaderboardVersion={0}
      />,
    );
    expect(await screen.findByText(/You predicted/i)).toBeInTheDocument();

    // Logout clears persisted prediction confirmation
    act(() => {
      useAuthStore.setState({ token: null, user: null });
    });
    await waitFor(() => {
      expect(screen.queryByText(/You predicted/i)).not.toBeInTheDocument();
    });
  });
});

describe("ChatPanel", () => {
  it("shows login prompt when logged out and never optimistically renders rejected messages", async () => {
    const { rerender } = render(<ChatPanel matchId="demo" messages={[]} />);
    expect(
      screen.getByRole("button", { name: /Log in to join the conversation/i }),
    ).toBeInTheDocument();

    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
      });
    });

    const onAccepted = vi.fn();
    const sendSpy = vi
      .spyOn(api, "sendChatMessage")
      .mockRejectedValueOnce(
        new ApiError(422, "Blocked", { reason: "abusive language" }),
      )
      .mockRejectedValueOnce(new ApiError(429, "Too many messages", undefined, 7))
      .mockRejectedValueOnce(new ApiError(503, "Moderation down"))
      .mockResolvedValueOnce({
        message: {
          id: "m1",
          matchId: "demo",
          userId: "u1",
          userName: "Priya",
          text: "What a boundary!",
          createdAt: "2026-12-23T05:00:00.000Z",
        },
      });

    rerender(
      <ChatPanel matchId="demo" messages={[]} onMessageAccepted={onAccepted} />,
    );

    const input = screen.getByLabelText("Chat message");
    const sendBtn = screen.getByRole("button", { name: /Send chat message/i });

    // 422 moderation block
    fireEvent.change(input, { target: { value: "bad message" } });
    fireEvent.click(sendBtn);
    expect(await screen.findByText(/Message blocked by moderation: abusive language/i)).toBeInTheDocument();
    expect(onAccepted).not.toHaveBeenCalled();

    // 429 rate limit
    fireEvent.click(sendBtn);
    expect(await screen.findByText(/Try again in 7s/i)).toBeInTheDocument();

    // 503 unavailable
    fireEvent.click(sendBtn);
    expect(await screen.findByText(/moderation is currently unavailable/i)).toBeInTheDocument();

    // 201 accepted calls onMessageAccepted and clears input
    fireEvent.change(input, { target: { value: "What a boundary!" } });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onAccepted).toHaveBeenCalledTimes(1);
    });
    expect(sendSpy).toHaveBeenCalledTimes(4);
    expect(input).toHaveValue("");
  });
});

describe("AskMatchPanel", () => {
  it("submits suggested questions and distinguishes transient 503/429 from unconfigured state", async () => {
    vi.spyOn(api, "askMatch")
      .mockResolvedValueOnce({ answer: "A. Sharma leads with 10 runs off 2 balls." })
      .mockRejectedValueOnce(new ApiError(503, "Temporary outage", undefined, 15))
      .mockRejectedValueOnce(
        new ApiError(429, "Daily Ask the Match quota reached.", undefined, 60),
      );

    render(<AskMatchPanel matchId="demo" providerConfigured={true} />);
    fireEvent.click(screen.getByRole("button", { name: "Who is the top scorer?" }));
    expect(
      await screen.findByText(/A. Sharma leads with 10 runs/i),
    ).toBeInTheDocument();

    // Transient 503 stays retryable and does NOT falsely claim no provider is configured
    fireEvent.click(screen.getByRole("button", { name: "What is the current run rate?" }));
    const transientAlert = await screen.findByRole("alert");
    expect(transientAlert).toHaveTextContent(/temporarily unavailable\. Try again in 15s/i);
    expect(screen.getByLabelText("Ask a question about this match")).not.toBeDisabled();
    expect(screen.getByText("Temp Offline")).toBeInTheDocument();

    // 429 rate-limit surfaces Retry-After cleanly
    fireEvent.click(screen.getByRole("button", { name: "How many wickets have fallen?" }));
    expect(await screen.findByText(/Try again in 60s/i)).toBeInTheDocument();
  });

  it("hides voice mic gracefully when SpeechRecognition is unsupported and enables it when supported", () => {
    const { unmount } = render(<AskMatchPanel matchId="demo" providerConfigured={true} />);
    expect(screen.queryByRole("button", { name: /Speak your question/i })).not.toBeInTheDocument();
    unmount();

    const startMock = vi.fn();
    class MockSpeechRecognition {
      lang = "en-US";
      interimResults = false;
      maxAlternatives = 1;
      onresult: ((ev: { results: Array<Array<{ transcript: string }>> }) => void) | null = null;
      onerror: (() => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        startMock();
        this.onresult?.({ results: [[{ transcript: "What is the score?" }]] });
        this.onend?.();
      }
      stop() {}
      abort() {}
    }

    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = MockSpeechRecognition;
    try {
      render(<AskMatchPanel matchId="demo" providerConfigured={true} />);
      const micBtn = screen.getByRole("button", { name: /Speak your question/i });
      fireEvent.click(micBtn);
      expect(startMock).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText("Ask a question about this match")).toHaveValue(
        "What is the score?",
      );
    } finally {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    }
  });

  it("honestly disables Chat, Ask Match, and AI commentary when server capabilities are off", () => {
    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: { id: "u1", email: "priya@example.com", name: "Priya", role: "fan", createdAt: "2026-12-23T04:00:00.000Z" },
      });
    });
    const chatSpy = vi.spyOn(api, "sendChatMessage");
    const askSpy = vi.spyOn(api, "askMatch");

    render(
      <>
        <ChatPanel matchId="demo" messages={[]} moderationConfigured={false} />
        <AskMatchPanel matchId="demo" providerConfigured={false} />
        <BallFeed balls={sampleBalls} loading={false} commentaryEnabled={false} />
      </>,
    );

    expect(screen.getByText(/Sending is paused until server moderation is configured/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toBeDisabled();
    expect(screen.getByRole("button", { name: /Send chat message/i })).toBeDisabled();

    expect(screen.getByText(/No LLM provider is configured on the server/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Ask a question about this match")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Who is the top scorer?" })).toBeDisabled();

    expect(screen.getByText(/AI commentary off/i)).toBeInTheDocument();
    expect(chatSpy).not.toHaveBeenCalled();
    expect(askSpy).not.toHaveBeenCalled();
  });
});

describe("MatchPage via App", () => {
  it("loads live scoreboard, ball feed with commentary, and persisted chat history", async () => {
    window.history.pushState({}, "", "/matches/demo");
    vi.spyOn(api, "getMatch").mockResolvedValue({ match: sampleMatch });
    vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });
    vi.spyOn(api, "getChatHistory").mockResolvedValue({
      messages: [
        {
          id: "c-hist-1",
          matchId: "demo",
          userId: "u1",
          userName: "Priya",
          text: "Persisted chat survives refresh!",
          createdAt: "2026-12-23T05:00:01.000Z",
        },
      ],
    });
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      chatModeration: false,
      askMatch: false,
      commentary: false,
    });
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      matchId: "demo",
      cycle: null,
      leaderboard: [],
    });

    render(<App />);

    expect(await screen.findByText("10/0")).toBeInTheDocument();
    expect(screen.getByText(/Launched straight over long-on for six!/i)).toBeInTheDocument();
    expect(screen.getByText(/Persisted chat survives refresh!/i)).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("shows most recent 6 deliveries on narrow screens and all 8 chronologically on wider screens without clipping", () => {
    const eightBalls: BallEvent[] = Array.from({ length: 8 }, (_, idx) => ({
      ...sampleBalls[0]!,
      id: `rb-${idx + 1}`,
      seq: idx + 1,
      ball: idx + 1,
      runs: idx % 5,
      totalRuns: idx % 5,
      commentary: null,
      commentaryAt: null,
    }));

    const { unmount } = render(
      <ScoreboardHeader
        match={sampleMatch}
        state={{
          cycle: 1,
          status: "live",
          innings: 1,
          over: 1,
          nextBallPosition: 3,
          legalBallsInOver: 2,
          target: null,
          battingTeam: sampleMatch.teamA,
          bowlingTeam: sampleMatch.teamB,
          striker: sampleMatch.striker,
          nonStriker: sampleMatch.nonStriker,
          bowler: sampleMatch.bowler,
          innings1: sampleMatch.innings1,
          innings2: sampleMatch.innings2,
          isCycleComplete: false,
          shouldStartNewCycle: false,
        }}
        activeCycle={1}
        recentBalls={eightBalls}
        wsStatus="connected"
        firstInningsBattingTeam={sampleMatch.teamA}
      />,
    );

    const recentLabel = screen.getByText("Recent");
    const ribbon = recentLabel.nextElementSibling as HTMLElement;
    expect(ribbon.className).toContain("flex-wrap");
    expect(ribbon.className).not.toContain("overflow-x-auto");
    expect(ribbon.className).not.toContain("no-scrollbar");

    const wrappers = Array.from(ribbon.children) as HTMLElement[];
    expect(wrappers).toHaveLength(8);
    expect(wrappers[0]!.className).toContain("hidden");
    expect(wrappers[0]!.className).toContain("sm:inline-flex");
    expect(wrappers[1]!.className).toContain("hidden");
    expect(wrappers[1]!.className).toContain("sm:inline-flex");
    for (let i = 2; i < 8; i++) {
      expect(wrappers[i]!.className).not.toContain("hidden");
    }

    // Chronological order preserved (oldest to newest: 0, 1, 2, 3, 4, 0, 1, 2)
    expect(wrappers.map((w) => w.textContent)).toEqual([
      "•",
      "1",
      "2",
      "3",
      "4",
      "•",
      "1",
      "2",
    ]);
    // Screen-reader striker announcement instead of bare asterisk
    expect(screen.getByText(/\(on strike\)/i)).toBeInTheDocument();
    unmount();
  });

  it("renders three-highlight innings summary and supports keyboard tab navigation in MatchFigures", () => {
    const inn2Ball: BallEvent = {
      ...sampleBalls[0]!,
      id: "inn2-1",
      seq: 3,
      innings: 2,
      over: 0,
      ball: 1,
      battingTeam: "Delhi Royals",
      bowlingTeam: "Mumbai Strikers",
      batter: "Rishabh Pant",
      bowler: "Jasprit Bumrah",
      runs: 4,
      totalRuns: 4,
      wicket: false,
      legalBall: true,
      commentary: null,
      commentaryAt: null,
    };

    render(
      <MatchFigures
        balls={[...sampleBalls, inn2Ball]}
        cycle={1}
        innings={2}
        innings1Score={sampleMatch.innings1}
        innings2Score={sampleMatch.innings2}
        striker="Rishabh Pant"
        nonStriker="David Warner"
      />,
    );

    expect(screen.getByText("Top Scorer")).toBeInTheDocument();
    expect(screen.getByText("Best Bowler")).toBeInTheDocument();
    expect(screen.getByText("Boundaries")).toBeInTheDocument();
    expect(screen.getByText("1×4 · 0×6")).toBeInTheDocument();

    const inn2Tab = screen.getByRole("tab", { name: "Inn 2" });
    const inn1Tab = screen.getByRole("tab", { name: "Inn 1" });
    expect(inn2Tab).toHaveAttribute("aria-selected", "true");
    expect(inn2Tab).toHaveAttribute("tabindex", "0");
    expect(inn1Tab).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(inn2Tab, { key: "ArrowLeft" });
    expect(inn1Tab).toHaveAttribute("aria-selected", "true");
    expect(inn1Tab).toHaveFocus();
  });

  it("supports roving keyboard arrow navigation on prediction bucket radios", () => {
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      matchId: "demo",
      cycle: null,
      leaderboard: [],
    });

    render(
      <PredictionsPanel
        matchId="demo"
        activeCycle={1}
        expectedOver={{ innings: 1, over: 2 }}
        leaderboardVersion={0}
      />,
    );

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios[0]).toHaveAttribute("tabindex", "0");
    expect(radios[1]).toHaveAttribute("tabindex", "-1");

    radios[0]!.focus();
    fireEvent.keyDown(radios[0]!, { key: "ArrowRight" });
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveFocus();

    fireEvent.keyDown(radios[1]!, { key: "End" });
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    expect(radios[2]).toHaveFocus();
  });

  it("caches and validates offline scorecard snapshots safely and discards corrupt data", () => {
    saveScorecardSnapshot("demo", sampleMatch, sampleBalls);
    const loaded = loadScorecardSnapshot("demo");
    expect(loaded).not.toBeNull();
    expect(loaded!.match.id).toBe("demo");
    expect(loaded!.balls).toHaveLength(sampleBalls.length);
    expect(Number.isNaN(Date.parse(loaded!.savedAt))).toBe(false);

    // Corrupt entry is removed cleanly instead of throwing
    window.localStorage.setItem(`${SCORECARD_CACHE_PREFIX}demo`, "{bad-json");
    expect(loadScorecardSnapshot("demo")).toBeNull();

    // Mismatched matchId is rejected and removed
    window.localStorage.setItem(
      `${SCORECARD_CACHE_PREFIX}demo`,
      JSON.stringify({ match: { ...sampleMatch, id: "other" }, balls: [], savedAt: new Date().toISOString() }),
    );
    expect(loadScorecardSnapshot("demo")).toBeNull();
    expect(window.localStorage.getItem(`${SCORECARD_CACHE_PREFIX}demo`)).toBeNull();
  });

  it("supports keyboard arrow navigation on AuthModal login/signup tabs", () => {
    useAuthStore.setState({ authModalOpen: true, authModalMode: "login" });
    render(<AuthModal />);
    const loginTab = screen.getByRole("tab", { name: "Log in" });
    const signupTab = screen.getByRole("tab", { name: "Sign up" });
    expect(loginTab).toHaveAttribute("tabindex", "0");
    expect(signupTab).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(loginTab, { key: "ArrowRight" });
    expect(useAuthStore.getState().authModalMode).toBe("signup");
    expect(signupTab).toHaveFocus();

    fireEvent.keyDown(signupTab, { key: "ArrowLeft" });
    expect(useAuthStore.getState().authModalMode).toBe("login");
    expect(loginTab).toHaveFocus();
  });

  it("wires unique aria-controls and role=tabpanel relationships across MatchPage tabs", async () => {
    window.history.pushState({}, "", "/matches/demo");
    vi.spyOn(api, "getMatch").mockResolvedValue({ match: sampleMatch });
    vi.spyOn(api, "getBalls").mockResolvedValue({ balls: sampleBalls });
    vi.spyOn(api, "getChatHistory").mockResolvedValue({ messages: [] });
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      chatModeration: false,
      askMatch: false,
      commentary: false,
      wicketPush: false,
    });
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      matchId: "demo",
      cycle: null,
      leaderboard: [],
    });

    // Helper to stub matchMedia for mobile (<1024px) vs desktop (>=1024px)
    const stubViewport = (desktop: boolean) => {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: desktop && query.includes("1024px"),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
          onchange: null,
        })),
      });
    };

    // 1) Mobile mode (<1024px): ALL 4 mobile tabs map to role="tabpanel"
    stubViewport(false);
    const { unmount } = render(<App />);
    expect(await screen.findByText("10/0")).toBeInTheDocument();

    const allMobileModeTabs = screen.getAllByRole("tab");
    const ids = new Set<string>();
    for (const tab of allMobileModeTabs) {
      expect(tab.id.length).toBeGreaterThan(0);
      expect(ids.has(tab.id)).toBe(false);
      ids.add(tab.id);
      const controls = tab.getAttribute("aria-controls");
      expect(controls).toBeTruthy();
      const panel = document.getElementById(controls!);
      expect(panel).not.toBeNull();
      expect(panel?.getAttribute("role"), `${tab.id} -> ${controls}`).toBe("tabpanel");
    }

    const mobileList = screen.getByRole("tablist", { name: "Match sections" });
    const mobileTabs = Array.from(mobileList.querySelectorAll('[role="tab"]')) as HTMLElement[];
    expect(mobileTabs.map((t) => t.id)).toEqual([
      "match-mobile-tab-live",
      "match-mobile-tab-predict",
      "match-mobile-tab-chat",
      "match-mobile-tab-ask",
    ]);
    expect(mobileTabs[0]).toHaveAttribute("aria-selected", "true");
    mobileTabs[0]!.focus();
    fireEvent.keyDown(mobileTabs[0]!, { key: "ArrowRight" });
    expect(mobileTabs[1]).toHaveAttribute("aria-selected", "true");
    expect(mobileTabs[1]).toHaveFocus();
    const predictPanel = document.getElementById("match-panel-predict");
    expect(predictPanel?.getAttribute("role")).toBe("tabpanel");
    expect(predictPanel?.getAttribute("aria-labelledby")).toBe("match-mobile-tab-predict");

    const panelIds = ["match-panel-live", "match-panel-predict", "match-panel-chat", "match-panel-ask"];
    for (const pid of panelIds) {
      expect(document.querySelectorAll(`#${pid}`)).toHaveLength(1);
    }

    const railList = screen.getByRole("tablist", { name: "Fan panels" });
    const railTabs = Array.from(railList.querySelectorAll('[role="tab"]')) as HTMLElement[];
    expect(railTabs.map((t) => t.id)).toEqual([
      "match-rail-tab-predict",
      "match-rail-tab-chat",
      "match-rail-tab-ask",
    ]);
    expect(railTabs.map((t) => t.getAttribute("aria-controls"))).toEqual([
      "match-panel-predict",
      "match-panel-chat",
      "match-panel-ask",
    ]);
    expect(railTabs[0]).toHaveAttribute("aria-selected", "true");
    unmount();

    // 2) Desktop mode (>=1024px): rail panels point aria-labelledby to desktop rail tabs,
    //    and the always-visible live broadcast column omits role="tabpanel".
    stubViewport(true);
    render(<App />);
    expect(await screen.findByText("10/0")).toBeInTheDocument();
    expect(document.getElementById("match-panel-live")?.getAttribute("role")).toBeNull();
    expect(document.getElementById("match-panel-predict")?.getAttribute("aria-labelledby")).toBe(
      "match-rail-tab-predict",
    );
    expect(document.getElementById("match-panel-chat")?.getAttribute("aria-labelledby")).toBe(
      "match-rail-tab-chat",
    );
    expect(document.getElementById("match-panel-ask")?.getAttribute("aria-labelledby")).toBe(
      "match-rail-tab-ask",
    );
  });
});
