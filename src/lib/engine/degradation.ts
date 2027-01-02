import type { EngineResult, Market } from "./types";

/** Explicit marker shared by selector, API withholding, and UI rendering. */
export function isProvisionalPick(market: Pick<Market, "status" | "degraded">): boolean {
  return market.degraded === true || market.status === "PROVISIONAL";
}

/**
 * Collect provisional picks without losing them when an earlier withholding
 * layer clears the ordinary Top-N and market arrays. Flagged rank-only rows
 * are considered as well as the current Top-10 and registry.
 */
export function provisionalMarkets(
  prediction: Pick<
    EngineResult,
    "markets" | "top1" | "top3" | "top5" | "top10" | "rankOnlyMarkets"
  >,
): Market[] {
  const byId = new Map<string, Market>();
  const collect = (markets: readonly Market[] | undefined): void => {
    for (const market of markets ?? []) {
      if (!isProvisionalPick(market)) continue;
      const existing = byId.get(market.id);
      // Prefer the representation carrying the specific evidence explanation;
      // withholding can otherwise encounter a sparse clone before the full pick.
      if (!existing || (!existing.degradationReason && market.degradationReason)) {
        byId.set(market.id, market);
      }
    }
  };
  collect(prediction.top10);
  collect(prediction.rankOnlyMarkets);
  collect(prediction.markets);
  collect(prediction.top1);
  collect(prediction.top3);
  collect(prediction.top5);
  return [...byId.values()];
}
