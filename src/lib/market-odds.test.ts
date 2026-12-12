import { describe, expect, it } from "vitest";
import {
  bestPriceForFixture,
  buildSlatePrices,
  clubKey,
  normaliseClub,
  priceForFixture,
  pricesForFixture,
  sameTeam,
} from "./market-odds";
import { applyMarketBlend, MARKET_BLEND_CONFIG, impliedProbabilities } from "./v4-predictor";
import type { RealBookOdds } from "./va/realOddsFetcher";

/** One complete three-way line from a single bookmaker. */
function line(
  fixtureHome: string,
  fixtureAway: string,
  bookmaker: string,
  home: number,
  draw: number,
  away: number,
): RealBookOdds[] {
  return [
    { fixtureHome, fixtureAway, bookmaker, marketLabel: "h2h", line: null, selection: "Home", odds: home },
    { fixtureHome, fixtureAway, bookmaker, marketLabel: "h2h", line: null, selection: "Draw", odds: draw },
    { fixtureHome, fixtureAway, bookmaker, marketLabel: "h2h", line: null, selection: "Away", odds: away },
  ];
}

describe("market-odds — club identity", () => {
  it("normalises case, accents, ampersands and an FC suffix", () => {
    expect(normaliseClub("Manchester United FC")).toBe("manchester united");
    expect(normaliseClub("Brighton & Hove Albion")).toBe("brighton and hove albion");
    expect(normaliseClub("Nott'm Forest")).toBe("nott'm forest");
  });

  it("maps cross-feed spellings of the same club to one identity", () => {
    const pairs: [string, string][] = [
      ["Man United", "Manchester United"],
      ["Newcastle", "Newcastle United"],
      ["Nott'm Forest", "Nottingham Forest"],
      ["Wolves", "Wolverhampton Wanderers"],
      ["Tottenham", "Tottenham Hotspur"],
      ["Brighton", "Brighton & Hove Albion"],
      ["West Ham", "West Ham United"],
    ];
    for (const [a, b] of pairs) expect(sameTeam(a, b)).toBe(true);
  });

  it("never conflates clubs whose names share a prefix", () => {
    expect(sameTeam("Manchester City", "Manchester United")).toBe(false);
    expect(sameTeam("Sheffield Wednesday", "Sheffield United")).toBe(false);
    expect(sameTeam("Arsenal", "Aston Villa")).toBe(false);
  });

  it("treats an unknown club as unmatchable rather than guessing", () => {
    expect(clubKey("Real Madrid")).toBeNull();
    expect(sameTeam("Real Madrid", "Real Madrid")).toBe(false);
  });
});

