import { describe, expect, it } from "vitest";
import { MarketEngine } from "./markets";
import {
  betaBinomOver,
  betaBinomUnder,
  clamp,
  poissonOver,
  poissonUnder,
  round,
} from "./stats";
import type { LockedMatchObject } from "./types";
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

function lambdas(): LambdaSet {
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
  };
}

describe("integer-line O/U market probabilities", () => {
  it("keeps equality mass out of both generated sides", () => {
    const markets = new MarketEngine(lockedMatch(), lambdas()).buildAll();
    const cases = [
      {
        name: "Total Interceptions O/U 16.0",
        over: poissonOver(16, 12),
        under: poissonUnder(16, 12),
      },
      {
        name: "Total Corners O/U 8.0",
        over: betaBinomOver(8, 9.6, 20),
        under: betaBinomUnder(8, 9.6, 20),
      },
      {
        name: "Total SOT O/U 8.0",
        over: poissonOver(8, 9.3),
        under: poissonUnder(8, 9.3),
      },
      {
        name: "Total Shots O/U 21.0",
        over: poissonOver(21, 24),
        under: poissonUnder(21, 24),
      },
    ];

    for (const testCase of cases) {
      const market = markets.find((candidate) => candidate.name === testCase.name);
      expect(market, testCase.name).toBeDefined();
      const expected = round(clamp(Math.max(testCase.over, testCase.under), 0.001, 0.999));
      expect(market!.hitRate).toBe(expected);
    }

    const interceptions = markets.find((market) => market.name === "Total Interceptions O/U 16.0")!;
    expect(interceptions.selection).toBe("Under 16.0");
    expect(interceptions.hitRate).toBe(round(poissonUnder(16, 12)));
    expect(interceptions.hitRate).not.toBe(round(1 - poissonOver(16, 12)));
  });
});
