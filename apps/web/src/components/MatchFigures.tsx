import type { BallEvent, Innings } from "@krikbuzz/shared";
import { computeInningsFigures } from "../lib/matchState.ts";

export function MatchFigures({
  balls,
  cycle,
  innings,
}: {
  balls: readonly BallEvent[];
  cycle: number;
  innings: Innings;
}) {
  const { batters, bowlers } = computeInningsFigures(balls, cycle, innings);

  if (batters.length === 0 && bowlers.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="Batting and bowling figures"
      className="grid gap-3 md:grid-cols-2"
    >
      <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#111720]">
        <div className="border-b border-white/[0.06] px-3.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Batting · Innings {innings}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.05] text-[10px] uppercase tracking-wider text-slate-500">
                <th className="px-3.5 py-2 font-medium">Batter</th>
                <th className="px-2 py-2 text-right font-medium">R</th>
                <th className="px-2 py-2 text-right font-medium">B</th>
                <th className="px-2 py-2 text-right font-medium">4/6</th>
                <th className="px-3.5 py-2 text-right font-medium">SR</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {batters.slice(0, 6).map((b) => (
                <tr key={b.batter} className="hover:bg-white/[0.02]">
                  <td className="max-w-[140px] truncate px-3.5 py-2 font-medium text-slate-100">
                    {b.batter}
                    {b.dismissed ? (
                      <span className="ml-1 text-[10px] text-red-400">out</span>
                    ) : null}
                  </td>
                  <td className="px-2 py-2 text-right font-mono font-bold text-white tabular-nums">
                    {b.runs}
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-slate-400 tabular-nums">
                    {b.balls}
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-slate-400 tabular-nums">
                    {b.fours}/{b.sixes}
                  </td>
                  <td className="px-3.5 py-2 text-right font-mono text-slate-400 tabular-nums">
                    {b.strikeRate.toFixed(1)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#111720]">
        <div className="border-b border-white/[0.06] px-3.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Bowling · Innings {innings}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.05] text-[10px] uppercase tracking-wider text-slate-500">
                <th className="px-3.5 py-2 font-medium">Bowler</th>
                <th className="px-2 py-2 text-right font-medium">O</th>
                <th className="px-2 py-2 text-right font-medium">R</th>
                <th className="px-2 py-2 text-right font-medium">W</th>
                <th className="px-3.5 py-2 text-right font-medium">Econ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {bowlers.slice(0, 6).map((bw) => (
                <tr key={bw.bowler} className="hover:bg-white/[0.02]">
                  <td className="max-w-[140px] truncate px-3.5 py-2 font-medium text-slate-100">
                    {bw.bowler}
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-slate-400 tabular-nums">
                    {bw.overs}
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-slate-300 tabular-nums">
                    {bw.runs}
                  </td>
                  <td className="px-2 py-2 text-right font-mono font-bold text-emerald-300 tabular-nums">
                    {bw.wickets}
                  </td>
                  <td className="px-3.5 py-2 text-right font-mono text-slate-400 tabular-nums">
                    {bw.economy.toFixed(1)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