describe("market-odds — price selection", () => {
  it("returns the complete three-way line for a fixture", () => {
    const rows = line("Manchester United", "Newcastle United", "Bet365", 2.1, 3.6, 3.4);
    expect(priceForFixture(rows, "Man United", "Newcastle")).toEqual({ home: 2.1, draw: 3.6, away: 3.4 });
  });

  it("ignores a bookmaker that is missing an outcome", () => {
    const rows: RealBookOdds[] = [
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Bet365", marketLabel: "h2h", line: null, selection: "Home", odds: 1.9 },
    ];
    expect(priceForFixture(rows, "Arsenal", "Chelsea")).toBeNull();
  });

  it("prefers the book with the shortest overround", () => {
    // Sharp book: 2.15/3.55/3.35 (sum 1.042) vs soft book 2.10/3.60/3.40 (sum 1.048)
    const rows = [
      ...line("Arsenal", "Chelsea", "Bet365", 2.1, 3.6, 3.4),
      ...line("Arsenal", "Chelsea", "Pinnacle", 2.15, 3.55, 3.35),
    ];
    expect(priceForFixture(rows, "Arsenal", "Chelsea")).toEqual({ home: 2.15, draw: 3.55, away: 3.35 });
  });

  it("returns all complete book lines for the same fixture with their attribution", () => {
    const rows = [
      ...line("Arsenal", "Chelsea", "Book A", 2.1, 3.6, 3.4),
      ...line("Arsenal", "Chelsea", "Book B", 2.15, 3.55, 3.35),
    ];
    expect(pricesForFixture(rows, "Arsenal", "Chelsea")).toEqual([
      { bookmaker: "Book A", home: 2.1, draw: 3.6, away: 3.4 },
      { bookmaker: "Book B", home: 2.15, draw: 3.55, away: 3.35 },
    ]);
    expect(bestPriceForFixture(rows, "Arsenal", "Chelsea")).toEqual({
      bookmaker: "Book B",
      home: 2.15,
      draw: 3.55,
      away: 3.35,
    });
  });

  it("rejects a line that does not look like a real market", () => {
    // implied sum below 1 is an arbitrage artefact; far above 1.30 is malformed
    expect(priceForFixture(line("Arsenal", "Chelsea", "X", 5, 5, 5), "Arsenal", "Chelsea")).toBeNull();
    expect(priceForFixture(line("Arsenal", "Chelsea", "X", 1.5, 1.5, 1.5), "Arsenal", "Chelsea")).toBeNull();
    expect(priceForFixture(line("Arsenal", "Chelsea", "X", 4, 4, 1.2), "Arsenal", "Chelsea")).toBeNull();
    // a normal, sane three-way line is accepted
    expect(priceForFixture(line("Arsenal", "Chelsea", "X", 1.8, 3.8, 4.5), "Arsenal", "Chelsea")).not.toBeNull();
  });

  it("only uses the h2h market", () => {
    const rows: RealBookOdds[] = [
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "B", marketLabel: "totals", line: 2.5, selection: "Over", odds: 1.9 },
    ];
    expect(priceForFixture(rows, "Arsenal", "Chelsea")).toBeNull();
  });
});

describe("market-odds — slate assembly", () => {
  it("keeps slate order and leaves unpriced fixtures null", () => {
    const rows = line("Arsenal", "Chelsea", "Bet365", 1.8, 3.8, 4.5);
    const fixtures = [
      { home: "Arsenal", away: "Chelsea" },
      { home: "Everton", away: "Fulham" },
    ];
    expect(buildSlatePrices(rows, fixtures)).toEqual([{ home: 1.8, draw: 3.8, away: 4.5 }, null]);
  });

  it("returns an empty array for an empty slate", () => {
    expect(buildSlatePrices([], [])).toEqual([]);
  });

  it("de-vigs to probabilities summing to exactly 1", () => {
    const price = priceForFixture(line("Arsenal", "Chelsea", "B", 1.8, 3.8, 4.5), "Arsenal", "Chelsea");
    const probs = impliedProbabilities(price!);
    expect(probs).not.toBeNull();
    expect(probs!.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });
});

const ENABLED = { ...MARKET_BLEND_CONFIG, enabled: true };

describe("market-odds — end-to-end through the blend", () => {
  const engine = (prediction: string) => [
    { Match: "Man United vs Liverpool", Prediction: prediction, Category: "Standard Home", Target_Pts: 110 },
  ] as never;

  const marketRows = line("Manchester United", "Liverpool", "Pinnacle", 5.5, 4.2, 1.55);

  it("overrides an engine pick the market strongly disagrees with", () => {
    const prices = buildSlatePrices(marketRows, [{ home: "Man United", away: "Liverpool" }]);
    const out = applyMarketBlend(engine("2-1") as never, prices as never, ENABLED);
    expect(out[0].Prediction).toBe("1-2");
    expect(out[0].Category).toBe("Standard Home");
  });

  it("leaves an unpriced fixture on the engine's own pick", () => {
    const prices = buildSlatePrices([], [{ home: "Man United", away: "Liverpool" }]);
    const out = applyMarketBlend(engine("2-1") as never, prices as never, MARKET_BLEND_CONFIG);
    expect(out[0].Prediction).toBe("2-1");
  });

  it("keeps the engine line when the market agrees", () => {
    const agree = line("Manchester United", "Liverpool", "Pinnacle", 1.6, 4.0, 5.2);
    const prices = buildSlatePrices(agree, [{ home: "Man United", away: "Liverpool" }]);
    const out = applyMarketBlend(engine("2-1") as never, prices as never, MARKET_BLEND_CONFIG);
    expect(out[0].Prediction).toBe("2-1");
  });
});
