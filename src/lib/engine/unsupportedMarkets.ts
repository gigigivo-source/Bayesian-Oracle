import type { EngineResult, Market } from "./types";

/**
 * The current football feeds expose Double Chance only as an aggregate Bzzoiro
 * consensus line. That is not a named sportsbook quote, so the market is
 * withheld from user-facing picks and betting trackers until a supported direct
 * bookmaker source is available.
 */
export const DOUBLE_CHANCE_WITHHELD_REASON =
  "Double Chance is temporarily withheld: available feeds provide aggregate consensus, not a named bookmaker quote.";

export function isDoubleChanceMarket(market: Pick<Market, "name"> | string): boolean {
  const name = typeof market === "string" ? market : market.name;
  return /double\s+chance/i.test(name);
}

/**
 * Player-level props (anytime scorer, brace, player shots/assists …) are
 * withheld from lockable and captured bets. No registered canonical source
 * publishes player-level match stats — all 14 handlers are team-level — so a
 * captured player-prop leg can never be settled and would only ride the 24h
 * grace window to a silent no-data VOID. The decision record is
 * docs/PLAYER_PROPS_DECISION.md; a dedicated player-stat feed is the
 * precondition for lifting this.
 */
export const PLAYER_PROP_WITHHELD_REASON =
  "Player props are withheld: no registered stats source publishes player-level match data, so they cannot be settled.";

export function isPlayerPropMarket(market: Pick<Market, "name"> | string): boolean {
  const name = typeof market === "string" ? market : market.name;
  // Explicit player markers only — team markets such as "Both Teams To Score"
  // or "{team} Total Shots O/U" must never match. ("scorer" matches inside
  // "goalscorer" on purpose — there is no word boundary before it.)
  return /scorer|\bbrace\b|player props?|player to\b|assists o\/u|to assist/i.test(name);
}

/** Filter serialized pick rows without changing their order or other fields. */
export function withoutDoubleChancePicks<T extends { name?: string | null }>(picks: readonly T[]): T[] {
  return picks.filter((pick) => !isDoubleChanceMarket(pick.name ?? ""));
}

/** Remove unsupported Double Chance recommendations from every engine tier. */
export function withoutUnsupportedDoubleChance<T extends EngineResult>(prediction: T): T {
  const removed = prediction.markets.filter(isDoubleChanceMarket);
  const hasUnsupportedTier = [
    prediction.top1,
    prediction.top3,
    prediction.top5,
    prediction.top10,
    prediction.rankOnlyMarkets ?? [],
    prediction.safeMode,
    prediction.ultraSafe,
    prediction.rejected,
  ].some((tier) => tier.some(isDoubleChanceMarket));
  if (removed.length === 0 && !hasUnsupportedTier) return prediction;

  const markets = prediction.markets.filter((market) => !isDoubleChanceMarket(market));
  const ranked = prediction.top10.filter((market) => !isDoubleChanceMarket(market));
  const familyCounts: Record<string, number> = {};
  for (const market of markets) familyCounts[market.family] = (familyCounts[market.family] ?? 0) + 1;

  const removedQualified = removed.filter((market) => !market.rejected).length;
  // The engine has already ranked these lists. Filtering its ranked Top 10
  // promotes the next supported pick into each displayed tier without
  // recalculating scores or probabilities. If a caller supplied a sparse or
  // inconsistent Top 10, at least sanitize each original tier independently.
  const fallbackTier = (tier: Market[], limit: number) => {
    const supported = tier.filter((market) => !isDoubleChanceMarket(market));
    return ranked.length > 0 ? ranked.slice(0, limit) : supported;
  };
  return {
    ...prediction,
    markets,
    top1: fallbackTier(prediction.top1, 1),
    top3: fallbackTier(prediction.top3, 3),
    top5: fallbackTier(prediction.top5, 5),
    top10: ranked.length > 0 ? ranked : prediction.top10.filter((market) => !isDoubleChanceMarket(market)),
    rankOnlyMarkets: prediction.rankOnlyMarkets?.filter((market) => !isDoubleChanceMarket(market)),
    safeMode: prediction.safeMode.filter((market) => !isDoubleChanceMarket(market)),
    ultraSafe: prediction.ultraSafe.filter((market) => !isDoubleChanceMarket(market)),
    rejected: prediction.rejected.filter((market) => !isDoubleChanceMarket(market)),
    familyCounts,
    totalMarkets: markets.length,
    qualifiedMarkets: Math.max(0, prediction.qualifiedMarkets - removedQualified),
    calibrationNotes: [...prediction.calibrationNotes, DOUBLE_CHANCE_WITHHELD_REASON],
  };
}
