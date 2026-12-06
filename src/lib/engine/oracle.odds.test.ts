import { describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "../espn";
import type { RealMarketPrice } from "../data/matchEnrichment";

vi.mock("../data/aggregator", () => ({ statsAggregator: {} }));
vi.mock("../footballData", () => ({ getStandings: vi.fn() }));
vi.mock("../data/matchEnrichment", () => ({ fetchRealMatchEnrichment: vi.fn() }));

import { runOracle } from "./oracle";

function fixture(): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "ARS" : "CHE",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "oracle-odds-test",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Arsenal"),
    away: team("away", "Chelsea"),
    neutralSite: false,
  };
}

const prices: RealMarketPrice[] = [
  {
    source: "The Odds API",
    bookmaker: "Pinnacle",
    marketLabel: "totals",
    selection: "Under",
    line: 4.5,
    decimalOdds: 1.25,
  },
];

describe("legacy Oracle market odds integration", () => {
  it("attaches actual price, EV, Kelly, source provenance, and provider attempts to markets", () => {
    const result = runOracle(fixture(), undefined, null, null, {
      rankingMode: "A",
      marketPrices: prices,
      marketOddsAttempts: [{ source: "The Odds API", status: "used", detail: "1 quote matched" }],
      statsFieldSources: {
        home: { avgCornersPerGame: "FBref" },
        away: { avgCardsPerGame: "FBref" },
      },
      statsSourcePriority: [
        "SportScore", "API-Football", "OpenFootAPI", "StatsBomb", "datafc",
        "worldcup2026", "FBref", "TheSportsDB", "Understat", "OpenLigaDB",
        "Highlightly", "GitHubDatasets",
      ],
      statsSourceAttempts: [{ source: "FBref", status: "ok", fields: 4, reason: "merged" }],
    });

    const under45 = result.markets.find((candidate) => candidate.name === "Total Goals O/U 4.5");
    const unpricedCorners = result.markets.find((candidate) => candidate.name === "Total Corners O/U 9.5");

    expect(under45?.selection).toBe("Under 4.5");
    expect(under45?.marketOdds).toBe(1.25);
    expect(under45?.marketOddsSource).toBe("The Odds API");
    expect(under45?.marketOddsBookmaker).toBe("Pinnacle");
    expect(under45?.valueEdge).toBeCloseTo((under45?.hitRate ?? 0) - 1 / 1.25, 4);
    expect(under45?.kelly).toBe(0.25);

    expect(unpricedCorners).not.toHaveProperty("marketOdds");
    expect(unpricedCorners).not.toHaveProperty("valueEdge");
    expect(unpricedCorners).not.toHaveProperty("kelly");
    expect(result.marketOddsAttempts).toEqual([
      { source: "The Odds API", status: "used", detail: "1 quote matched" },
    ]);
    expect(result.deepStats?.sources).toContainEqual(expect.objectContaining({
      name: expect.stringContaining("Real bookmaker prices — The Odds API (Pinnacle)"),
      coverage: expect.stringContaining("actual quote(s)"),
    }));
    expect(result.fieldSources).toEqual({
      home: { avgCornersPerGame: "FBref" },
      away: { avgCardsPerGame: "FBref" },
    });
    expect(result.statsSourcePriority).toHaveLength(12);
    expect(result.statsSourcePriority).toContain("StatsBomb");
    expect(result.statsSourcePriority).toContain("Understat");
    expect(result.statsSourcePriority).toContain("GitHubDatasets");
    expect(result.statsSourceAttempts).toEqual([
      { source: "FBref", status: "ok", fields: 4, reason: "merged" },
    ]);
    expect(result.deepStats?.sources).toContainEqual(expect.objectContaining({
      name: expect.stringContaining("Canonical stats aggregator — FBref"),
    }));
    expect(result.calibrationNotes).toContainEqual(expect.stringContaining("Bookmaker prices: 1/"));
    expect(result.calibrationNotes).toContainEqual(expect.stringContaining("Stats provider trace: FBref=ok"));
  });
});
