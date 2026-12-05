// Real-data enforcement — regression tests for the no-synthetic contract.
//
// Every assertion here pins a property that a fabricated value would break:
//
//   · the market engine contains no seeded jitter / agent ensemble;
//   · interval width and MQS are driven by REAL sample size and REAL input
//     coverage, and collapse (not widen) when the sample size is unknown;
//   · the xG layer returns null — never a shot-based proxy — when no feed
//     reports xG;
//   · a fixture with no form is flagged `formInsufficient` and its
//     completeness is capped below the rejection gate;
//   · the legacy oracle's published probabilities are no longer hardcoded.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MarketEngine } from "./markets";
import { evidenceConfidence } from "./stats";
import { buildRealLambdas, resolveRealXg } from "./realLambdas";
import type { LockedMatchObject } from "./types";
import type { LambdaSet } from "./lambdas";
import type { FixtureLite } from "../espn";

function lockedMatch(overrides: Partial<LockedMatchObject> = {}): LockedMatchObject {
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
    dataCompletenessScore: 80,
    fallbackMode: false,
    ...overrides,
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
    interceptionsHome: 8, interceptionsAway: 8,
    dribblingHome: 8, dribblingAway: 8,
    redCardProb: 0.1, penaltyProb: 0.22,
    calibrationNotes: [],
    ...overrides,
  };
}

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
    id: "900",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-08-24T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: "Emirates Stadium",
    home: team("home", "Arsenal"),
    away: team("away", "Chelsea"),
    neutralSite: false,
  };
}

describe("MarketEngine — no fabricated confidence", () => {
  it("has no RNG at all: the same (match, λ) builds byte-identical markets", () => {
    const a = new MarketEngine(lockedMatch(), lambdas()).buildAll();
    const b = new MarketEngine(lockedMatch(), lambdas()).buildAll();
    expect(a.map((m) => [m.id, m.hitRate, m.ciLower, m.ciUpper, m.mqs, m.disagreementIndex]))
      .toEqual(b.map((m) => [m.id, m.hitRate, m.ciLower, m.ciUpper, m.mqs, m.disagreementIndex]));
  });

  it("degrades the interval to the point estimate when the sample size is unknown", () => {
    const markets = new MarketEngine(lockedMatch(), lambdas()).buildAll();
    expect(markets.length).toBeGreaterThan(0);
    for (const m of markets) {
      // No n ⇒ no width claim ⇒ no invented precision.
      expect(m.ciLower).toBe(m.hitRate);
      expect(m.ciUpper).toBe(m.hitRate);
      expect(m.ciWidth).toBe(0);
      expect(m.disagreementIndex).toBe(0);
    }
  });

  it("widens and sharpens the interval with the REAL sample size", () => {
    const few  = new MarketEngine(lockedMatch({ evidenceSamples: 3,  evidenceCoverage: 0.8 }), lambdas()).buildAll();
    const many = new MarketEngine(lockedMatch({ evidenceSamples: 60, evidenceCoverage: 0.8 }), lambdas()).buildAll();

    const fewTs  = few.find((m) => m.id === "GOAL_TOT_1")!;
    const manyTs = many.find((m) => m.id === "GOAL_TOT_1")!;
    expect(fewTs.ciWidth).toBeGreaterThan(manyTs.ciWidth);
    expect(manyTs.mqs).toBeGreaterThan(fewTs.mqs);
  });

  it("scores MQS from real coverage — zero coverage cannot grade A", () => {
    const noCoverage = new MarketEngine(
      lockedMatch({ evidenceSamples: 100, evidenceCoverage: 0 }),
      lambdas(),
    ).buildAll();
    const fullCoverage = new MarketEngine(
      lockedMatch({ evidenceSamples: 100, evidenceCoverage: 1 }),
      lambdas(),
    ).buildAll();

    const maxNoCoverage = Math.max(...noCoverage.map((m) => m.mqs));
    const maxFullCoverage = Math.max(...fullCoverage.map((m) => m.mqs));
    expect(maxNoCoverage).toBeLessThan(maxFullCoverage);
  });
});

