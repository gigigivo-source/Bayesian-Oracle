export interface AccumulatorPriceLeg {
  /** Model point-estimate price. Reference only, never an executable quote. */
  fairOdds: number;
  /** Direct bookmaker decimal quote; null when the market has no direct price. */
  bookOdds: number | null;
  /** A combined ticket quote requires the same identified bookmaker on every leg. */
  bookProvider: string | null;
}

export interface AccumulatorPrices {
  /** Present only when every leg is directly quoted by the same named bookmaker. */
  combinedOdds: number | null;
  /** Product of model fair prices; always a model reference, never a payout quote. */
  combinedFairOdds: number;
}

function isDecimalPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 1;
}

function roundToCents(value: number): number | null {
  const scaled = (value + Number.EPSILON) * 100;
  if (!Number.isFinite(scaled)) return null;
  const rounded = Math.round(scaled) / 100;
  return Number.isFinite(rounded) && rounded > 1 ? rounded : null;
}

/** Case-insensitive same-book check that rejects blank/placeholder labels. */
const NON_BOOKMAKER_LABELS = new Set([
  "unknown",
  "n/a",
  "na",
  "none",
  "espn",
  "espn pickcenter",
  "espn pick center",
  "consensus",
  "bzzoiro",
  "bzzoiro consensus",
  "the odds api",
  "fair odds",
  "fair market model",
  "model derived",
]);

function isAggregateOrModelLabel(provider: string): boolean {
  return NON_BOOKMAKER_LABELS.has(provider) ||
    /^(?:espn|bzzoiro|the odds api)(?:\b|\s|[·:|])/i.test(provider) ||
    /\b(?:consensus|aggregate|model[- ]derived|fair odds)\b/i.test(provider);
}

export function commonBookmakerName(providers: readonly (string | null | undefined)[]): string | null {
  if (providers.length === 0) return null;
  let common: string | null = null;
  for (const value of providers) {
    const provider = value?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
    // Source labels and aggregate/model prices are not a bookmaker identity.
    // In particular, don't accept wrappers such as "The Odds API · Bet365";
    // callers should persist the named book returned by that feed itself.
    if (!provider || isAggregateOrModelLabel(provider)) return null;
    if (common === null) common = provider;
    else if (common !== provider) return null;
  }
  return common;
}

/**
 * Server-owned key namespaces for slips written after their direct bookmaker
 * quote was validated. Historical `trackingKey` values were not
 * client-submittable, so these distinguish server writes from legacy JSON that
 * merely claims `oddsSource: "book"`. The daily-value namespace predates the
 * v1 suffix but its older rows still fail the explicit pick-lineage checks.
 */
export function isVerifiedBookmakerTrackingKey(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const key = value.trim().toLowerCase();
  return key.startsWith("book-v1:") || key.endsWith(":book-v1") || key.startsWith("daily-value:");
}

/** Validate stored leg lineage and the server-issued quote marker. */
export function hasCommonBookmakerQuoteProvenance(picks: unknown, trackingKey?: unknown): boolean {
  if (!isVerifiedBookmakerTrackingKey(trackingKey) || !Array.isArray(picks) || picks.length === 0) return false;
  const providers: string[] = [];
  for (const raw of picks) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    const leg = raw as Record<string, unknown>;
    const price = leg.bookOdds ?? leg.odds;
    if (leg.oddsSource !== "book" || !isDecimalPrice(price)) return false;
    if (typeof leg.bookProvider !== "string") return false;
    providers.push(leg.bookProvider);
  }
  return commonBookmakerName(providers) !== null;
}

/**
 * Keep executable bookmaker price and model fair-price lineage separate.
 * A mixed or unpriced accumulator has no combined bookmaker quote; its model
 * reference can still be displayed for analysis but must not be settled as a
 * cash return.
 */
export function accumulatorPrices(legs: readonly AccumulatorPriceLeg[]): AccumulatorPrices {
  if (legs.length === 0) return { combinedOdds: null, combinedFairOdds: 0 };

  let combinedFairOdds = 1;
  let combinedBookOdds = 1;
  let everyLegBookPriced = true;

  for (const leg of legs) {
    if (!isDecimalPrice(leg.fairOdds)) {
      throw new Error("Accumulator fair odds must be finite decimal prices greater than 1");
    }
    combinedFairOdds *= leg.fairOdds;
    if (leg.bookOdds === null) {
      everyLegBookPriced = false;
      continue;
    }
    if (!isDecimalPrice(leg.bookOdds)) {
      throw new Error("Accumulator bookmaker odds must be null or finite decimal prices greater than 1");
    }
    combinedBookOdds *= leg.bookOdds;
  }

  if (!Number.isFinite(combinedFairOdds) || !Number.isFinite(combinedBookOdds)) {
    throw new Error("Accumulator combined price overflowed");
  }

  return {
    combinedOdds: everyLegBookPriced && commonBookmakerName(legs.map((leg) => leg.bookProvider)) !== null
      ? roundToCents(combinedBookOdds)
      : null,
    combinedFairOdds,
  };
}
