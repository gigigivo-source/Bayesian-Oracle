// Selector stats-integration tests (Part 3).
//
// Verifies the stat-confidence mapping (which TeamStats field backs each market
// family) and the λ override from real canonical stats — including the
// historical-average fallback when the per-match stat is null.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rankNew,
  statFieldFor,
  statConfidenceFor,
  effectiveLambdas,
  selectTopPicks,
  ALL_RANKING_MODES,
  scoreMarket,
  scoreMarketClassic,
  RANKING_WEIGHTS,
  FACTOR_LABELS,
  type FactorKey,
} from "./selector";
import { MarketEngine } from "./markets";
import type { LockedMatchObject, Market } from "./types";
import type { LambdaSet, NullableLambdaSet } from "./lambdas";
import {
  emptyCanonicalMatchStats,
  STAT_FIELDS,
  type CanonicalMatchStats,
  type MatchStatsQuery,
} from "../data/types";

afterEach(() => {
  vi.restoreAllMocks();
});

function market(name: string, family: string, selection = "Over 1.5"): Market {
  return {
    id: `mkt_${name}`, name, family, selection,
    hitRate: 0.6, ciLower: 0.5, ciUpper: 0.7, ciWidth: 0.2,
    fairOddsBest: 1.4, fairOddsWorst: 2, mqs: 6, grade: "B",
    confidence: "MEDIUM", disagreementIndex: 0.05, rejected: false, niche: false,
  };
}

const QUERY: MatchStatsQuery = {
  leagueSlug: "eng.1", eventId: "x", homeTeam: "Manchester United", awayTeam: "Arsenal", date: "2026-08-21",
};

function statsWith(mutate: (s: CanonicalMatchStats) => void): CanonicalMatchStats {
  const s = emptyCanonicalMatchStats(QUERY);
  mutate(s);
  return s;
}

