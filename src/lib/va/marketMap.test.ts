import { describe, expect, it } from "vitest";
import { findValueBets, type BookmakerOdds } from "@/lib/engine/value";
import type { Market } from "@/lib/engine/types";
import type { VaBookmakerOdds } from "./oddsFetcher";
import { extractDirectDoubleChanceOdds } from "./marketMap";

function oddsRow(
  marketLabel: string,
  outcome: string,
  odds: number,
  bookmaker = "Consensus",
  selection = outcome,
): VaBookmakerOdds {
  return {
    bookmaker,
    marketLabel,
    line: null,
    selection,
    odds,
    outcome,
  };
}

const doubleChanceMarket: Market = {
  id: "dc-1x",
  name: "Double Chance 1X",
  family: "Match Result",
  selection: "Arsenal or Draw (1X)",
  hitRate: 0.75,
  ciLower: null,
  ciUpper: null,
  ciWidth: null,
  fairOddsBest: null,
  fairOddsWorst: null,
  mqs: null,
  grade: "B",
  confidence: "HIGH",
  disagreementIndex: null,
  rejected: false,
  niche: false,
};

describe("direct Double Chance odds mapping", () => {
  it("passes through direct consensus quotes and prices the engine market from that quote", () => {
    const direct = extractDirectDoubleChanceOdds([
      oddsRow("double_chance", "1X", 1.8),
      oddsRow("double chance", "12", 1.7),
      oddsRow("double_chance", "X2", 1.6),
      // A 1X2 quote is not a Double Chance price.
      oddsRow("1x2", "HOME", 2.1),
      // Named books are outside this free consensus adapter's contract.
      oddsRow("double_chance", "1X", 1.9, "Book A"),
    ]);

    expect(direct).toEqual({
      doubleChance: { "1X": 1.8, "12": 1.7, X2: 1.6 },
      provider: "Bzzoiro Consensus",
    });

    const bookmakerOdds: BookmakerOdds = {
      provider: "ESPN Pickcenter",
      homeML: 110,
      drawML: 220,
      awayML: 250,
      doubleChance: direct!.doubleChance,
      doubleChanceProvider: direct!.provider,
    };
    const [valueBet] = findValueBets(
      [doubleChanceMarket],
      bookmakerOdds,
      "Arsenal",
      "Chelsea",
    );

    expect(valueBet).toMatchObject({
      bookDecimalOdds: 1.8,
      provider: "Bzzoiro Consensus",
    });
  });

  it("rejects invalid quotes and omits conflicting duplicate selections", () => {
    expect(extractDirectDoubleChanceOdds([
      oddsRow("1x2", "HOME", 2.1),
      oddsRow("double_chance", "1X", 1),
      oddsRow("double_chance", "12", Number.NaN),
      oddsRow("double_chance", "12", 1.9),
      oddsRow("double_chance", "X2", 1.7),
      oddsRow("double_chance", "X2", 1.8),
      oddsRow("double_chance", "unknown", 1.9),
    ])).toEqual({
      doubleChance: { "12": 1.9 },
      provider: "Bzzoiro Consensus",
    });
  });

  it("returns null when the provider has no direct Double Chance price", () => {
    expect(extractDirectDoubleChanceOdds([
      oddsRow("1x2", "HOME", 2.1),
      oddsRow("double_chance", "1X", 1.9, "Book A"),
    ])).toBeNull();
  });
});
