/**
 * Pure accumulator result and payout rules shared by every settlement writer.
 *
 * A bookmaker price and its source must be present for every leg before any
 * settlement record is written. Missing lineage, model-derived prices, mixed
 * bookmakers, and malformed combined prices go to manual review; no cash result
 * is reconstructed from fair odds or an unverified legacy combined price.
 */

import { commonBookmakerName, isVerifiedBookmakerTrackingKey } from "@/lib/engine/accumulatorPricing";

export type AccumulatorLegOutcome = "won" | "lost" | "void" | "pending";
export type AccumulatorSlipStatus = "won" | "lost" | "void";

export interface AccumulatorLegInput {
  outcome: unknown;
  /** Decimal price captured for this leg at slip creation, if available. */
  odds?: unknown;
  /** Explicit lineage; only direct bookmaker prices enter cash settlement. */
  oddsSource?: unknown;
  /** Named sportsbook that supplied the direct quote. */
  bookProvider?: unknown;
}

/**
 * Read a stored leg's settlement price without treating fair odds or an
 * untagged legacy price as a bookmaker quote.
 */
export function storedAccumulatorLegOdds(leg: {
  oddsSource?: unknown;
  bookOdds?: unknown;
  odds?: unknown;
}): unknown {
  if (leg.oddsSource !== "book") return undefined;
  return leg.bookOdds ?? leg.odds;
}

export type AccumulatorSettlementDecision =
  | {
      kind: "pending";
      wonLegs: number;
      lostLegs: number;
      voidLegs: number;
      pendingLegs: number;
    }
  | {
      kind: "manual_review";
      reason:
        | "invalid_legs"
        | "invalid_outcome"
        | "missing_partial_void_odds"
        | "invalid_partial_void_odds"
        | "missing_winning_odds"
        | "invalid_stake"
        | "non_book_odds"
        | "unverified_book_quote"
        | "missing_bookmaker_provenance"
        | "invalid_bookmaker_provenance"
        | "invalid_bookmaker_odds";
      wonLegs: number;
      lostLegs: number;
      voidLegs: number;
      pendingLegs: number;
    }
  | {
      kind: "settled";
      status: AccumulatorSlipStatus;
      wonLegs: number;
      lostLegs: number;
      voidLegs: number;
      pendingLegs: number;
      /** Effective decimal odds after void legs are removed; null for a loss. */
      effectiveOdds: number | null;
      stake: number;
      returnAmount: number;
      pnl: number;
    };

/** Normalize legacy and current leg result vocabulary without guessing. */
export function normalizeAccumulatorOutcome(value: unknown): AccumulatorLegOutcome | null {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "win":
    case "won":
    case "hit":
      return "won";
    case "loss":
    case "lost":
    case "miss":
      return "lost";
    case "void":
    case "push":
      return "void";
    case "pending":
    case "":
      return "pending";
    default:
      return null;
  }
}

/** Strictly accept numeric decimal odds (or numeric strings) above 1. */
function decimalOdds(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 1 ? n : null;
}

