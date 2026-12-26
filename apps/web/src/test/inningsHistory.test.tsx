import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { InningsHistoryResponse, InningsSummaryResponse } from "@krikbuzz/shared";
import { InningsHistoryPanel } from "../components/InningsHistoryPanel.tsx";
import { api } from "../lib/api.ts";

const HISTORY_FIXTURE: InningsHistoryResponse = {
  matchId: "demo",
  activeCycle: 2,
  entries: [
    {
      matchId: "demo",
      cycle: 2,
      innings: 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      deliveries: 4,
      runs: 9,
      wickets: 0,
      legalBalls: 4,
      overs: "0.4",
      completed: false,
      status: "in_progress",
      hasSummary: false,
      summarySource: null,
      generatedAt: null,
    },
    {
      matchId: "demo",
      cycle: 1,
      innings: 2,
      battingTeam: "Australia",
      bowlingTeam: "India",
      deliveries: 6,
      runs: 18,
      wickets: 0,
      legalBalls: 3,
      overs: "0.3",
      completed: true,
      status: "completed_no_summary",
      hasSummary: false,
      summarySource: null,
      generatedAt: null,
    },
    {
      matchId: "demo",
      cycle: 1,
      innings: 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      deliveries: 6,
      runs: 16,
      wickets: 1,
      legalBalls: 6,
      overs: "1.0",
      completed: true,
      status: "completed_with_summary",
      hasSummary: true,
      summarySource: "ai",
      generatedAt: "2026-12-26T10:00:00.000Z",
    },
  ],
};

function makeDetail(cycle: number, innings: 1 | 2, headline: string, runs: number): InningsSummaryResponse {
  return {
    matchId: "demo",
    cycle,
    innings,
    status: "ready",
    source: "ai",
    cached: false,
    persisted: true,
    generatedAt: "2026-12-26T10:05:00.000Z",
    summary: {
      headline,
      overview: `Completed cycle ${cycle} innings ${innings} at ${runs} runs.`,
      batting: "Top batter dominated.",
      bowling: "Bowlers worked hard.",
      turningPoints: "Key boundary sequence shifted momentum.",
    },
    highlights: {
      topScorer: { batter: "Rohit Sharma", runs: 14, balls: 5 },
      bestBowler: { bowler: "Mitchell Starc", wickets: 1, runs: 16, overs: "1.0" },
      totalBoundaries: 3,
      totalFours: 2,
      totalSixes: 1,
    },
    scorecard: {
      battingTeam: innings === 1 ? "India" : "Australia",
      bowlingTeam: innings === 1 ? "Australia" : "India",
      runs,
      wickets: innings === 1 ? 1 : 0,
      overs: innings === 1 ? "1.0" : "0.3",
      runRate: innings === 1 ? 16 : 36,
      extras: 0,
      target: innings === 2 ? 17 : null,
      chaseOutcome: innings === 2 ? "Australia chased down 17 with 10 wickets remaining." : null,
      battingFigures: [
        {
          batter: innings === 1 ? "Rohit Sharma" : "Travis Head",
          runs: innings === 1 ? 14 : 18,
          ballsFaced: innings === 1 ? 5 : 3,
          fours: innings === 1 ? 2 : 0,
          sixes: innings === 1 ? 1 : 3,
          dismissed: innings === 1,
          dismissalType: innings === 1 ? "BOWLED" : null,
        },
      ],
      bowlingFigures: [
        {
          bowler: innings === 1 ? "Mitchell Starc" : "Jasprit Bumrah",
          overs: innings === 1 ? "1.0" : "0.3",
          runsConceded: runs,
          wickets: innings === 1 ? 1 : 0,
          economy: innings === 1 ? 16 : 36,
        },
      ],
      topPartnerships: [
        {
          wicketNumber: 1,
          runs: innings === 1 ? 14 : 18,
          legalBalls: innings === 1 ? 5 : 3,
          overs: innings === 1 ? "0.5" : "0.3",
          battersInvolved: innings === 1 ? ["Rohit Sharma", "Yashasvi Jaiswal"] : ["Travis Head", "David Warner"],
          broken: innings === 1,
          dismissedBatter: innings === 1 ? "Rohit Sharma" : null,
          brokenAtOver: innings === 1 ? "0.5" : null,
          bowler: innings === 1 ? "Mitchell Starc" : null,
        },
      ],
      turningPoints: [
        {
          type: "big_over",
          over: "Over 1",
          description: `${runs} runs conceded`,
          scoreAfter: `${runs}/${innings === 1 ? 1 : 0}`,
        },
      ],
    },
  };
}

