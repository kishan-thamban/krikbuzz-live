import { deriveExtrasSummary, type BallEvent } from "@krikbuzz/shared";

export function formatBallPill(ball: BallEvent): {
  label: string;
  tone: string;
  srLabel: string;
} {
  if (ball.wicket) {
    return {
      label: ball.totalRuns > 0 ? `W+${ball.totalRuns}` : "W",
      tone: "border-danger/45 bg-danger-soft text-[#ec928b]",
      srLabel: `Wicket${ball.totalRuns > 0 ? ` and ${ball.totalRuns} runs` : ""}`,
    };
  }

  if (ball.runs === 6 && ball.legalBall) {
    return {
      label: "6",
      tone: "border-warning/45 bg-warning-soft text-[#ecc984]",
      srLabel: "Six runs",
    };
  }

  if (ball.runs === 4 && ball.legalBall) {
    return {
      label: "4",
      tone: "border-success/45 bg-success-soft text-[#96d89a]",
      srLabel: "Four runs",
    };
  }

  const tags = deriveExtrasSummary(ball);
  if (tags.length > 0) {
    return {
      label: tags[0] ?? `${ball.totalRuns}`,
      tone: "border-white/[0.16] bg-white/[0.08] text-[#d3d9d0]",
      srLabel: `${ball.totalRuns} runs (${tags.join(", ")})`,
    };
  }

  if (ball.totalRuns === 0) {
    return {
      label: "•",
      tone: "border-border-subtle bg-white/[0.04] text-text-muted",
      srLabel: "Dot ball",
    };
  }

  return {
    label: String(ball.totalRuns),
    tone: "border-border-strong bg-white/[0.07] text-text-primary",
    srLabel: `${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}`,
  };
}