function finiteStake(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function counts(outcomes: Array<AccumulatorLegOutcome | null>) {
  return {
    wonLegs: outcomes.filter((outcome) => outcome === "won").length,
    lostLegs: outcomes.filter((outcome) => outcome === "lost").length,
    voidLegs: outcomes.filter((outcome) => outcome === "void").length,
    pendingLegs: outcomes.filter((outcome) => outcome === "pending").length,
  };
}

/**
 * Decide an accumulator and calculate its actual return from verified leg
 * quotes. `combinedOdds` must match the product of the recorded direct prices
 * (within normal two-decimal display rounding); it is never used as a fallback.
 */
export function settleAccumulatorOutcomes(input: {
  legs: readonly AccumulatorLegInput[];
  combinedOdds?: unknown;
  stake?: unknown;
  /** Server-issued marker that the quote was validated at slip creation. */
  trackingKey?: unknown;
}): AccumulatorSettlementDecision {
  if (input.legs.length === 0) {
    return {
      kind: "manual_review",
      reason: "invalid_legs",
      wonLegs: 0,
      lostLegs: 0,
      voidLegs: 0,
      pendingLegs: 0,
    };
  }

  const outcomes = input.legs.map((leg) => normalizeAccumulatorOutcome(leg.outcome));
  const legCounts = counts(outcomes);

  if (input.legs.some((leg) => leg.oddsSource !== "book")) {
    const hasExplicitNonBookSource = input.legs.some((leg) =>
      leg.oddsSource !== undefined && leg.oddsSource !== null && leg.oddsSource !== "book",
    );
    return {
      kind: "manual_review",
      reason: hasExplicitNonBookSource ? "non_book_odds" : "missing_bookmaker_provenance",
      ...legCounts,
    };
  }

  const providers = input.legs.map((leg) =>
    typeof leg.bookProvider === "string" ? leg.bookProvider : null,
  );
  if (providers.some((provider) => !provider?.trim())) {
    return { kind: "manual_review", reason: "missing_bookmaker_provenance", ...legCounts };
  }
  if (commonBookmakerName(providers) === null) {
    return { kind: "manual_review", reason: "invalid_bookmaker_provenance", ...legCounts };
  }
  if (!isVerifiedBookmakerTrackingKey(input.trackingKey)) {
    return { kind: "manual_review", reason: "unverified_book_quote", ...legCounts };
  }

  const prices = input.legs.map((leg) => decimalOdds(leg.odds));
  if (prices.some((price) => price === null)) {
    const hasVoidedLeg = outcomes.some((outcome) => outcome === "void");
    const hasInvalidPrice = input.legs.some((leg, index) =>
      leg.odds != null && prices[index] === null,
    );
    return {
      kind: "manual_review",
      reason: hasInvalidPrice
        ? "invalid_partial_void_odds"
        : hasVoidedLeg ? "missing_partial_void_odds" : "missing_winning_odds",
      ...legCounts,
    };
  }

  let combinedLegPrice = 1;
  for (const price of prices) {
    combinedLegPrice *= price!;
    if (!Number.isFinite(combinedLegPrice)) {
      return { kind: "manual_review", reason: "invalid_bookmaker_odds", ...legCounts };
    }
  }
  const savedCombinedOdds = decimalOdds(input.combinedOdds);
  if (
    savedCombinedOdds === null ||
    Math.abs(combinedLegPrice - savedCombinedOdds) > 0.005 + Number.EPSILON
  ) {
    return { kind: "manual_review", reason: "invalid_bookmaker_odds", ...legCounts };
  }

  if (outcomes.some((outcome) => outcome === null)) {
    return { kind: "manual_review", reason: "invalid_outcome", ...legCounts };
  }

  // A verified loss decides the ticket immediately, even while another match
  // remains pending. Quote provenance was already validated above.
  if (legCounts.lostLegs > 0) {
    const stake = finiteStake(input.stake);
    if (stake === null) return { kind: "manual_review", reason: "invalid_stake", ...legCounts };
    return {
      kind: "settled",
      status: "lost",
      ...legCounts,
      effectiveOdds: null,
      stake,
      returnAmount: 0,
      pnl: -stake,
    };
  }

  if (legCounts.pendingLegs > 0) return { kind: "pending", ...legCounts };

  const stake = finiteStake(input.stake);
  if (stake === null) return { kind: "manual_review", reason: "invalid_stake", ...legCounts };

  // A ticket with no surviving selections is a refund, not a win or a loss.
  if (legCounts.wonLegs === 0 && legCounts.voidLegs === input.legs.length) {
    return {
      kind: "settled",
      status: "void",
      ...legCounts,
      effectiveOdds: 1,
      stake,
      returnAmount: stake,
      pnl: 0,
    };
  }

  let effectiveOdds = 1;
  for (let i = 0; i < input.legs.length; i++) {
    if (outcomes[i] === "void") continue;
    effectiveOdds *= prices[i]!;
    if (!Number.isFinite(effectiveOdds)) {
      return { kind: "manual_review", reason: "invalid_bookmaker_odds", ...legCounts };
    }
  }

  const returnAmount = stake * effectiveOdds;
  if (!Number.isFinite(returnAmount)) {
    return { kind: "manual_review", reason: "invalid_bookmaker_odds", ...legCounts };
  }
  return {
    kind: "settled",
    status: "won",
    ...legCounts,
    effectiveOdds,
    stake,
    returnAmount,
    pnl: returnAmount - stake,
  };
}
