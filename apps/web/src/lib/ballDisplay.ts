import { deriveExtrasSummary, type BallEvent } from "@krikbuzz/shared";

export function formatBallPill(ball: BallEvent): {
  label: string;
  tone: string;
  srLabel: string;
} {
  if (ball.wicket) {
    return {
      label: ball.totalRuns > 0 ? `W+${ball.totalRuns}` : "W",
      tone: "bg-red-500/20 text-red-300 ring-1 ring-red-500/40",
      srLabel: `Wicket${ball.totalRuns > 0 ? ` and ${ball.totalRuns} runs` : ""}`,
    };
  }

  if (ball.runs === 6 && ball.legalBall) {
    return {
      label: "6",
      tone: "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/45",
      srLabel: "Six runs",
    };
  }

  if (ball.runs === 4 && ball.legalBall) {
    return {
      label: "4",
      tone: "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/45",
      srLabel: "Four runs",
    };
  }

  const tags = deriveExtrasSummary(ball);
  if (tags.length > 0) {
    return {
      label: tags[0] ?? `${ball.totalRuns}`,
      tone: "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30",
      srLabel: `${ball.totalRuns} runs (${tags.join(", ")})`,
    };
  }

  if (ball.totalRuns === 0) {
    return {
      label: "•",
      tone: "bg-white/[0.04] text-slate-400 ring-1 ring-white/[0.08]",
      srLabel: "Dot ball",
    };
  }

  return {
    label: String(ball.totalRuns),
    tone: "bg-white/[0.07] text-slate-100 ring-1 ring-white/[0.12]",
    srLabel: `${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}`,
  };
}