describe("evidenceConfidence — measured inputs only", () => {
  it("collapses to (p, p) without a sample size and never invents one", () => {
    const c = evidenceConfidence(0.7, 0, 1);
    expect(c.ciLower).toBe(0.7);
    expect(c.ciUpper).toBe(0.7);
    expect(c.sampleBacked).toBe(false);
  });

  it("uses the real Wilson interval when n is known", () => {
    const c = evidenceConfidence(0.7, 25, 1);
    expect(c.ciLower).toBeLessThan(0.7);
    expect(c.ciUpper).toBeGreaterThan(0.7);
    expect(c.sampleBacked).toBe(true);
    expect(c.disagreementIndex).toBeCloseTo(Math.sqrt((0.7 * 0.3) / 25), 10);
  });
});

describe("resolveRealXg — no proxy layer", () => {
  const meshShots = {
    home: { samples: 10, shots: { mean: 14, std: 3, n: 10 }, sot: { mean: 5, std: 1, n: 10 } },
    away: { samples: 10, shots: { mean: 10, std: 2, n: 10 }, sot: { mean: 3, std: 1, n: 10 } },
  } as never;

  it("returns null (not a shot-based proxy) when no feed reports xG", () => {
    const out = resolveRealXg(null, null, meshShots);
    expect(out.realHomeXG).toBeNull();
    expect(out.realAwayXG).toBeNull();
    expect(out.xgSource).toBe("unavailable");
  });

  it("still uses real reported xG when a feed supplies it", () => {
    const out = resolveRealXg({ __homeXg: 1.8, __awayXg: 0.9 } as never, null, meshShots);
    expect(out.realHomeXG).toBe(1.8);
    expect(out.realAwayXG).toBe(0.9);
    expect(out.xgSource).toBe("bzzoiro");
  });
});

describe("buildRealLambdas — real evidence accounting", () => {
  it("flags form insufficiency instead of dressing league averages up as a read", () => {
    const out = buildRealLambdas(fixture(), null);
    expect(out.formInsufficient).toBe(true);
    expect(out.notes.join(" ")).toMatch(/GOAL LAMBDAS UNAVAILABLE/);
    // Evidence is real (form games = 0 here), never derived from completeness.
    expect(out.evidence.samples).toBe(0);
    expect(out.evidence.coverage).toBeGreaterThanOrEqual(0);
    expect(out.evidence.coverage).toBeLessThanOrEqual(1);
  });

  it("counts real samples when mesh profiles carry them", () => {
    const dist = (mean: number) => ({ mean, std: mean * 0.2, n: 12 });
    const profile = (samples: number) => ({
      teamId: "t",
      samples,
      shots: dist(13), sot: dist(4.6), corners: dist(5.1), cards: dist(1.8),
      fouls: dist(10.5), offsides: dist(1.6), saves: dist(2.9),
      possession: dist(50), passes: dist(430), passAccuracy: dist(82),
      crosses: dist(18), longBalls: dist(60), tackles: dist(15),
      clearances: dist(20), interceptions: dist(9), blockedShots: dist(3),
    });
    const out = buildRealLambdas(fixture(), null, {
      home: profile(17),
      away: profile(12),
    });
    expect(out.evidence.samples).toBe(12);
    expect(out.formInsufficient).toBe(true); // no ESPN form on a null summary
  });
});

describe("no-synthetic static guards", () => {
  const root = process.cwd();
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");

  it("the market engine imports no RNG helper", () => {
    const src = read("src/lib/engine/markets.ts");
    expect(src).not.toMatch(/seededRng/);
    expect(src).not.toMatch(/hashString/);
    expect(src).not.toMatch(/Math\.random/);
    expect(src).not.toMatch(/effN/);
  });

  it("the engine files contain no Math.random", () => {
    for (const file of [
      "src/lib/engine/engine.ts",
      "src/lib/engine/markets.ts",
      "src/lib/engine/realLambdas.ts",
      "src/lib/engine/oracle.ts",
      "src/lib/data/aggregator.ts",
    ]) {
      expect(read(file), file).not.toMatch(/Math\.random/);
    }
  });

  it("realLambdas no longer synthesises an xG proxy", () => {
    const src = read("src/lib/engine/realLambdas.ts");
    expect(src).not.toMatch(/xgSource\s*=\s*"proxy"/);
    expect(src).not.toMatch(/"proxy"/);
  });

  it("oracle no longer derives per-fixture variation from the fixture id", () => {
    const src = read("src/lib/engine/oracle.ts");
    expect(src).not.toMatch(/function seed\(/);
    expect(src).not.toMatch(/Math\.imul\(31, h\)/);
  });
});
