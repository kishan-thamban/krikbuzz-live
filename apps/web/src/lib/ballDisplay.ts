import { deriveExtrasSummary, type BallEvent } from "@krikbuzz/shared";

export function formatBallPill(ball: BallEvent): {
  label: string;
  tone: string;
  srLabel: string;
} {
  if (ball.wicket) {
    return {
      label: ball.totalRuns > 0 ? `W+${ball.totalRuns}` : "W",
      tone: "bg-danger-soft text-[#ec928b] ring-1 ring-danger/40",
      srLabel: `Wicket${ball.totalRuns > 0 ? ` and ${ball.totalRuns} runs` : ""}`,
    };
  }

  if (ball.runs === 6 && ball.legalBall) {
    return {
      label: "6",
      tone: "bg-warning-soft text-[#ecc984] ring-1 ring-warning/45",
      srLabel: "Six runs",
    };
  }

  if (ball.runs === 4 && ball.legalBall) {
    return {
      label: "4",
      tone: "bg-success-soft text-[#96d89a] ring-1 ring-success/45",
      srLabel: "Four runs",
    };
  }

  const tags = deriveExtrasSummary(ball);
  if (tags.length > 0) {
    return {
      label: tags[0] ?? `${ball.totalRuns}`,
      tone: "bg-white/[0.08] text-[#d3d9d0] ring-1 ring-white/[0.14]",
      srLabel: `${ball.totalRuns} runs (${tags.join(", ")})`,
    };
  }

  if (ball.totalRuns === 0) {
    return {
      label: "•",
      tone: "bg-white/[0.04] text-text-muted ring-1 ring-border-subtle",
      srLabel: "Dot ball",
    };
  }

  return {
    label: String(ball.totalRuns),
    tone: "bg-white/[0.07] text-text-primary ring-1 ring-border-strong",
    srLabel: `${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}`,
  };
}
