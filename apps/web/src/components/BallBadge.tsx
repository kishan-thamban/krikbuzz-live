import type { BallEvent } from "@krikbuzz/shared";
import { formatBallPill } from "../lib/ballDisplay.ts";

export function BallBadge({
  ball,
  size = "md",
}: {
  ball: BallEvent;
  size?: "sm" | "md";
}) {
  const { label, tone, srLabel } = formatBallPill(ball);
  const dims =
    size === "sm"
      ? "h-7 min-w-[28px] px-1.5 text-[11px]"
      : "h-8 min-w-[32px] px-2 text-xs";

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-md font-mono font-bold tabular-nums ${dims} ${tone}`}
      title={srLabel}
      aria-label={srLabel}
    >
      {label}
    </span>
  );
}
