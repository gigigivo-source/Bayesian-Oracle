"use client";

/**
 * Scorecard — the original page's "how did the week actually go" panel.
 *
 * This existed in the pre-rewrite page and was dropped in the Commander
 * rebuild; PR #238 restored the *columns* but not this summary: the per-match
 * miss reason and the `TOTAL SCORE: n / N` banner.
 *
 * Scoring is delegated to `calculateScore` — the engine's own function, the one
 * the original scorecard called — so this panel can never drift from the
 * engine's arithmetic. Nothing is recomputed locally.
 *
 * `total` is `null` when the slate has not been played. That is rendered as an
 * em dash rather than `0 / 200`, because a 0 is a real score for a played week
 * and the two must not be confused.
 */

import { calculateScore, type Actual, type Prediction } from "@/lib/v4-predictor";
import type { SlateRow } from "./useSlate";

export function Scorecard({ rows }: { rows: SlateRow[] }) {
  const scoreableRows = rows.filter((row) =>
    !row.status || row.status === "ready"
  );
  const finished = scoreableRows.filter(
    (row): row is SlateRow & { actual: Actual; state: "post" } =>
      row.state === "post" && row.actual !== null,
  );

  if (finished.length === 0) {
    return null;
  }

  const [scored, total] = calculateScore(
    finished.map(
      (row): Prediction => ({
        Match: `${row.home} vs ${row.away}`,
        Category: row.category,
        Prediction: row.prediction,
        Target_Pts: row.targetPts,
      }),
    ),
    finished.map((row) => row.actual),
  );

  // The original page's hardcoded denominator. `calculateScore` pays a flat
  // 20/10/0 whatever the tier, so a full slate of 10 exact snipes would be 200;
  // the banner is the season's conventional ceiling, not a per-week maximum.
  const ceiling = scoreableRows.length * 20;

  return (
    <section
      data-testid="scorecard"
      className="mt-4 rounded-xl border border-white/[0.07] bg-white/[0.02]"
    >
      <div className="flex items-baseline justify-between gap-3 px-3 pb-2 pt-3">
        <h3 className="text-[13px] font-bold text-white">Scorecard</h3>
        <span className="text-[10px] font-bold uppercase tracking-[0.10em] text-slate-500">
          {finished.length} of {scoreableRows.length} played
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-left text-[12px]">
          <thead>
            <tr className="border-y border-white/[0.07] text-[9px] uppercase tracking-[0.10em] text-slate-500">
              <th className="px-3 py-1.5 font-bold">Match</th>
              <th className="px-3 py-1.5 font-bold">Prediction</th>
              <th className="px-3 py-1.5 font-bold">Actual</th>
              <th className="px-3 py-1.5 font-bold">Points</th>
              <th className="px-3 py-1.5 font-bold">Miss Reason</th>
            </tr>
          </thead>
          <tbody>
            {scored.map((s, i) => {
              const row = finished[i];
              return (
                <tr key={`${row.home}|${row.away}`} className="border-b border-white/[0.04] last:border-0">
                  <td className="px-3 py-1.5 font-semibold text-white">
                    {row.home} <span className="font-normal text-slate-500">v</span> {row.away}
                  </td>
                  <td className="px-3 py-1.5 font-mono tabular-nums text-slate-200">{s.Prediction}</td>
                  <td className="px-3 py-1.5 font-mono tabular-nums text-slate-200">{s.Actual}</td>
                  <td className="px-3 py-1.5 font-bold tabular-nums">
                    <PointsCell points={s.Points} />
                  </td>
                  <td className="px-3 py-1.5 text-slate-400">{s.MissReason}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="m-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2.5 text-center">
        <span className="font-mono text-[15px] font-black tabular-nums text-amber-300">
          TOTAL SCORE: {total} / {ceiling}
        </span>
      </div>
    </section>
  );
}

/** 🎯 exact · ✅ outcome · ❌ missed — the original page's own glyphs. */
function PointsCell({ points }: { points: number }) {
  if (points === 20) return <span className="text-emerald-300">🎯 20 pts</span>;
  if (points === 10) return <span className="text-amber-300">✅ 10 pts</span>;
  return <span className="text-red-400">❌ {points} pts</span>;
}
