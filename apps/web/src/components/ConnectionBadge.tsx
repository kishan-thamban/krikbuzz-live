import type { MatchWsStatus } from "../lib/matchState.ts";

const STATUS_META: Record<
  MatchWsStatus,
  { label: string; dot: string; text: string; bg: string }
> = {
  connected: {
    label: "Live",
    dot: "bg-emerald-400 animate-live-pulse",
    text: "text-emerald-300",
    bg: "border-emerald-500/30 bg-emerald-500/10",
  },
  connecting: {
    label: "Connecting",
    dot: "bg-amber-400",
    text: "text-amber-300",
    bg: "border-amber-500/30 bg-amber-500/10",
  },
  reconnecting: {
    label: "Reconnecting",
    dot: "bg-amber-400 animate-live-pulse",
    text: "text-amber-300",
    bg: "border-amber-500/30 bg-amber-500/10",
  },
  disconnected: {
    label: "Offline",
    dot: "bg-slate-400",
    text: "text-slate-300",
    bg: "border-white/10 bg-white/[0.04]",
  },
};

export function ConnectionBadge({ status }: { status: MatchWsStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${meta.bg} ${meta.text}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} aria-hidden="true" />
      {meta.label}
    </span>
  );
}
