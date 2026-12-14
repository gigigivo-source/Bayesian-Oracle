import { describe, expect, it } from "vitest";
import { settleAccumulatorOutcomes } from "./accumulator";

const leg = (outcome: string, odds?: number | string) => ({ outcome, odds });

describe("settleAccumulatorOutcomes", () => {
  it("settles win/win at the product of non-void leg prices", () => {
    const result = settleAccumulatorOutcomes({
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
    const result = settleAccumulatorOutcomes({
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
    const result = settleAccumulatorOutcomes({
      legs: [leg("void"), leg("PUSH")],
      combinedOdds: 5.4,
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
    const result = settleAccumulatorOutcomes({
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

  it("settles a known loss immediately even while another leg is pending", () => {
    const result = settleAccumulatorOutcomes({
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
    expect(settleAccumulatorOutcomes({
      legs: [leg("won", 2), leg("pending", 3)],
      combinedOdds: 6,
      stake: 10,
    })).toMatchObject({ kind: "pending", pendingLegs: 1 });
  });

  it("requires surviving leg prices for a partial-void legacy slip", () => {
    expect(settleAccumulatorOutcomes({
      legs: [leg("won"), leg("void", 2.4)],
      combinedOdds: 4.2,
      stake: 20,
    })).toMatchObject({
      kind: "manual_review",
      reason: "missing_partial_void_odds",
    });
  });

  it("uses the stored combined price for an all-win legacy slip with no leg prices", () => {
    expect(settleAccumulatorOutcomes({
      legs: [leg("won"), leg("won")],
      combinedOdds: 4.2,
      stake: 20,
    })).toMatchObject({
      kind: "settled",
      status: "won",
      effectiveOdds: 4.2,
      returnAmount: 84,
    });
  });

  it("does not settle malformed outcomes, empty slips, or missing stakes", () => {
    expect(settleAccumulatorOutcomes({ legs: [leg("unknown")], stake: 10 })).toMatchObject({
      kind: "manual_review",
      reason: "invalid_outcome",
    });
    expect(settleAccumulatorOutcomes({ legs: [], stake: 10 })).toMatchObject({
      kind: "manual_review",
      reason: "invalid_legs",
    });
    expect(settleAccumulatorOutcomes({ legs: [leg("won", 2)], combinedOdds: 2 })).toMatchObject({
      kind: "manual_review",
      reason: "invalid_stake",
    });
  });
});
