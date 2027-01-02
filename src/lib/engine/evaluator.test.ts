import { describe, expect, it } from "vitest";
import type { FixtureLite } from "../espn";
import type { EngineResult, Market } from "./types";
import { evaluateFinishedMatch } from "./evaluator";

function fixture(): FixtureLite {
  return {
    id: "match-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00Z",
    state: "post",
    statusDetail: "Final",
    venue: null,
    home: {
      id: "home",
      name: "Home FC",
      shortName: "Home",
      abbrev: "HOM",
      logo: null,
      color: null,
      score: "0",
      homeAway: "home",
    },
    away: {
      id: "away",
      name: "Away FC",
      shortName: "Away",
      abbrev: "AWY",
      logo: null,
      color: null,
      score: "0",
      homeAway: "away",
    },
    neutralSite: false,
  };
}

function resultFor(market: Market): EngineResult {
  return {
    markets: [market],
    top1: [market],
    top3: [market],
    top5: [market],
    top10: [market],
  } as unknown as EngineResult;
}

function totalShotsMarket(): Market {
  return {
    id: "total-shots-under-05",
    name: "Total Shots O/U 0.5",
    selection: "Under 0.5",
  } as Market;
}

describe("evaluateFinishedMatch boxscore availability", () => {
  it("keeps an omitted stat pending instead of treating it as zero", () => {
    const market = totalShotsMarket();
    const result = resultFor(market);

    evaluateFinishedMatch(fixture(), result, {});

    expect(market.outcome).toBe("PENDING");
    expect(result.evaluatedCount).toBe(0);
  });

  it("accepts an explicitly reported zero as an observed stat", () => {
    const market = totalShotsMarket();
    const result = resultFor(market);

    evaluateFinishedMatch(fixture(), result, { homeShots: 0, awayShots: 0 });

    expect(market.outcome).toBe("HIT");
    expect(result.hitCount).toBe(1);
    expect(result.evaluatedCount).toBe(1);
  });

  it("does not settle or count a degraded fallback clone", () => {
    const registryMarket = totalShotsMarket();
    const fallback = {
      ...registryMarket,
      status: "PROVISIONAL",
      degraded: true,
      degradationReason: "Strict Vault integrity evidence was missing.",
    } as Market;
    const result = resultFor(fallback);
    result.markets = [registryMarket];

    evaluateFinishedMatch(fixture(), result, { homeShots: 0, awayShots: 0 });

    expect(registryMarket.outcome).toBeUndefined();
    expect(fallback.outcome).toBeUndefined();
    expect(result.hitCount).toBe(0);
    expect(result.evaluatedCount).toBe(0);
  });
});
