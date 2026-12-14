import { describe, expect, it } from "vitest";
import { settleAccumulatorOutcomes, storedAccumulatorLegOdds } from "./accumulator";

const leg = (outcome: string, odds?: number | string, bookProvider = "Test Book") => ({
  outcome,
  odds,
  oddsSource: "book",
  bookProvider,
});

const settleVerified = (input: Parameters<typeof settleAccumulatorOutcomes>[0]) =>
  settleAccumulatorOutcomes({ ...input, trackingKey: "book-v1:test-slip" });

describe("storedAccumulatorLegOdds", () => {
  it("uses only the explicit bookmaker price for tagged book legs", () => {
    expect(storedAccumulatorLegOdds({ oddsSource: "book", odds: 1.8, bookOdds: 2.2 })).toBe(2.2);
    expect(storedAccumulatorLegOdds({ oddsSource: "book", odds: 1.8 })).toBe(1.8);
  });

  it("does not expose model-derived, unknown, or untagged prices to payout math", () => {
    expect(storedAccumulatorLegOdds({ oddsSource: "model_derived", odds: 1.8, bookOdds: 1.9 })).toBeUndefined();
    expect(storedAccumulatorLegOdds({ oddsSource: "unknown", odds: 1.8 })).toBeUndefined();
    expect(storedAccumulatorLegOdds({ odds: 1.8 })).toBeUndefined();
  });
});

describe("settleAccumulatorOutcomes", () => {
  it("settles win/win at the product of verified bookmaker leg prices", () => {
    const result = settleVerified({
      legs: [leg("won", 1.8), leg("HIT", 2.1)],
      combinedOdds: 3.78,
      stake: 10,
    });

    expect(result).toMatchObject({
      kind: "settled",
      status: "won",
    });
    if (result.kind !== "settled") throw new Error("expected a settled result");
    expect(result.effectiveOdds).toBeCloseTo(3.78, 10);
    expect(result.returnAmount).toBeCloseTo(37.8, 10);
    expect(result.pnl).toBeCloseTo(27.8, 10);
  });

  it("removes a void leg's price before paying a partial-void win", () => {
    const result = settleVerified({
      legs: [leg("won", 1.75), leg("void", 2.4)],
      combinedOdds: 4.2,
      stake: 20,
    });

    expect(result).toMatchObject({
      kind: "settled",
      status: "won",
      wonLegs: 1,
      voidLegs: 1,
      effectiveOdds: 1.75,
      returnAmount: 35,
      pnl: 15,
    });
  });

  it("refunds the stake on an all-void ticket without counting it as a win", () => {
    const result = settleVerified({
      legs: [leg("void", 2.1), leg("PUSH", 1.5)],
      combinedOdds: 3.15,
      stake: 15,
    });

    expect(result).toMatchObject({
      kind: "settled",
      status: "void",
      effectiveOdds: 1,
      returnAmount: 15,
      pnl: 0,
    });
  });

  it("a loss defeats voids", () => {
    const result = settleVerified({
      legs: [leg("won", 2), leg("void", 3), leg("lost", 1.5)],
      combinedOdds: 9,
      stake: 10,
    });

    expect(result).toMatchObject({
      kind: "settled",
      status: "lost",
      wonLegs: 1,
      lostLegs: 1,
      voidLegs: 1,
      returnAmount: 0,
      pnl: -10,
    });
  });

  it("settles a verified loss immediately even while another leg is pending", () => {
    const result = settleVerified({
      legs: [leg("miss", 2), leg("pending", 3)],
      combinedOdds: 6,
      stake: 10,
    });

    expect(result).toMatchObject({
      kind: "settled",
      status: "lost",
      lostLegs: 1,
      pendingLegs: 1,
      returnAmount: 0,
      pnl: -10,
    });
  });

  it("waits on pending legs when no loss has determined the result", () => {
    expect(settleVerified({
      legs: [leg("won", 2), leg("pending", 3)],
      combinedOdds: 6,
      stake: 10,
    })).toMatchObject({ kind: "pending", pendingLegs: 1 });
  });

  it("requires a captured price for every leg before a partial-void payout", () => {
    expect(settleVerified({
      legs: [leg("won"), leg("void", 2.4)],
      combinedOdds: 4.2,
      stake: 20,
    })).toMatchObject({
      kind: "manual_review",
      reason: "missing_partial_void_odds",
    });
  });

  it("does not use an unverified combined price as a fallback for missing leg quotes", () => {
    expect(settleVerified({
      legs: [leg("won"), leg("won")],
      combinedOdds: 4.2,
      stake: 20,
    })).toMatchObject({
      kind: "manual_review",
      reason: "missing_winning_odds",
    });
  });


  it("requires a server-issued quote marker even when leg fields look like a bookmaker quote", () => {
    expect(settleAccumulatorOutcomes({
      legs: [leg("won", 2), leg("won", 2)],
      combinedOdds: 4,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "unverified_book_quote" });
  });

  it("requires explicit bookmaker lineage for legacy or untagged prices", () => {
    expect(settleVerified({
      legs: [{ outcome: "won", odds: 2 }, { outcome: "won", odds: 2 }],
      combinedOdds: 4,
      stake: 10,
    })).toMatchObject({
      kind: "manual_review",
      reason: "missing_bookmaker_provenance",
    });
  });

  it("rejects mixed or non-bookmaker provider identities", () => {
    expect(settleVerified({
      legs: [leg("won", 2, "Book A"), leg("won", 2, "Book B")],
      combinedOdds: 4,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "invalid_bookmaker_provenance" });
    expect(settleVerified({
      legs: [leg("won", 2, "Bzzoiro Consensus"), leg("won", 2, "Bzzoiro Consensus")],
      combinedOdds: 4,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "invalid_bookmaker_provenance" });
  });

  it("requires the stored combined quote to agree with the direct leg prices", () => {
    expect(settleVerified({
      legs: [leg("won", 2), leg("won", 2)],
      combinedOdds: 3.5,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "invalid_bookmaker_odds" });
  });

  it("leaves model-derived prices out of cash settlement, including losses", () => {
    expect(settleVerified({
      legs: [
        { outcome: "won", odds: 1.8, oddsSource: "model_derived", bookProvider: "Test Book" },
        { outcome: "lost", odds: 2.1, oddsSource: "book", bookProvider: "Test Book" },
      ],
      combinedOdds: 3.78,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "non_book_odds" });
  });

  it("does not settle malformed outcomes, empty slips, or missing stakes", () => {
    expect(settleVerified({
      legs: [leg("unknown", 2)],
      combinedOdds: 2,
      stake: 10,
    })).toMatchObject({ kind: "manual_review", reason: "invalid_outcome" });
    expect(settleVerified({ legs: [], stake: 10 })).toMatchObject({
      kind: "manual_review",
      reason: "invalid_legs",
    });
    expect(settleVerified({ legs: [leg("won", 2)], combinedOdds: 2 })).toMatchObject({
      kind: "manual_review",
      reason: "invalid_stake",
    });
  });
});
