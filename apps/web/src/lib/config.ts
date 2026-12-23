const apiBaseRaw = import.meta.env.VITE_API_BASE_URL as string | undefined;
const wsBaseRaw = import.meta.env.VITE_WS_BASE_URL as string | undefined;

export const API_BASE_URL = (apiBaseRaw ?? "").replace(/\/+$/, "");

export function buildWsUrl(matchId: string, since: number): string {
  const safeSince = Math.max(0, Math.floor(since));
  const query = `matchId=${encodeURIComponent(matchId)}&since=${safeSince}`;

  if (wsBaseRaw && wsBaseRaw.trim().length > 0) {
    return `${wsBaseRaw.replace(/\/+$/, "")}/ws?${query}`;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws?${query}`;
}
