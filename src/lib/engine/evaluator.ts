// ĞIGI GIVØ — Post-match market evaluator.
// Evaluates every market against real ESPN boxscore data by dispatching
// through the MARKET REGISTRY (./registry.ts) — the same kernel the cron
// settlement path uses, so live and end-of-day settlement can never drift.
// Only markets that the selector marks as verifiable should reach here —
// all PENDING-prone markets (Exact, 4+, HT, Correct Score) are excluded
// upstream.

import type { FixtureLite } from "../espn";
import type { EngineResult, Market } from "./types";
import { provisionalMarkets } from "./degradation";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import {
  resolveMarketDefinition,
  registryStatsFromBoxscore,
  type RegistryResult,
} from "./registry";

export function evaluateFinishedMatch(
  fx:        FixtureLite,
  res:       EngineResult,
  boxscore?: Record<string, number> | null,
): void {
  const hScore = parseNonNegativeIntegerScore(fx.home.score);
  const aScore = parseNonNegativeIntegerScore(fx.away.score);
  if (hScore === null || aScore === null) return;

  const bs = boxscore ?? null;
  const registryResult: RegistryResult = {
    homeName: fx.home.name,
    awayName: fx.away.name,
    homeScore: hScore,
    awayScore: aScore,
  };
  const registryStats = registryStatsFromBoxscore(bs);

  const settleMarket = (m: Market): void => {
    let outcome: "HIT" | "MISS" | "PENDING" = "PENDING";

    const definition = resolveMarketDefinition(
      { marketId: m.id, marketName: m.name, selection: m.selection },
      registryResult,
    );
    if (definition) {
      const evaluation = definition.evaluate(
        registryStats,
        registryResult,
        {
          marketName: m.name,
          selection: m.selection,
          marketId: m.id,
          // The live evaluator runs right after the whistle — inside the
          // settlement grace window, so unavailable data stays PENDING.
          graceElapsed: false,
        },
      );
      // HIT/MISS come straight from the kernel; void (push / no-data) and
      // pending defer to the settlement pass, which owns the VOID/PUSH
      // vocabulary and the 24h grace escalation.
      if (evaluation.outcome === "won") outcome = "HIT";
      else if (evaluation.outcome === "lost") outcome = "MISS";
    }

    m.outcome = outcome;
  };

  // Never settle a degraded fallback, including a clone whose registry row was
  // marked but whose Top-N object was not. Rank E uses rankEStatus and is not
  // affected by this A–D marker.
  const degradedIds = new Set(provisionalMarkets(res).map((market) => market.id));

  // Evaluate every market object, including Rank D consensus clones in
  // top10 / top5 / top3 / top1 that are not the same references as `markets`.
  const seen = new Set<Market>();
  for (const m of [...res.markets, ...res.top10, ...res.top5, ...res.top3, ...res.top1]) {
    if (degradedIds.has(m.id) || seen.has(m)) continue;
    seen.add(m);
    settleMarket(m);
  }

  // Tally Top-10 outcomes, excluding informational fallback picks.
  let t10Hits = 0, t10Eval = 0;
  for (const m of res.top10) {
    if (degradedIds.has(m.id)) continue;
    if      (m.outcome === "HIT")  { t10Eval++; t10Hits++; }
    else if (m.outcome === "MISS") { t10Eval++; }
    // PENDING stays — it means the stat source didn't have it
  }
  res.hitCount       = t10Hits;
  res.evaluatedCount = t10Eval;
}
