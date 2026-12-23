// Player-props exclusion contract (docs/PLAYER_PROPS_DECISION.md):
// explicit player markets are recognised, never lockable, and rejected at
// slip capture — while every TEAM market keeps its normal path.

import { describe, expect, it } from "vitest";
import { isPlayerPropMarket, PLAYER_PROP_WITHHELD_REASON } from "./unsupportedMarkets";
import { assessLegacySlipForRecovery, type LegacySlipRecord } from "./legacySlipRecovery";
import { scoreMarket } from "./selector";
import type { Market } from "./types";
import type { LambdaSet } from "./lambdas";

describe("isPlayerPropMarket", () => {
  it("recognises explicit player-level markets", () => {
    for (const name of [
      "Anytime Goalscorer",
      "Erling Haaland Anytime Scorer",
      "First Goalscorer",
      "2+ Goals (Brace)",
      "Player Props",
      "Player To Score",
      "Player To Assist",
      "Assists O/U 0.5",
      "To Assist",
    ]) {
      expect(isPlayerPropMarket(name), name).toBe(true);
    }
  });

  it("never matches team markets", () => {
    for (const name of [
      "Both Teams To Score",
      "Total Shots O/U 21.5",
      "Arsenal Total Shots O/U 13.5",
      "Match Result: Arsenal Win",
      "Goal in Both Halves",
      "Total Corners O/U 9.5",
    ]) {
      expect(isPlayerPropMarket(name), name).toBe(false);
    }
  });

  it("exposes a human-readable withholding reason", () => {
    expect(PLAYER_PROP_WITHHELD_REASON).toContain("player-level");
  });
});

describe("selector verifiability", () => {
  const lam: LambdaSet = {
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
    interceptionsHome: 8, interceptionsAway: 8,
    dribblingHome: 8, dribblingAway: 8,
    redCardProb: 0.1, penaltyProb: 0.22,
    calibrationNotes: [],
  };

  function market(name: string): Market {
    return {
      id: "test_1", name, family: "Goals", selection: "Yes",
      hitRate: 0.6, ciLower: null, ciUpper: null, ciWidth: null,
      fairOddsBest: 1.67, fairOddsWorst: 1.67, mqs: null,
      grade: "B", confidence: "MEDIUM", disagreementIndex: null,
      rejected: false, niche: false,
    } as unknown as Market;
  }

  it("marks player props unverifiable so they can never lock", () => {
    const scored = scoreMarket(market("Anytime Goalscorer"), lam, "Arsenal", "Chelsea");
    expect(scored.verifiable).toBe(false);
  });

  it("keeps ordinary team markets verifiable", () => {
    const scored = scoreMarket(market("Total Corners O/U 9.5"), lam, "Arsenal", "Chelsea");
    expect(scored.verifiable).toBe(true);
  });
});

describe("legacy slip recovery", () => {
  const DAY = "2024-05-12";
  const LEGACY_KEY = `accumulator:${DAY}:B:highhit:Safe Double`;

  function leg(overrides: Record<string, unknown> = {}) {
    return {
      matchLabel: "Arsenal vs Chelsea",
      league: "Premier League",
      leagueSlug: "eng.1",
      date: DAY,
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      marketName: "Total Goals O/U 2.5",
      selection: "Under",
      hitRate: 0.8,
      fairOdds: 1.25,
      fixtureId: "fixture-1",
      odds: 1.8,
      bookOdds: 1.8,
      bookProvider: "Example Sportsbook",
      oddsSource: "book",
      rankingMode: "B",
      ...overrides,
    };
  }

  function record(picks: unknown[]): LegacySlipRecord {
    return {
      id: 41,
      name: `Safe Double · ${DAY}`,
      slipType: "highhit",
      picks,
      combinedOdds: 2.4,
      combinedProb: 0.6,
      stake: 10,
      status: "pending",
      rankingMode: "B",
      isPreMatch: true,
      preMatchColumnPresent: true,
      trackingKey: LEGACY_KEY,
      trackingKeyColumnPresent: true,
      createdAt: new Date(`${DAY}T12:00:00.000Z`),
      audit: null,
    };
  }

  it("rejects a leg whose market is a player prop", () => {
    const assessment = assessLegacySlipForRecovery(
      record([
        leg({ marketName: "Anytime Goalscorer", selection: "Yes" }),
        leg({
          fixtureId: "fixture-2", matchLabel: "Milan vs Roma",
          hitRate: 0.75, bookOdds: 4 / 3, odds: 4 / 3,
        }),
      ]),
    );
    expect(assessment).toMatchObject({ eligible: false, reason: "leg_1_uses_player_prop" });
  });

  it("still accepts ordinary team-market legs", () => {
    const assessment = assessLegacySlipForRecovery(
      record([
        leg(),
        leg({ fixtureId: "fixture-2", matchLabel: "Milan vs Roma", hitRate: 0.75, bookOdds: 4 / 3, odds: 4 / 3 }),
      ]),
    );
    expect(assessment.eligible).toBe(true);
  });
});