function baseLam(): LambdaSet {
  return {
    homeGoals: 1.8, awayGoals: 1.1,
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
}

describe("statFieldFor", () => {
  it("maps each market family to its backing TeamStats field", () => {
    expect(statFieldFor(market("Total Corners O/U 9.5", "corners"))).toBe("corners");
    expect(statFieldFor(market("Total Cards O/U 3.5", "cards"))).toBe("yellowCards");
    expect(statFieldFor(market("Total SOT O/U 8.5", "shots"))).toBe("shotsOnTarget");
    expect(statFieldFor(market("Total Shots O/U 24.5", "shots"))).toBe("shots");
    expect(statFieldFor(market("Total Fouls O/U 21.5", "fouls"))).toBe("fouls");
    expect(statFieldFor(market("Total Offsides O/U 2.5", "offsides"))).toBe("offsides");
    expect(statFieldFor(market("Arsenal GK Saves O/U 2.5", "saves"))).toBe("saves");
    expect(statFieldFor(market("Total Goals O/U 2.5", "goals"))).toBe("goals");
    expect(statFieldFor(market("Match Result (1X2)", "match_result", "Arsenal Win"))).toBeNull();
  });
});

describe("statConfidenceFor", () => {
  it("returns full confidence when the stat is real for both teams", () => {
    const stats = statsWith((s) => { s.home.corners = 6; s.away.corners = 4; });
    expect(statConfidenceFor(market("Total Corners O/U 9.5", "corners"), stats)).toBe(1);
  });

  it("halves the confidence (0.5) when the stat is missing", () => {
    const stats = statsWith(() => { /* corners null */ });
    expect(statConfidenceFor(market("Total Corners O/U 9.5", "corners"), stats)).toBe(0.5);
  });

  it("defaults to full confidence when no stats are supplied (legacy)", () => {
    expect(statConfidenceFor(market("Total Corners O/U 9.5", "corners"), null)).toBe(1);
  });
});

describe("effectiveLambdas", () => {
  it("overrides the λ with real canonical stats where available", () => {
    const lam = baseLam();
    const stats = statsWith((s) => {
      s.home.xg = 2.1; s.away.xg = 0.9;
      s.home.corners = 8; s.away.corners = 3;
      s.home.shotsOnTarget = 7; s.away.shotsOnTarget = 4;
    });
    const out = effectiveLambdas(lam, stats);
    expect(out.homeGoals).toBe(2.1);
    expect(out.awayGoals).toBe(0.9);
    expect(out.homeCorners).toBe(8);
    expect(out.awayCorners).toBe(3);
    expect(out.homeSot).toBe(7);
    // Untouched where no stat was provided.
    expect(out.homeFouls).toBe(11);
  });

  it("falls back to the season average when the per-match stat is null", () => {
    const lam = baseLam();
    const stats = statsWith((s) => {
      s.home.avgCornersPerGame = 6.2;
      s.away.avgCornersPerGame = 5.1;
    });
    const out = effectiveLambdas(lam, stats);
    expect(out.homeCorners).toBe(6.2);
    expect(out.awayCorners).toBe(5.1);
  });

  it("leaves the model λ untouched when no stats object is provided", () => {
    const lam = baseLam();
    const out = effectiveLambdas(lam, null);
    expect(out).toBe(lam);
  });
});

describe("selector null-lambda boundary", () => {
  const unavailableGoals = {
    homeGoals: { status: "insufficient_data" as const, reason: "No goal evidence." },
    awayGoals: { status: "insufficient_data" as const, reason: "No goal evidence." },
  };

  function withMissingGoals(): NullableLambdaSet {
    return { ...baseLam(), homeGoals: null, awayGoals: null };
  }

  it("scores a supported team-corners market without coercing missing goal lambdas to zero", () => {
    const corners = market("Arsenal Corners O/U 4.5", "corners", "Over 4.5");
    const lambdas = withMissingGoals();
    const options = { lambdaStatuses: unavailableGoals };

    const balanced = scoreMarket(corners, lambdas, HOME, AWAY, undefined, options);
    const classic = scoreMarketClassic(corners, lambdas, HOME, AWAY, undefined, options);

    expect(Number.isFinite(balanced.composite)).toBe(true);
    expect(Number.isFinite(classic.composite)).toBe(true);
    expect(balanced.breakdown.poisson).toBeGreaterThan(0);
    expect(balanced.excludedFactors).toContain("zeroBias");
    expect(balanced.excludedFactors).not.toContain("poisson");
  });

  it("excludes goal-dependent scores when a goal market is passed with missing rates", () => {
    const goals = market("Total Goals O/U 2.5", "goals", "Over 2.5");
    const balanced = scoreMarket(goals, withMissingGoals(), HOME, AWAY, undefined, {
      lambdaStatuses: unavailableGoals,
    });

    expect(Number.isFinite(balanced.composite)).toBe(true);
    expect(balanced.excludedFactors).toContain("conditionalLambda");
    expect(balanced.excludedFactors).toContain("poisson");
    expect(balanced.marginUnits).toBe(0);
  });

  it("uses an attached actual quote for Classic market confidence without inventing a fixture odds block", () => {
    const priced = market("Total Goals O/U 2.5", "goals", "Over 2.5");
    priced.marketOdds = 2.1;
    priced.marketOddsSource = "The Odds API";
    priced.marketOddsBookmaker = "Pinnacle";

    const classic = scoreMarketClassic(priced, baseLam(), HOME, AWAY);

    expect(classic.breakdown.marketConfidence).toBe(0.8);
    expect(classic.excludedFactors).not.toContain("marketConfidence");
  });

  it("excludes the Classic market-confidence factor for an empty odds block", () => {
    const oddsMarket = market("Total Goals O/U 2.5", "goals", "Over 2.5");
    const classic = scoreMarketClassic(oddsMarket, baseLam(), HOME, AWAY, undefined, {
      context: { odds: {} } as never,
    });

    expect(classic.excludedFactors).toContain("marketConfidence");
  });
});

// ─── 12-factor balanced composite ─────────────────────────────────────────────

const HOME = "Manchester United";
const AWAY = "Arsenal";

/** Distinct verifiable markets across several families. */
function marketSet(): Market[] {
  const defs: Array<[string, string, string, number]> = [
    ["Total Goals O/U 2.5",        "goals",       "Over 2.5",     0.62],
    ["Total Goals O/U 3.5",        "goals",       "Under 3.5",    0.66],
    ["Total Corners O/U 9.5",      "corners",     "Over 9.5",     0.58],
    ["Total Corners O/U 10.5",     "corners",     "Under 10.5",   0.60],
    ["Total Cards O/U 3.5",        "cards",       "Over 3.5",     0.57],
    ["Total SOT O/U 8.5",          "shots",       "Over 8.5",     0.59],
    ["Total Shots O/U 24.5",       "shots",       "Over 24.5",    0.61],
    ["Total Offsides O/U 2.5",     "offsides",    "Over 2.5",     0.56],
    [`${AWAY} GK Saves O/U 2.5`,   "saves",       "Over 2.5",     0.55],
    ["Both Teams To Score",        "btts",        "Yes",          0.63],
    ["Match Result (1X2)",         "match_result", `${HOME} Win`, 0.55],
    ["Double Chance 1X",           "double_chance", `${HOME} or Draw (1X)`, 0.70],
  ];
  return defs.map(([name, family, selection, hr], i) => ({
    id: `mkt_${i}`, name, family, selection,
    hitRate: hr, ciLower: hr - 0.08, ciUpper: Math.min(0.99, hr + 0.08), ciWidth: 0.16,
    fairOddsBest: 1 / Math.min(0.99, hr + 0.08), fairOddsWorst: 1 / Math.max(0.01, hr - 0.08),
    mqs: 6, grade: "B", confidence: "MEDIUM", disagreementIndex: 0.05,
    rejected: false, niche: false,
  }));
}

/** Canonical stats with every numeric field filled for both teams. */
function fullStats(): CanonicalMatchStats {
  const s = emptyCanonicalMatchStats(QUERY);
  for (const key of STAT_FIELDS) {
    (s.home[key] as number | null) = 5;
    (s.away[key] as number | null) = 4;
  }
  s.home.cleanSheet = false;
  s.away.cleanSheet = false;
  s.home.xg = 2.0; s.away.xg = 1.2;
  s.home.corners = 6; s.away.corners = 4;
  s.home.shotsOnTarget = 6; s.away.shotsOnTarget = 4;
  s.home.shots = 14; s.away.shots = 11;
  s.metadata.source = "API-Football";
  return s;
}

describe("12-factor balanced weights", () => {
  it("has exactly 12 factors whose weights sum to 100%", () => {
    const keys = Object.keys(RANKING_WEIGHTS);
    expect(keys).toHaveLength(12);
    const total = keys.reduce((sum, k) => sum + RANKING_WEIGHTS[k as FactorKey], 0);
    expect(total).toBeCloseTo(1.0, 10);
  });

  it("exposes the 12 human-readable factor labels used by the API", () => {
    const labels = Object.values(FACTOR_LABELS);
    expect(labels).toHaveLength(12);
    for (const expected of [
      "Deep statistical analysis", "All data mesh", "Stats", "Tactical analysis",
      "Match importance", "Player vs player forms", "Deep statistical vector",
      "Zero bias", "Form", "Conditional λ values", "Poisson", "Statistics all states filled",
    ]) {
      expect(labels).toContain(expected);
    }
  });
});

describe("composite score", () => {
  it("equals the weight-normalised sum of the AVAILABLE factors only", () => {
    const s = scoreMarket(marketSet()[0], baseLam(), HOME, AWAY, undefined, { stats: fullStats() });
    const active = (Object.keys(RANKING_WEIGHTS) as FactorKey[])
      .filter((k) => !s.excludedFactors.includes(k));
    const weightSum = active.reduce((sum, k) => sum + RANKING_WEIGHTS[k], 0);
    const expected = active.reduce((sum, k) => sum + RANKING_WEIGHTS[k] * s.breakdown[k], 0) / weightSum;
    expect(s.composite).toBeCloseTo(expected, 10);
    // appliedWeights renormalise to exactly 1 across the active factors.
    const applied = active.reduce((sum, k) => sum + (s.appliedWeights[k] ?? 0), 0);
    expect(applied).toBeCloseTo(1.0, 10);
  });

  it("excludes stats-backed factors (redistributing weight) when no stats exist", () => {
    const s = scoreMarket(marketSet()[0], baseLam(), HOME, AWAY, undefined, { stats: null });
    expect(s.excludedFactors).toContain("statisticsAllStatesFilled");
    expect(s.excludedFactors).toContain("deepStatisticalVector");
    // Stats factor still votes via its calibration component.
    expect(s.excludedFactors).not.toContain("stats");
  });
});

function lowEvidenceRegistry(): Market[] {
  const match: LockedMatchObject = {
    homeTeam: HOME,
    awayTeam: AWAY,
    venue: `${HOME} (Home)`,
    venueType: "HOME",
    date: "2026-12-12",
    timeUtc: "15:00 UTC",
    tournamentStage: "League Match",
    refereeName: "Not reported",
    weatherForecast: "Not reported",
    keyInjuryFlags: [],
    dataCompletenessScore: 44,
    fallbackMode: true,
    evidenceSamples: 0,
    evidenceCoverage: 0,
  };
  return new MarketEngine(match, baseLam()).buildAll();
}

describe("full-registry ranking fallback (legacy inputs without lambda lineage)", () => {
  it.each(ALL_RANKING_MODES)("ranks a populated rejected registry in mode %s", (mode) => {
    const registry = lowEvidenceRegistry();
    expect(registry).toHaveLength(285);
    expect(registry.filter((entry) => !entry.rejected)).toHaveLength(3);

    const result = selectTopPicks(registry, baseLam(), HOME, AWAY, undefined, { rankingMode: mode });

    expect(result.registryFallback).toBe(true);
    expect(result.top1).toHaveLength(1);
    expect(result.top1[0]?.rejected).toBe(false);
    expect(result.top10[0]?.id).toBe(result.top1[0]?.id);
    expect(result.top10.length).toBeGreaterThan(0);
    expect(result.top10.length).toBeLessThanOrEqual(10);
    expect(result.top10.every((pick) => registry.some((entry) => entry.id === pick.id))).toBe(true);
    expect(result.top10.some((pick) => pick.rejected)).toBe(true);
    for (const pick of result.top10) {
      const original = registry.find((entry) => entry.id === pick.id);
      expect(pick.rejected).toBe(original?.rejected);
      expect(pick.rejectReason).toBe(original?.rejectReason);
      expect(typeof pick.verifiable).toBe("boolean");
    }
    expect(result.confidence?.action).toBe("registry-fallback");
  });

  it("promotes the highest-ranked valid, non-rejected registry market in every fallback mode", () => {
    const registry = lowEvidenceRegistry();
    const results = ALL_RANKING_MODES.map((mode) =>
      selectTopPicks(
        registry.map((market) => ({ ...market })),
        baseLam(),
        HOME,
        AWAY,
        undefined,
        { rankingMode: mode },
      ),
    );
    for (const result of results) {
      const top1 = result.top1[0];
      expect(result.registryFallback).toBe(true);
      expect(result.top10).toHaveLength(10);
      expect(top1).toBeDefined();
      expect(top1?.id.trim()).not.toBe("");
      expect(top1?.name.trim()).not.toBe("");
      expect(top1?.selection.trim()).not.toBe("");
      expect(top1?.rejected).toBe(false);
      expect(top1?.rejectReason).toBeUndefined();
      expect(top1?.verifiable).toBe(false);
      expect(result.top10[0]?.id).toBe(top1?.id);
      expect(registry.some((market) => market.id === top1?.id)).toBe(true);
    }
  });

  it("still returns a ranked registry when the configured confidence policy would skip it", () => {
    const result = selectTopPicks(marketSet(), baseLam(), HOME, AWAY, undefined, {
      rankingMode: "B",
      confidence: { threshold: 1, skipThreshold: 1, policy: "skip" },
    });

    expect(result.registryFallback).toBe(true);
    expect(result.top10.length).toBeGreaterThan(0);
    expect(result.confidence).toMatchObject({
      action: "registry-fallback",
      lowConfidence: true,
      policy: "skip",
    });
    expect(result.confidence?.summary).toContain("not a betting approval");
  });

  it("retains rejection reason and verifiability flags on fallback picks", () => {
    const [market] = marketSet();
    market.rejected = true;
    market.rejectReason = "insufficient sample evidence";
    market.verifiable = false;

    const result = selectTopPicks([market], baseLam(), HOME, AWAY, undefined, { rankingMode: "B" });

    expect(result.registryFallback).toBe(true);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(1);
    expect(result.top10[0]).toMatchObject({
      id: market.id,
      rejected: true,
      rejectReason: "insufficient sample evidence",
      verifiable: false,
    });
  });
});

describe("evidence-backed Rank-Only selection", () => {
  const lambdaStatuses = {
    homeGoals: { status: "observed" as const, reason: "Observed from mock provider." },
    awayGoals: { status: "observed" as const, reason: "Observed from mock provider." },
  };

  function rejectedEvidenceRegistry(): Market[] {
    return marketSet().map((entry) => ({
      ...entry,
      rejected: true,
      rejectReason: "Normal market-quality gate rejected this pick.",
      inputEvidence: {
        status: "observed" as const,
        lambdaFields: ["homeGoals", "awayGoals"],
        sources: ["Mock live provider"],
      },
    }));
  }

  it.each(ALL_RANKING_MODES)("ranks only evidence-backed rejected markets in mode %s and preserves flags", (mode) => {
    const registry = rejectedEvidenceRegistry();
    const result = selectTopPicks(registry, baseLam(), HOME, AWAY, undefined, {
      rankingMode: mode,
      lambdaStatuses,
    });

    expect(result.registryFallback).toBe(false);
    expect(result.rankOnlyRanking).toBe(true);
    expect(result.noUsableEvidence).toBe(false);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(10);
    for (const pick of result.top10) {
      const original = registry.find((entry) => entry.id === pick.id);
      expect(original).toBeDefined();
      expect(pick.inputEvidence?.status).toBe("observed");
      expect(pick.rejected).toBe(true);
      expect(pick.rejectReason).toBe(original?.rejectReason);
    }
    expect(result.confidence?.action).toBe("rank-only");
    expect(result.confidence?.summary).toContain("not betting approval");
  });

  it("produces no fabricated ranking when all built markets lack usable lineage", () => {
    const registry = lowEvidenceRegistry().map((entry) => ({
      ...entry,
      inputEvidence: {
        status: "unavailable" as const,
        lambdaFields: ["homeGoals", "awayGoals"],
        sources: [],
      },
    }));
    const result = selectTopPicks(registry, baseLam(), HOME, AWAY, undefined, {
      rankingMode: "B",
      lambdaStatuses,
    });

    expect(result.noUsableEvidence).toBe(true);
    expect(result.rankOnlyRanking).toBe(false);
    expect(result.registryFallback).toBe(true);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(0);
    expect(result.skipped).toMatch(/No usable observed or form-derived lambda evidence/);
  });

  it("does not surface chip-only evidence as conventional Rank-Only picks", () => {
    const registry = lowEvidenceRegistry()
      .filter((entry) => entry.family === "Consecutive Goals")
      .map((entry) => ({
        ...entry,
        inputEvidence: {
          status: "observed" as const,
          lambdaFields: ["homeGoals", "awayGoals"],
          sources: ["Mock live provider"],
        },
      }));
    const result = selectTopPicks(registry, baseLam(), HOME, AWAY, undefined, {
      rankingMode: "B",
      lambdaStatuses,
    });

    expect(result.noUsableEvidence).toBe(false);
    expect(result.rankOnlyRanking).toBe(true);
    expect(result.registryFallback).toBe(false);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(0);
    expect(result.skipped).toMatch(/chip-only markets/);
  });
});

describe("selector rejection diagnostics", () => {
  it("logs the exact market rejection reason when no qualified market remains", () => {
    const rejected = market("Total Goals O/U 1.5", "goals");
    rejected.rejected = true;
    rejected.rejectReason = "Insufficient data (< 45% of real input slots filled)";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = rankNew([rejected], baseLam(), HOME, AWAY);

    expect(result.skipped).toBe("No qualified markets to rank.");
    expect(warning).toHaveBeenCalledWith(
      "[selector][rejection] B 12-Factor: No qualified markets to rank.",
      expect.objectContaining({
        inputMarketCount: 1,
        rejectionReasons: [expect.objectContaining({
          reason: "Insufficient data (< 45% of real input slots filled)",
          count: 1,
          markets: [{ id: rejected.id, name: rejected.name, family: rejected.family }],
        })],
      }),
    );
  });

  it("explains ranking-excluded families when they are the only non-rejected markets", () => {
    const chipOnly = market("Consecutive Goals", "Consecutive Goals");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = rankNew([chipOnly], baseLam(), HOME, AWAY);

    expect(result.skipped).toBe("No qualified markets to rank.");
    expect(warning).toHaveBeenCalledWith(
      "[selector][rejection] B 12-Factor: No qualified markets to rank.",
      expect.objectContaining({
        rejectionReasons: [expect.objectContaining({
          reason: "Ranking-excluded family: Consecutive Goals.",
          count: 1,
        })],
      }),
    );
  });
});

describe("selectTopPicks factor attachment (non-breaking)", () => {
  it("returns top10 and attaches factors + compositeScore to every pick", () => {
    const res = selectTopPicks(marketSet(), baseLam(), HOME, AWAY, undefined, { stats: fullStats() });
    expect(res.top10).toBeInstanceOf(Array);
    expect(res.top10.length).toBeGreaterThan(0);
    for (const pick of res.top10) {
      expect(pick.factors).toBeDefined();
      expect(typeof pick.compositeScore).toBe("number");
      // Existing fields are untouched — no structural breaking change.
      expect(typeof pick.id).toBe("string");
      expect(typeof pick.name).toBe("string");
      expect(typeof pick.hitRate).toBe("number");
      // Every factor key is one of the 12 known labels.
      for (const key of Object.keys(pick.factors!)) {
        expect(Object.values(FACTOR_LABELS)).toContain(key);
      }
      // No excluded factor is reported.
      const s = scoreMarket(pick, baseLam(), HOME, AWAY, undefined, { stats: fullStats() });
      for (const k of s.excludedFactors) {
        expect(pick.factors!).not.toHaveProperty(FACTOR_LABELS[k]);
      }
    }
  });

  it("scores Statistics-all-states-filled from real canonical completeness", () => {
    const res = selectTopPicks(marketSet(), baseLam(), HOME, AWAY, undefined, { stats: fullStats() });
    const pick = res.top10[0];
    expect(pick.factors!["Statistics all states filled"]).toBeCloseTo(1.0, 5);
    expect(pick.factors!["Deep statistical vector"]).toBeCloseTo(1.0, 5);
  });

  it("omits stats-backed factors when the aggregator has no stats", () => {
    const res = selectTopPicks(marketSet(), baseLam(), HOME, AWAY, undefined, { stats: null });
    const pick = res.top10[0];
    expect(pick.factors).toBeDefined();
    expect(pick.factors!).not.toHaveProperty("Statistics all states filled");
    expect(pick.factors!).not.toHaveProperty("Deep statistical vector");
    // Model-grounded factors still vote.
    expect(pick.factors!).toHaveProperty("Zero bias");
    expect(pick.factors!).toHaveProperty("Stats");
  });
});
