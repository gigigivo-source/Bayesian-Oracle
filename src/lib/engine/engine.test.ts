// Engine assembly tests — real inputs stay raw, while unsupported market
// families are omitted rather than populated from model or league defaults.
// engine.ts statically imports @/db through dataMesh; no database is needed here.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {}, pool: {} }));

import { runEngineFromReal } from "./engine";
import { buildRealLambdas } from "./realLambdas";
import { MarketEngine } from "./markets";
import { calibrateAgainstBacktest } from "./calibration";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import type { CanonicalMatchStats, TeamStats } from "../data/types";
import type { LockedMatchObject, Market } from "./types";

function fixture(): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "HOM" : "AWY",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "engine-real-fixture",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-09-20T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Home FC"),
    away: team("away", "Away FC"),
    neutralSite: false,
  };
}

function form(teamId: string, teamName: string, gfAvg: number, gaAvg: number, games = 5): TeamForm {
  return {
    teamId,
    teamName,
    gfAvg,
    gaAvg,
    points: games,
    games: Array.from({ length: games }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, "0")}`,
      opponent: "Opponent",
      opponentLogo: null,
      result: "D",
      scoreFor: gfAvg,
      scoreAgainst: gaAvg,
      atVs: "vs",
      competition: "League",
    })),
  };
}

function summaryWithForm(): MatchSummary {
  return {
    odds: null,
    homeForm: form("home-id", "Home FC", 1.6, 1.2),
    awayForm: form("away-id", "Away FC", 1.4, 1.1),
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: null,
    boxscore: null,
  } as unknown as MatchSummary;
}

const EMPTY_TEAM_STATS: TeamStats = {
  goals: null,
  xg: null,
  xga: null,
  xgPerShot: null,
  shots: null,
  shotsOnTarget: null,
  shotsOffTarget: null,
  blockedShots: null,
  corners: null,
  goalKicks: null,
  throwIns: null,
  freeKicks: null,
  penalties: null,
  yellowCards: null,
  redCards: null,
  fouls: null,
  offsides: null,
  possession: null,
  passes: null,
  passAccuracy: null,
  saves: null,
  goalsConceded: null,
  cleanSheet: null,
  dribbling: null,
  aerialBattlesWon: null,
  interceptions: null,
  tackles: null,
  clearances: null,
  avgCornersPerGame: null,
  avgCardsPerGame: null,
};

function statsWithCorners(homeCorners: number, awayCorners: number): CanonicalMatchStats {
  return {
    home: { ...EMPTY_TEAM_STATS, avgCornersPerGame: homeCorners },
    away: { ...EMPTY_TEAM_STATS, avgCornersPerGame: awayCorners },
    metadata: {
      source: "test-observation",
      fetchedAt: "2026-09-20T12:00:00Z",
      matchDate: "2026-09-20",
      leagueSlug: "eng.1",
    },
  };
}

/** Complete stat-rate inputs with no historical sample denominator. */
function statsWithRatesButNoSamples(): CanonicalMatchStats {
  const team = (xg: number, corners: number, shots: number): TeamStats => ({
    ...EMPTY_TEAM_STATS,
    goals: 1.3,
    xg,
    xgPerShot: 0.1,
    shots,
    shotsOnTarget: 4.5,
    shotsOffTarget: 5,
    blockedShots: 3,
    corners,
    goalKicks: 8,
    throwIns: 18,
    freeKicks: 11,
    penalties: 0,
    yellowCards: 2,
    redCards: 0,
    fouls: 12,
    offsides: 1,
    possession: 50,
    passes: 430,
    passAccuracy: 82,
    saves: 3,
    goalsConceded: 1,
    cleanSheet: false,
    dribbling: 9,
    aerialBattlesWon: 20,
    interceptions: 8,
    tackles: 14,
    clearances: 21,
    avgCornersPerGame: corners,
    avgCardsPerGame: 2,
  });
  return {
    home: team(1.5, 5.4, 13),
    away: team(1.2, 4.6, 11),
    metadata: {
      source: "test-observation",
      fetchedAt: "2026-09-20T12:00:00Z",
      matchDate: "2026-09-20",
      leagueSlug: "eng.1",
    },
  };
}

/** Rebuild the uncalibrated market set from the same real-evidence inputs. */
function rawPipeline(
  fx: FixtureLite,
  sum: MatchSummary,
  stats?: CanonicalMatchStats,
): Map<string, Market> {
  const { lam, completeness, evidence, formInsufficient } =
    buildRealLambdas(fx, sum, undefined, stats);
  const match: LockedMatchObject = {
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    venue: sum.venue ?? fx.venue ?? `${fx.home.name} (Home)`,
    venueType: fx.neutralSite ? "NEUTRAL" : "HOME",
    date: fx.date.slice(0, 10),
    timeUtc: new Date(fx.date).toISOString().slice(11, 16) + " UTC",
    tournamentStage: "League Match",
    refereeName: "Not reported by feed",
    weatherForecast: "No weather feed integrated",
    keyInjuryFlags: [],
    dataCompletenessScore: formInsufficient
      ? Math.min(44, Math.round(completeness))
      : Math.round(completeness),
    fallbackMode: formInsufficient || completeness < 45,
    evidenceSamples: evidence.samples,
    evidenceCoverage: evidence.coverage,
  };
  return new Map(new MarketEngine(match, lam).buildAll().map((market) => [market.id, market]));
}

const CURVE_MOVES = (raw: number) => raw > 0.5;

describe("assemble() — scanner path emits raw probabilities (no backtest calibration)", () => {
  const fx = fixture();
  const sum = summaryWithForm();
  const stats = statsWithCorners(5.2, 4.1);
  const result = runEngineFromReal(fx, sum, undefined, { stats });
  const raw = rawPipeline(fx, sum, stats);

  const goals = result.markets.filter((market) => market.family === "Goals");
  const corners = result.markets.filter((market) => market.family === "Corners");

  it("leaves every Goals-family market exactly as the raw pipeline produced it", () => {
    expect(goals.length).toBeGreaterThan(0);
    for (const market of goals) {
      const rawMarket = raw.get(market.id);
      expect(rawMarket, `raw counterpart for ${market.id} (${market.name})`).toBeDefined();
      expect(market.hitRate).toBe(rawMarket!.hitRate);
      if (CURVE_MOVES(rawMarket!.hitRate)) {
        expect(market.hitRate).not.toBe(calibrateAgainstBacktest(rawMarket!.hitRate));
      }
    }
    expect(goals.some((market) => CURVE_MOVES(raw.get(market.id)?.hitRate ?? 0))).toBe(true);
  });

  it("leaves Corners-family markets exactly as the raw pipeline produced them", () => {
    expect(corners.length).toBeGreaterThan(0);
    for (const market of corners) {
      const rawMarket = raw.get(market.id);
      expect(rawMarket, `raw counterpart for ${market.id} (${market.name})`).toBeDefined();
      expect(market.hitRate).toBe(rawMarket!.hitRate);
      if (CURVE_MOVES(rawMarket!.hitRate)) {
        expect(market.hitRate).not.toBe(calibrateAgainstBacktest(rawMarket!.hitRate));
      }
    }
    expect(corners.some((market) => CURVE_MOVES(raw.get(market.id)?.hitRate ?? 0))).toBe(true);
  });

  it("does not calibrate any generated market family", () => {
    expect(result.markets.length).toBeGreaterThan(0);
    const drifted: string[] = [];
    for (const market of result.markets) {
      const rawMarket = raw.get(market.id);
      expect(rawMarket, `raw counterpart for ${market.id} (${market.name})`).toBeDefined();
      if (market.hitRate !== rawMarket!.hitRate) {
        drifted.push(`${market.id} (${market.family}): ${rawMarket!.hitRate} → ${market.hitRate}`);
      }
    }
    expect(drifted).toEqual([]);
  });

  it("is deterministic for repeated runs with identical evidence", () => {
    const again = runEngineFromReal(fx, sum, undefined, { stats });
    const cornersJson = (markets: Market[]) => JSON.stringify(markets.filter((m) => m.family === "Corners"));
    expect(cornersJson(again.markets)).toBe(cornersJson(result.markets));
  });
});

describe("runEngineFromReal — evidence-gated market assembly", () => {
  it("keeps missing goal/secondary lambdas null and explicitly reports omitted families", () => {
    const result = runEngineFromReal(fixture(), null);

    expect(result.lambdas["λ Home Goals"]).toBeNull();
    expect(result.lambdas["λ Away Goals"]).toBeNull();
    expect(result.lambdaStatuses?.["λ Home Goals"].status).toBe("insufficient_data");
    expect(result.lambdaStatuses?.["λ Home Corners"].status).toBe("insufficient_data");
    expect(result.markets).toHaveLength(0);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(0);
    expect(result.noUsableEvidence).toBe(true);
    expect(result.qualification?.status).toBe("no-data");
    expect(result.scoreGrid).toBeUndefined();

    const goalOmission = result.omittedMarketFamilies?.find((entry) => entry.family === "Goals");
    expect(goalOmission).toBeDefined();
    expect(goalOmission?.status).toBe("insufficient_data");
    expect(goalOmission?.missingLambdas).toEqual(["homeGoals", "awayGoals"]);
    expect(goalOmission?.reason).toMatch(/form-derived goal λ requires/);
    expect(result.omittedMarketFamilies?.some((entry) => entry.family === "Corners")).toBe(true);
    expect(result.totalMarkets).toBe(0);
  });

  it("builds only the independently supported family and does not synthesize other lambdas", () => {
    const result = runEngineFromReal(fixture(), null, undefined, {
      stats: statsWithCorners(5.2, 4.1),
    });

    expect(result.lambdas["λ Home Corners"]).toBe(5.2);
    expect(result.lambdas["λ Away Corners"]).toBe(4.1);
    expect(result.lambdas["λ Home Goals"]).toBeNull();
    expect(result.lambdas["λ Home Interceptions"]).toBeNull();
    expect(result.lambdas["λ Home Dribbling"]).toBeNull();
    expect(result.markets.length).toBeGreaterThan(0);
    expect(result.markets.every((market) => market.family === "Corners")).toBe(true);
    expect(result.familyCounts).toEqual({ Corners: 26 });

    const goalOmission = result.omittedMarketFamilies?.find((entry) => entry.family === "Goals");
    expect(goalOmission?.reason).toMatch(/No reported home xG/);
    expect(result.omittedMarketFamilies?.some((entry) => entry.family === "Interceptions")).toBe(true);
    expect(result.omittedMarketFamilies?.some((entry) => entry.marketGroup === "Successful Dribbles")).toBe(true);
  });

  it("returns evidence-backed Rank-Only picks instead of a full-registry fallback when confidence gates reject all conventional markets", () => {
    const result = runEngineFromReal(fixture(), null, undefined, {
      stats: statsWithRatesButNoSamples(),
    });

    expect(result.totalMarkets).toBeGreaterThan(248);
    expect(result.registryFallback).toBe(false);
    expect(result.rankOnlyRanking).toBe(true);
    expect(result.top1).toHaveLength(0);
    expect(result.top10).toHaveLength(10);
    expect(result.top10.every((pick) => result.markets.some((market) => market.id === pick.id))).toBe(true);
    expect(result.top10.every((pick) => pick.rejected)).toBe(true);
    expect(result.top10.every((pick) => pick.inputEvidence?.status === "observed" || pick.inputEvidence?.status === "form-derived")).toBe(true);
    expect(result.top10.every((pick) => pick.qualification?.status === "rank-only")).toBe(true);
    expect(result.calibrationNotes).toContainEqual(expect.stringContaining("Rank-only evidence-backed ranking used"));
  });

  it("keeps goal markets for an upcoming Tier 1 match when xG and corners are missing but form goals are observed", () => {
    const fx = fixture();
    expect(fx.leagueSlug).toBe("eng.1");
    expect(fx.state).toBe("pre");

    const result = runEngineFromReal(fx, summaryWithForm());

    expect(result.deepStats?.homeXg).toBeNull();
    expect(result.deepStats?.awayXg).toBeNull();
    expect(result.lambdas["λ Home Goals"]).toBeCloseTo(1.35, 10);
    expect(result.lambdas["λ Away Goals"]).toBeCloseTo(1.3, 10);
    expect(result.lambdaStatuses?.["λ Home Goals"].status).toBe("form-derived");
    expect(result.lambdaStatuses?.["λ Away Goals"].status).toBe("form-derived");
    expect(result.lambdas["λ Home Corners"]).toBeNull();
    expect(result.lambdas["λ Away Corners"]).toBeNull();

    const goalMarkets = result.markets.filter((market) => market.family === "Goals");
    expect(goalMarkets.length).toBeGreaterThan(0);
    for (const name of [
      "Total Goals O/U 2.5",
      "Both Teams To Score",
      "Match Result: Home FC Win",
    ]) {
      expect(goalMarkets.some((market) => market.name === name), name).toBe(true);
    }
    expect(result.markets.filter((market) => market.family === "Corners")).toHaveLength(0);
    expect(result.scoreGrid).toBeDefined();

    const cornersOmission = result.omittedMarketFamilies?.find((entry) => entry.family === "Corners");
    expect(cornersOmission?.missingLambdas).toEqual(["homeCorners", "awayCorners"]);
  });
});