describe("InningsHistoryPanel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("navigates archived cycles, generates missing summary, clears stale content, and returns to live", async () => {
    vi.spyOn(api, "getInningsHistory").mockResolvedValue(HISTORY_FIXTURE);
    const summarySpy = vi
      .spyOn(api, "getInningsSummary")
      .mockResolvedValueOnce(makeDetail(1, 1, "India reached 16/1", 16))
      .mockResolvedValueOnce(makeDetail(1, 2, "Australia surged to 18/0", 18));

    render(<InningsHistoryPanel matchId="demo" activeCycle={2} currentInnings={1} />);

    // Completed entries appear with clear AI Recap vs Generate labels; live in-progress is excluded
    const inn1Btn = await screen.findByRole("button", { name: /Cycle 1 · Inn 1/i });
    const inn2Btn = screen.getByRole("button", { name: /Cycle 1 · Inn 2/i });
    expect(inn1Btn).toHaveTextContent("AI Recap");
    expect(inn2Btn).toHaveTextContent("Generate");
    expect(screen.queryByRole("button", { name: /Cycle 2 · Inn 1/i })).not.toBeInTheDocument();

    // Open Cycle 1 Inn 1
    fireEvent.click(inn1Btn);
    expect(await screen.findByText("India reached 16/1")).toBeInTheDocument();
    expect(screen.getByText("Historical · Cycle 1 · Innings 1")).toBeInTheDocument();
    expect(screen.getByText("Not live")).toBeInTheDocument();
    expect(screen.getByText("Rohit Sharma")).toBeInTheDocument();
    expect(screen.getByText("Mitchell Starc")).toBeInTheDocument();

    // Switch to Cycle 1 Inn 2 -> stale Inn 1 headline disappears, chip updates from Generate -> AI Recap
    fireEvent.click(inn2Btn);
    expect(screen.queryByText("India reached 16/1")).not.toBeInTheDocument();
    expect(await screen.findByText("Australia surged to 18/0")).toBeInTheDocument();
    expect(screen.getByText("Travis Head")).toBeInTheDocument();
    await waitFor(() => {
      expect(inn2Btn).toHaveTextContent("AI Recap");
    });
    expect(summarySpy).toHaveBeenCalledTimes(2);

    // Return to live closes the archive detail view
    fireEvent.click(screen.getByRole("button", { name: /Back to live innings/i }));
    expect(screen.queryByText("Australia surged to 18/0")).not.toBeInTheDocument();
  });

  it("handles history fetch error and detail fetch error with working retry controls", async () => {
    const histSpy = vi
      .spyOn(api, "getInningsHistory")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(HISTORY_FIXTURE);
    const detailSpy = vi
      .spyOn(api, "getInningsSummary")
      .mockRejectedValueOnce(new Error("detail boom"))
      .mockResolvedValueOnce(makeDetail(1, 1, "Recovered recap", 16));

    render(<InningsHistoryPanel matchId="demo" activeCycle={2} currentInnings={1} />);
    expect(await screen.findByText(/Could not load innings history/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const inn1Btn = await screen.findByRole("button", { name: /Cycle 1 · Inn 1/i });
    expect(histSpy).toHaveBeenCalledTimes(2);

    fireEvent.click(inn1Btn);
    expect(await screen.findByText(/Unable to load this historical innings summary/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered recap")).toBeInTheDocument();
    expect(detailSpy).toHaveBeenCalledTimes(2);
  });
});
