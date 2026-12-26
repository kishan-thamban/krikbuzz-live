import type {
  AuthResponse,
  AuthUser,
  BallEvent,
  CapabilitiesResponse,
  Innings,
  InningsHistoryResponse,
  InningsScore,
  InningsSummaryResponse,
  LoginRequest,
  MatchSummary,
  PredictionBucket,
  PredictionRequest,
  SignupRequest,
} from "@krikbuzz/shared";
import { API_BASE_URL } from "./config.ts";

export class ApiError extends Error {
  public readonly status: number;
  public readonly details?: unknown;
  public readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    message: string,
    details?: unknown,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface MatchScoreboardView extends MatchSummary {
  competition: string | null;
  startTime: string | null;
  currentInnings: Innings;
  target: number | null;
  innings1: InningsScore;
  innings2: InningsScore;
  battingTeam: string;
  bowlingTeam: string;
  striker: string;
  nonStriker: string;
  bowler: string;
  lastSeq: number;
}

export interface PredictionRecord {
  id: string;
  userId: string;
  matchId: string;
  cycle: number;
  innings: Innings;
  over: number;
  bucket: PredictionBucket;
  points: number;
  settledAt: string | null;
  actualRuns: number | null;
  actualBucket: PredictionBucket | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictionsCount: number;
  exactHits: number;
}

export interface ChatMessageRecord {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
}

let onUnauthorizedCallback: ((failedToken: string | null) => void) | null = null;
let tokenProvider: () => string | null = () => null;

export function configureApiAuth(options: {
  getToken: () => string | null;
  onUnauthorized: (failedToken: string | null) => void;
}): void {
  tokenProvider = options.getToken;
  onUnauthorizedCallback = options.onUnauthorized;
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  config: { auth?: boolean; triggerLogoutOn401?: boolean; tokenOverride?: string | null } = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let requestToken: string | null = null;
  if (config.auth) {
    requestToken =
      config.tokenOverride !== undefined ? config.tokenOverride : tokenProvider();
    if (requestToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${requestToken}`);
    }
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers,
  });

  if (response.status === 401 && config.auth && config.triggerLogoutOn401 !== false) {
    onUnauthorizedCallback?.(requestToken);
  }

  let data: Record<string, unknown> | null = null;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message =
      typeof data?.["error"] === "string"
        ? data["error"]
        : `Request failed (${response.status})`;
    const retryHeader = response.headers.get("retry-after");
    const retryAfterSeconds =
      retryHeader && Number.isFinite(Number(retryHeader))
        ? Number(retryHeader)
        : undefined;
    throw new ApiError(
      response.status,
      message,
      data?.["details"],
      retryAfterSeconds,
    );
  }

  return data as T;
}

export const api = {
  signup(body: SignupRequest): Promise<AuthResponse> {
    return apiRequest<AuthResponse>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  login(body: LoginRequest): Promise<AuthResponse> {
    return apiRequest<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getMe(tokenOverride?: string | null): Promise<{ user: AuthUser }> {
    return apiRequest<{ user: AuthUser }>(
      "/api/auth/me",
      {},
      { auth: true, triggerLogoutOn401: false, tokenOverride },
    );
  },

  logout(tokenOverride?: string | null): Promise<{ ok: boolean }> {
    return apiRequest<{ ok: boolean }>(
      "/api/auth/logout",
      { method: "POST" },
      { auth: true, triggerLogoutOn401: false, tokenOverride },
    );
  },

  listMatches(): Promise<{ matches: MatchScoreboardView[] }> {
    return apiRequest<{ matches: MatchScoreboardView[] }>("/api/matches");
  },

  getMatch(matchId: string): Promise<{ match: MatchScoreboardView }> {
    return apiRequest<{ match: MatchScoreboardView }>(
      `/api/matches/${encodeURIComponent(matchId)}`,
    );
  },

  getBalls(
    matchId: string,
    since = 0,
    options?: { limit?: number; cycle?: number },
  ): Promise<{ balls: BallEvent[]; hasMore?: boolean; nextSince?: number }> {
    const params = new URLSearchParams({
      since: String(Math.max(0, Math.floor(since))),
    });
    if (options?.limit !== undefined) {
      params.set("limit", String(Math.max(1, Math.floor(options.limit))));
    }
    if (options?.cycle !== undefined) {
      params.set("cycle", String(Math.max(1, Math.floor(options.cycle))));
    }
    return apiRequest<{ balls: BallEvent[]; hasMore?: boolean; nextSince?: number }>(
      `/api/matches/${encodeURIComponent(matchId)}/balls?${params.toString()}`,
    );
  },

  getCapabilities(): Promise<CapabilitiesResponse> {
    return apiRequest<CapabilitiesResponse>("/api/capabilities");
  },

  submitPrediction(
    matchId: string,
    body: PredictionRequest,
  ): Promise<{ prediction: PredictionRecord }> {
    return apiRequest<{ prediction: PredictionRecord }>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { auth: true },
    );
  },

  getMyPredictions(
    matchId: string,
    cycle?: number,
  ): Promise<{ matchId: string; cycle: number; predictions: PredictionRecord[] }> {
    const query = cycle !== undefined ? `?cycle=${cycle}` : "";
    return apiRequest<{ matchId: string; cycle: number; predictions: PredictionRecord[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions/me${query}`,
      {},
      { auth: true },
    );
  },

  getLeaderboard(
    matchId: string,
    cycle?: number,
  ): Promise<{ matchId: string; cycle: number | null; leaderboard: LeaderboardEntry[] }> {
    const query = cycle !== undefined ? `?cycle=${cycle}` : "";
    return apiRequest(
      `/api/matches/${encodeURIComponent(matchId)}/leaderboard${query}`,
    );
  },

  getChatHistory(
    matchId: string,
    limit = 50,
  ): Promise<{ messages: ChatMessageRecord[] }> {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    return apiRequest<{ messages: ChatMessageRecord[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat?limit=${safeLimit}`,
    );
  },

  sendChatMessage(
    matchId: string,
    text: string,
  ): Promise<{ message: ChatMessageRecord }> {
    return apiRequest<{ message: ChatMessageRecord }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
      { auth: true },
    );
  },

  askMatch(matchId: string, question: string): Promise<{ answer: string }> {
    return apiRequest<{ answer: string }>(
      `/api/matches/${encodeURIComponent(matchId)}/ask`,
      {
        method: "POST",
        body: JSON.stringify({ question }),
      },
    );
  },

  getInningsSummary(
    matchId: string,
    innings: Innings,
    cycle?: number,
    signal?: AbortSignal,
  ): Promise<InningsSummaryResponse> {
    const params = new URLSearchParams({ innings: String(innings) });
    if (cycle !== undefined) {
      params.set("cycle", String(cycle));
    }
    return apiRequest<InningsSummaryResponse>(
      `/api/matches/${encodeURIComponent(matchId)}/innings-summary?${params.toString()}`,
      signal ? { signal } : {},
    );
  },

  getInningsHistory(
    matchId: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<InningsHistoryResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return apiRequest<InningsHistoryResponse>(
      `/api/matches/${encodeURIComponent(matchId)}/innings-history?${params.toString()}`,
      signal ? { signal } : {},
    );
  },

  getPushConfig(): Promise<{ enabled: boolean; publicKey: string | null }> {
    return apiRequest<{ enabled: boolean; publicKey: string | null }>(
      "/api/push/config",
    );
  },

  getMyPushSubscriptions(
    matchId: string,
  ): Promise<{ subscribed: boolean; endpoints: string[] }> {
    return apiRequest<{ subscribed: boolean; endpoints: string[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/push-subscriptions/me`,
      {},
      { auth: true },
    );
  },

  subscribeWicketPush(
    matchId: string,
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  ): Promise<{
    subscription: { id: string; matchId: string; endpoint: string };
    duplicate: boolean;
  }> {
    return apiRequest(
      `/api/matches/${encodeURIComponent(matchId)}/push-subscriptions`,
      {
        method: "POST",
        body: JSON.stringify(subscription),
      },
      { auth: true },
    );
  },

  unsubscribeWicketPush(
    matchId: string,
    endpoint: string,
  ): Promise<{ removed: number }> {
    return apiRequest<{ removed: number }>(
      `/api/matches/${encodeURIComponent(matchId)}/push-subscriptions`,
      {
        method: "DELETE",
        body: JSON.stringify({ endpoint }),
      },
      { auth: true },
    );
  },
};
