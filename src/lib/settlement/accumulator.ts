/**
 * Pure accumulator result and payout rules shared by every settlement writer.
 *
 * A loss decides the ticket immediately, even when another leg is pending.
 * Without a loss, every leg must be final. Voided legs contribute no price;
 * all-void tickets are a stake refund at effective odds 1. Partial-void tickets
 * need a valid stored decimal price for every surviving leg. When legacy rows
 * do not contain those prices, leave the slip pending for manual review rather
 * than estimating a payout from the original combined price.
 */

export type AccumulatorLegOutcome = "won" | "lost" | "void" | "pending";
export type AccumulatorSlipStatus = "won" | "lost" | "void";

export interface AccumulatorLegInput {
  outcome: unknown;
  /** Decimal price captured for this leg at slip creation, if available. */
  odds?: unknown;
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
      reason: "invalid_legs" | "invalid_outcome" | "missing_partial_void_odds" | "invalid_partial_void_odds" | "missing_winning_odds" | "invalid_stake";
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
 * Decide an accumulator and calculate its actual return from leg outcomes.
 * `combinedOdds` is used only for an all-win legacy ticket when its per-leg
 * prices were not saved. Partial-void tickets always require the surviving
 * legs' own captured prices.
 */
export function settleAccumulatorOutcomes(input: {
  legs: readonly AccumulatorLegInput[];
  combinedOdds?: unknown;
  stake?: unknown;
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

  // Any loss fixes the ticket result. Remaining pending or legacy-unknown legs
  // cannot change that result, and no odds reconstruction is needed.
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

  if (outcomes.some((outcome) => outcome === null)) {
    return { kind: "manual_review", reason: "invalid_outcome", ...legCounts };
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

  let effectiveOdds: number;
  if (legCounts.voidLegs > 0) {
    let product = 1;
    for (let i = 0; i < input.legs.length; i++) {
      if (outcomes[i] === "void") continue;
      const odds = decimalOdds(input.legs[i].odds);
      if (odds === null) {
        const reason = input.legs[i].odds == null
          ? "missing_partial_void_odds"
          : "invalid_partial_void_odds";
        return { kind: "manual_review", reason, ...legCounts };
      }
      product *= odds;
      if (!Number.isFinite(product)) {
        return { kind: "manual_review", reason: "invalid_partial_void_odds", ...legCounts };
      }
    }
    effectiveOdds = product;
  } else {
    // Use the captured per-leg product when available. Older slips may have
    // only their original combined quote; that is safe when no legs are void.
    let product = 1;
    let allLegPricesPresent = true;
    for (const leg of input.legs) {
      const odds = decimalOdds(leg.odds);
      if (odds === null) {
        allLegPricesPresent = false;
        break;
      }
      product *= odds;
      if (!Number.isFinite(product)) {
        allLegPricesPresent = false;
        break;
      }
    }
    const savedCombinedOdds = decimalOdds(input.combinedOdds);
    if (allLegPricesPresent) effectiveOdds = product;
    else if (savedCombinedOdds !== null) effectiveOdds = savedCombinedOdds;
    else {
      const allMissing = input.legs.every((leg) => leg.odds == null);
      return {
        kind: "manual_review",
        reason: allMissing ? "missing_winning_odds" : "invalid_partial_void_odds",
        ...legCounts,
      };
    }
  }

  const returnAmount = stake * effectiveOdds;
  if (!Number.isFinite(returnAmount)) {
    return { kind: "manual_review", reason: "missing_winning_odds", ...legCounts };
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
