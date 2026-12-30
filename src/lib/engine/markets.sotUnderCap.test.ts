// Tests for the Shots on Target Total market rule: the "Under" line is capped
// at 14.5 (SOT_TOTAL_UNDER_MAX_LINE). Calculated lines above 14.5 whose
// favoured side is Under are published at 14.5 with the probability
// re-derived at the capped line; lines at/below 14.5, the "Over" selection,
// team SOT lines, and every other market family are unchanged.

import { describe, expect, it } from "vitest";
import {
  MarketEngine,
  SOT_TOTAL_UNDER_MAX_LINE,
  capSotTotalUnderLine,
} from "./markets";
import { clamp, poissonUnder, round } from "./stats";
import type { LockedMatchObject, Market } from "./types";
import type { LambdaSet } from "./lambdas";

function lockedMatch(): LockedMatchObject {
  return {
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    venue: "Emirates Stadium",
    venueType: "HOME",
    date: "2026-08-24",
    timeUtc: "15:00 UTC",
    tournamentStage: "League Match",
    refereeName: "Test Referee",
    weatherForecast: "Clear",
    keyInjuryFlags: [],
    dataCompletenessScore: 82,
    fallbackMode: false,
  };
}

function lambdas(overrides: Partial<LambdaSet> = {}): LambdaSet {
  return {
    homeGoals: 1.9, awayGoals: 1.2,
    homeCorners: 5.2, awayCorners: 4.4,
    homeCards: 1.9, awayCards: 1.7,
    homeSot: 5.1, awaySot: 4.2,
    homeShots: 13, awayShots: 11,
    homeOffsides: 1.5, awayOffsides: 1.3,
    homeGoalKicks: 8, awayGoalKicks: 7,
    homeSaves: 3, awaySaves: 2.5,
    homeThrowIns: 18, awayThrowIns: 16,
    homeFouls: 11, awayFouls: 10,
    aerialTotal: 22, passesTotal: 460,
    interceptionsHome: 6, interceptionsAway: 6,
    dribblingHome: 8, dribblingAway: 8,
    redCardProb: 0.1, penaltyProb: 0.22,
    calibrationNotes: [],
    ...overrides,
  };
}

function build(overrides: Partial<LambdaSet> = {}): Market[] {
  return new MarketEngine(lockedMatch(), lambdas(overrides)).buildAll();
}

function totalSot(markets: Market[]): Market[] {
  return markets.filter((m) => m.name.startsWith("Total SOT O/U"));
}

function selectionLine(m: Market): number | null {
  const match = m.selection.match(/^(?:Over|Under)\s+([\d.]+)$/);
  return match ? Number.parseFloat(match[1]) : null;
}

describe("capSotTotalUnderLine — Shots on Target Total Under cap (14.5)", () => {
  it("caps Under lines above 14.5 at 14.5", () => {
    expect(SOT_TOTAL_UNDER_MAX_LINE).toBe(14.5);
    expect(capSotTotalUnderLine(15.5, "Under")).toBe(14.5);
    expect(capSotTotalUnderLine(16.5, "Under")).toBe(14.5);
    expect(capSotTotalUnderLine(15.0, "Under")).toBe(14.5);
  });

  it("leaves Under lines at or below 14.5 unchanged", () => {
    expect(capSotTotalUnderLine(13.5, "Under")).toBe(13.5);
    expect(capSotTotalUnderLine(14.5, "Under")).toBe(14.5);
    expect(capSotTotalUnderLine(7.5, "Under")).toBe(7.5);
  });

  it("never caps the Over selection", () => {
    expect(capSotTotalUnderLine(15.5, "Over")).toBe(15.5);
    expect(capSotTotalUnderLine(16.5, "Over")).toBe(16.5);
    expect(capSotTotalUnderLine(20.5, "Over")).toBe(20.5);
  });
});

describe("MarketEngine buildSot — Total SOT Under cap at generation", () => {
  it("publishes no Total SOT Under above 14.5 when Under is favoured (λ=9.3)", () => {
    const markets = totalSot(build());
    const unders = markets.filter((m) => m.selection.startsWith("Under"));
    for (const m of unders) {
      expect(selectionLine(m)).toBeLessThanOrEqual(SOT_TOTAL_UNDER_MAX_LINE);
    }
    // Grid lines 15.0/15.5 collapse onto the single Under 14.5 market.
    expect(markets.filter((m) => m.selection === "Under 14.5")).toHaveLength(1);
    expect(markets.find((m) => m.name === "Total SOT O/U 15.5")).toBeUndefined();
    expect(markets.find((m) => m.name === "Total SOT O/U 15.0")).toBeUndefined();
    expect(markets).toHaveLength(15); // 17 grid lines − 2 capped duplicates
  });

  it("leaves high Over lines unchanged when Over is favoured (λ=17)", () => {
    const markets = totalSot(build({ homeSot: 9, awaySot: 8 }));
    expect(markets).toHaveLength(17); // full grid, nothing capped
    expect(markets.find((m) => m.selection === "Over 15.5")).toBeDefined();
    expect(markets.find((m) => m.selection === "Over 15.0")).toBeDefined();
    expect(markets.filter((m) => m.selection.startsWith("Under 15"))).toHaveLength(0);
  });

  it("re-derives the capped Under probability at 14.5, not at the grid line (λ=15)", () => {
    // At λ=15 the favoured side flips inside the capped region: Over wins at
    // 14.5 but Under wins at 15.0/15.5 — those publish as capped Under 14.5.
    const markets = totalSot(build({ homeSot: 8, awaySot: 7 }));
    for (const m of markets) {
      if (m.selection.startsWith("Under")) {
        expect(selectionLine(m)).toBeLessThanOrEqual(SOT_TOTAL_UNDER_MAX_LINE);
      }
    }
    const cappedUnder = markets.find((m) => m.selection === "Under 14.5");
    expect(cappedUnder).toBeDefined();
    expect(cappedUnder!.name).toBe("Total SOT O/U 14.5");
    expect(cappedUnder!.hitRate).toBe(round(clamp(poissonUnder(14.5, 15), 0.001, 0.999)));
    expect(cappedUnder!.hitRate).not.toBe(round(clamp(poissonUnder(15.5, 15), 0.001, 0.999)));
    // No duplicate (name, selection) pairs in the family.
    const keys = markets.map((m) => `${m.name}|${m.selection}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("collapses to a single Under 14.5 at very low λ (λ=4)", () => {
    const markets = totalSot(build({ homeSot: 2, awaySot: 2 }));
    expect(markets.filter((m) => m.selection === "Under 14.5")).toHaveLength(1);
    expect(markets.filter((m) => m.selection.startsWith("Under"))).toHaveLength(15);
    expect(markets).toHaveLength(15);
  });

  it("does not touch team SOT lines or other market families", () => {
    const markets = build();
    // Team SOT grid unchanged.
    expect(markets.find((m) => m.name === "Arsenal SOT O/U 6.5")).toBeDefined();
    expect(markets.find((m) => m.name === "Chelsea SOT O/U 3.5")).toBeDefined();
    // Total Shots Under lines above 14.5 are a different market — untouched.
    expect(markets.find((m) => m.name === "Total Shots O/U 30.5" && m.selection === "Under 30.5")).toBeDefined();
    // Total Corners grid unchanged.
    expect(markets.find((m) => m.name === "Total Corners O/U 14.5")).toBeDefined();
  });
});
