import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { InningsSummaryResponse } from "@krikbuzz/shared";
import { InningsSummaryCard } from "../components/InningsSummaryCard.tsx";
import { api } from "../lib/api.ts";

function makeReadySummary(innings: 1 | 2, cycle: number, headline: string): InningsSummaryResponse {
  return {
    matchId: "demo",
    cycle,
    innings,
    status: "ready",
    source: "ai",
    cached: false,
    generatedAt: "2026-12-26T09:30:00.000Z",
    summary: {
      headline,
      overview: `Overview for cycle ${cycle} innings ${innings}.`,
      batting: "Top scorer led the way.",
      bowling: "Bowlers struck at key moments.",
      turningPoints: "Big middle over shifted momentum.",
    },
    highlights: {
      topScorer: { batter: "Rohit Sharma", runs: 42, balls: 25 },
      bestBowler: { bowler: "Mitchell Starc", wickets: 2, runs: 18, overs: "2.0" },
      totalBoundaries: 7,
      totalFours: 5,
      totalSixes: 2,
    },
  };
}

describe("InningsSummaryCard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips fetching when innings is incomplete or AI is disabled", () => {
    const spy = vi.spyOn(api, "getInningsSummary");
    const { rerender } = render(
      <InningsSummaryCard matchId="demo" cycle={1} innings={1} completed={false} aiEnabled={true} />,
    );
    expect(spy).not.toHaveBeenCalled();

    rerender(
      <InningsSummaryCard matchId="demo" cycle={1} innings={1} completed={true} aiEnabled={false} />,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows loading state, renders AI recap badge and sections, and clears stale recap on cycle/innings change", async () => {
    let resolveFirst!: (val: InningsSummaryResponse) => void;
    let resolveSecond!: (val: InningsSummaryResponse) => void;

    const spy = vi
      .spyOn(api, "getInningsSummary")
      .mockImplementationOnce(
        () => new Promise<InningsSummaryResponse>((resolve) => { resolveFirst = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise<InningsSummaryResponse>((resolve) => { resolveSecond = resolve; }),
      );

    const { rerender } = render(
      <InningsSummaryCard matchId="demo" cycle={1} innings={1} completed={true} aiEnabled={true} />,
    );

    expect(screen.getByText(/Generating AI innings recap/i)).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(1);

    resolveFirst(makeReadySummary(1, 1, "India surge to 150/4"));
    expect(await screen.findByText("India surge to 150/4")).toBeInTheDocument();
    expect(screen.getByText("AI-generated")).toBeInTheDocument();
    expect(screen.getByText("Top scorer led the way.")).toBeInTheDocument();
    expect(screen.getByText("Big middle over shifted momentum.")).toBeInTheDocument();

    // Switching to cycle 2 must immediately hide cycle 1's summary (no stale recap!)
    rerender(
      <InningsSummaryCard matchId="demo" cycle={2} innings={1} completed={true} aiEnabled={true} />,
    );
    expect(screen.queryByText("India surge to 150/4")).not.toBeInTheDocument();
    expect(screen.getByText(/Generating AI innings recap/i)).toBeInTheDocument();

    resolveSecond(makeReadySummary(1, 2, "Australia rally to 162/5"));
    await waitFor(() => {
      expect(screen.getByText("Australia rally to 162/5")).toBeInTheDocument();
    });
  });

  it("shows subtle honest fallback note when API returns fallback or network error", async () => {
    vi.spyOn(api, "getInningsSummary")
      .mockResolvedValueOnce({
        matchId: "demo",
        cycle: 1,
        innings: 1,
        status: "fallback",
        source: "deterministic",
        cached: false,
        generatedAt: null,
        reason: "rate_limited",
        summary: null,
        highlights: {
          topScorer: null,
          bestBowler: null,
          totalBoundaries: 0,
          totalFours: 0,
          totalSixes: 0,
        },
      })
      .mockRejectedValueOnce(new Error("Network error"));

    const { rerender } = render(
      <InningsSummaryCard matchId="demo" cycle={1} innings={1} completed={true} aiEnabled={true} />,
    );
    expect(await screen.findByText(/AI recap unavailable for innings 1/i)).toBeInTheDocument();

    rerender(
      <InningsSummaryCard matchId="demo" cycle={1} innings={2} completed={true} aiEnabled={true} />,
    );
    expect(await screen.findByText(/AI recap unavailable for innings 2/i)).toBeInTheDocument();
  });
});
