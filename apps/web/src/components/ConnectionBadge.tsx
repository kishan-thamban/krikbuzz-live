import type { MatchWsStatus } from "../lib/matchState.ts";

const STATUS_META: Record<
  MatchWsStatus,
  { label: string; dot: string; badgeClass: string }
> = {
  connected: {
    label: "Live",
    dot: "bg-accent animate-live-pulse",
    badgeClass: "kb-badge kb-badge-live",
  },
  connecting: {
    label: "Connecting",
    dot: "bg-warning",
    badgeClass: "kb-badge kb-badge-warning",
  },
  reconnecting: {
    label: "Reconnecting",
    dot: "bg-warning animate-live-pulse",
    badgeClass: "kb-badge kb-badge-warning",
  },
  disconnected: {
    label: "Offline",
    dot: "bg-text-muted",
    badgeClass: "kb-badge kb-badge-neutral",
  },
};

export function ConnectionBadge({ status }: { status: MatchWsStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      role="status"
      aria-live="polite"
      className={meta.badgeClass}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} aria-hidden="true" />
      {meta.label}
    </span>
  );
}
