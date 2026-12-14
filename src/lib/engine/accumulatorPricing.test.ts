import { describe, expect, it } from "vitest";
import {
  accumulatorPrices,
  commonBookmakerName,
  hasCommonBookmakerQuoteProvenance,
  isVerifiedBookmakerTrackingKey,
} from "./accumulatorPricing";

const VERIFIED_KEY = "book-v1:test-slip";

describe("hasCommonBookmakerQuoteProvenance", () => {
  it("accepts only direct, valid quotes from one named bookmaker", () => {
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "book", bookOdds: 1.8, bookProvider: "Test Book" },
      { oddsSource: "book", bookOdds: 2.1, bookProvider: "test book" },
    ], VERIFIED_KEY)).toBe(true);
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "book", odds: 1.8, bookProvider: "Test Book" },
    ], VERIFIED_KEY)).toBe(true);
  });

  it("rejects missing server verification, model, untagged, invalid, mixed, and consensus prices", () => {
    const validLeg = [{ oddsSource: "book", bookOdds: 1.8, bookProvider: "Test Book" }];
    expect(hasCommonBookmakerQuoteProvenance(validLeg)).toBe(false);
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "model_derived", bookOdds: 1.8, bookProvider: "Test Book" },
    ], VERIFIED_KEY)).toBe(false);
    expect(hasCommonBookmakerQuoteProvenance([{ odds: 1.8, bookProvider: "Test Book" }], VERIFIED_KEY)).toBe(false);
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "book", bookOdds: 1, bookProvider: "Test Book" },
    ], VERIFIED_KEY)).toBe(false);
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "book", bookOdds: 1.8, bookProvider: "Book A" },
      { oddsSource: "book", bookOdds: 2.1, bookProvider: "Book B" },
    ], VERIFIED_KEY)).toBe(false);
    expect(hasCommonBookmakerQuoteProvenance([
      { oddsSource: "book", bookOdds: 1.8, bookProvider: "Bzzoiro Consensus" },
    ], VERIFIED_KEY)).toBe(false);
  });

  it("recognises only server-issued quote verification key formats", () => {
    expect(isVerifiedBookmakerTrackingKey("book-v1:manual:123")).toBe(true);
    expect(isVerifiedBookmakerTrackingKey("accumulator:date:B:highhit:name:book-v1")).toBe(true);
    expect(isVerifiedBookmakerTrackingKey("daily-value:date:eng.1:B")).toBe(true);
    expect(isVerifiedBookmakerTrackingKey("legacy-client-key")).toBe(false);
    expect(isVerifiedBookmakerTrackingKey(null)).toBe(false);
  });
});

describe("accumulatorPrices", () => {
  it("publishes a combined book price only when all legs share a named bookmaker", () => {
    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: "Test Book" },
      { fairOdds: 2, bookOdds: 2.1, bookProvider: "test book" },
    ])).toEqual({ combinedOdds: 3.78, combinedFairOdds: 3 });

    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: "Test Book" },
      { fairOdds: 2, bookOdds: null, bookProvider: null },
    ])).toEqual({ combinedOdds: null, combinedFairOdds: 3 });

    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: "Book A" },
      { fairOdds: 2, bookOdds: 2.1, bookProvider: "Book B" },
    ])).toMatchObject({ combinedOdds: null, combinedFairOdds: 3 });

    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: null },
      { fairOdds: 2, bookOdds: 2.1, bookProvider: null },
    ])).toMatchObject({ combinedOdds: null, combinedFairOdds: 3 });

    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: "Unknown" },
      { fairOdds: 2, bookOdds: 2.1, bookProvider: "Unknown" },
    ])).toMatchObject({ combinedOdds: null, combinedFairOdds: 3 });
    expect(commonBookmakerName(["  Test   Book ", "test book"])).toBe("test book");
    expect(commonBookmakerName(["Test Book", "Other Book"])).toBeNull();
    expect(commonBookmakerName(["Unknown", "Unknown"])).toBeNull();
    expect(commonBookmakerName(["ESPN", "ESPN"])).toBeNull();
    expect(commonBookmakerName(["ESPN Pickcenter", "ESPN Pickcenter"])).toBeNull();
    expect(commonBookmakerName(["Bzzoiro Consensus", "Bzzoiro Consensus"])).toBeNull();
    expect(commonBookmakerName(["The Odds API · Bet365"])).toBeNull();
    expect(commonBookmakerName(["Fair Market Model"])).toBeNull();
    expect(commonBookmakerName(["Bet365"])).toBe("bet365");
    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: 1.8, bookProvider: "Bzzoiro Consensus" },
      { fairOdds: 2, bookOdds: 2.1, bookProvider: "Bzzoiro Consensus" },
    ])).toMatchObject({ combinedOdds: null, combinedFairOdds: 3 });
  });

  it("rejects invalid or overflowing prices", () => {
    expect(() => accumulatorPrices([{ fairOdds: 1, bookOdds: null, bookProvider: null }])).toThrow(/fair odds/i);
    expect(() => accumulatorPrices([{ fairOdds: 1.5, bookOdds: 1, bookProvider: "Test Book" }])).toThrow(/bookmaker odds/i);
    expect(() => accumulatorPrices([
      { fairOdds: Number.MAX_VALUE, bookOdds: null, bookProvider: null },
      { fairOdds: Number.MAX_VALUE, bookOdds: null, bookProvider: null },
    ])).toThrow(/overflow/i);
    expect(accumulatorPrices([
      { fairOdds: 1.5, bookOdds: Number.MAX_VALUE, bookProvider: "Test Book" },
    ])).toMatchObject({ combinedOdds: null, combinedFairOdds: 1.5 });
  });
});
