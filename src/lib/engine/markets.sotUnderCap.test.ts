// Tests for the Shots on Target line boundary rules:
//   · Total SOT — "Over" floored at 7.5, "Under" capped at 14.5.
//   · Team 1/2 SOT — "Over" floored at 5.5, "Under" capped at 5.5.
// Calculated lines outside their selection's boundary are published at the
// boundary with the probability re-derived there (grid lines collapsing onto
// an already-published market are deduplicated); lines inside the boundary
// and every other market family are unchanged.

import { describe, expect, it } from "vitest";
import {
  MarketEngine,
  SOT_TOTAL_OVER_MIN_LINE,
  SOT_TOTAL_UNDER_MAX_LINE,
  SOT_TEAM_OVER_MIN_LINE,
  SOT_TEAM_UNDER_MAX_LINE,
  applySotTotalLineRules,
  applyTeamSotLineRules,
  capSotTotalUnderLine,
} from "./markets";
import { clamp, poissonOver, poissonUnder, round } from "./stats";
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

describe("applySotTotalLineRules — Total SOT Over floor (7.5) + Under cap (14.5)", () => {
  it("floors Total Over lines below 7.5 at 7.5", () => {
    expect(SOT_TOTAL_OVER_MIN_LINE).toBe(7.5);
    expect(applySotTotalLineRules(6.5, "Over")).toBe(7.5);
    expect(applySotTotalLineRules(5.5, "Over")).toBe(7.5);
  });

  it("leaves Total Over lines at or above 7.5 unchanged", () => {
    expect(applySotTotalLineRules(7.5, "Over")).toBe(7.5);
    expect(applySotTotalLineRules(8.5, "Over")).toBe(8.5);
  });

  it("keeps the Total Under cap at 14.5 and leaves other Under lines unchanged", () => {
    expect(applySotTotalLineRules(16.5, "Under")).toBe(14.5);
    expect(applySotTotalLineRules(14.5, "Under")).toBe(14.5);
    expect(applySotTotalLineRules(13.5, "Under")).toBe(13.5);
    expect(applySotTotalLineRules(5.5, "Under")).toBe(5.5); // no Total Under floor
  });
});

describe("applyTeamSotLineRules — Team SOT Over floor (5.5) + Under cap (5.5)", () => {
  it("floors Team Over lines below 5.5 at 5.5", () => {
    expect(SOT_TEAM_OVER_MIN_LINE).toBe(5.5);
    expect(applyTeamSotLineRules(4.5, "Over")).toBe(5.5);
    expect(applyTeamSotLineRules(3.5, "Over")).toBe(5.5);
    expect(applyTeamSotLineRules(2.5, "Over")).toBe(5.5);
  });

  it("leaves Team Over lines at or above 5.5 unchanged", () => {
    expect(applyTeamSotLineRules(5.5, "Over")).toBe(5.5);
    expect(applyTeamSotLineRules(6.5, "Over")).toBe(6.5);
  });

  it("caps Team Under lines above 5.5 at 5.5", () => {
    expect(SOT_TEAM_UNDER_MAX_LINE).toBe(5.5);
    expect(applyTeamSotLineRules(6.5, "Under")).toBe(5.5);
    expect(applyTeamSotLineRules(7.5, "Under")).toBe(5.5);
  });

  it("leaves Team Under lines at or below 5.5 unchanged", () => {
    expect(applyTeamSotLineRules(5.5, "Under")).toBe(5.5);
    expect(applyTeamSotLineRules(4.5, "Under")).toBe(4.5);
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

  it("does not touch other market families", () => {
    const markets = build();
    // Total Shots Under lines above 14.5 are a different market — untouched.
    expect(markets.find((m) => m.name === "Total Shots O/U 30.5" && m.selection === "Under 30.5")).toBeDefined();
    // Total Corners grid unchanged.
    expect(markets.find((m) => m.name === "Total Corners O/U 14.5")).toBeDefined();
  });
});

describe("MarketEngine buildSot — Team SOT Over floor / Under cap at 5.5", () => {
  const teamSot = (markets: Market[], prefix: string): Market[] =>
    markets.filter((m) => m.name.startsWith(`${prefix} SOT O/U`));

  it("floors low Team Over lines to 5.5 and caps Team Under at 5.5 (λ 5.1 / 4.2)", () => {
    const markets = build();
    // Home λ=5.1: Over 3.5/4.5 floor onto Over 5.5 (published once, repriced);
    // Under 5.5 natural; Under 6.5 caps onto it (duplicate, skipped).
    expect(teamSot(markets, "Arsenal").map((m) => m.selection)).toEqual(["Over 5.5", "Under 5.5"]);
    // Away λ=4.2: Over 3.5 floors to Over 5.5; Under 4.5/5.5 unchanged;
    // Under 6.5 caps onto Under 5.5 (duplicate, skipped).
    expect(teamSot(markets, "Chelsea").map((m) => m.selection))
      .toEqual(["Over 5.5", "Under 4.5", "Under 5.5"]);
    // No Team Over below 5.5 and no Team Under above 5.5 anywhere.
    for (const m of [...teamSot(markets, "Arsenal"), ...teamSot(markets, "Chelsea")]) {
      const line = selectionLine(m)!;
      if (m.selection.startsWith("Over")) expect(line).toBeGreaterThanOrEqual(5.5);
      else expect(line).toBeLessThanOrEqual(5.5);
    }
  });

  it("re-derives floored Team Over probabilities at 5.5, not at the grid line", () => {
    const markets = build();
    const homeOver = teamSot(markets, "Arsenal").find((m) => m.selection === "Over 5.5")!;
    expect(homeOver.hitRate).toBe(round(clamp(poissonOver(5.5, 5.1), 0.001, 0.999)));
    expect(homeOver.hitRate).not.toBe(round(clamp(poissonOver(3.5, 5.1), 0.001, 0.999)));
    const awayOver = teamSot(markets, "Chelsea").find((m) => m.selection === "Over 5.5")!;
    expect(awayOver.hitRate).toBe(round(clamp(poissonOver(5.5, 4.2), 0.001, 0.999)));
    expect(awayOver.hitRate).not.toBe(round(clamp(poissonOver(3.5, 4.2), 0.001, 0.999)));
  });

  it("collapses high-λ team grids to Over 5.5 + Over 6.5 (λ=8 each)", () => {
    const markets = build({ homeSot: 8, awaySot: 8 });
    expect(teamSot(markets, "Arsenal").map((m) => m.selection)).toEqual(["Over 5.5", "Over 6.5"]);
    expect(teamSot(markets, "Chelsea").map((m) => m.selection)).toEqual(["Over 5.5", "Over 6.5"]);
  });

  it("leaves low team Under lines unchanged and caps 6.5 onto 5.5 (λ=2 each)", () => {
    const markets = build({ homeSot: 2, awaySot: 2 });
    expect(teamSot(markets, "Arsenal").map((m) => m.selection))
      .toEqual(["Under 3.5", "Under 4.5", "Under 5.5"]);
    expect(teamSot(markets, "Chelsea").map((m) => m.selection))
      .toEqual(["Under 3.5", "Under 4.5", "Under 5.5"]);
  });

  it("publishes no duplicate (name, selection) SOT markets", () => {
    for (const overrides of [{}, { homeSot: 8, awaySot: 8 }, { homeSot: 2, awaySot: 2 }, { homeSot: 6, awaySot: 3 }]) {
      const sot = build(overrides).filter((m) => m.family === "Shots on Target");
      const keys = sot.map((m) => `${m.name}|${m.selection}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
});
