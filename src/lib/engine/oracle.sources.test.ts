import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "../espn";
import { emptyCanonicalMatchStats, type MatchStatsQuery } from "../data/types";
import type { EnrichmentOutcome, ExternalMatchData } from "./oracle";

const mocks = vi.hoisted(() => ({
  fetchOracleStats: vi.fn(),
  oracleStatsCacheKey: vi.fn(() => "stats-cache-key"),
  oracleSourcePriority: vi.fn(() => [
    "FotMob", "TheSportsDB", "Bzzoiro", "SofaScoreExtra", "SportScore",
    "FootballStandings", "ClubElo", "Open-Meteo", "ASA Public", "MoviOdds",
    "Oddsmagnet", "OddsBench", "livescoreFootball", "FootballVideos", "StrikerAPI",
    "PitchAPI", "PlayerElo", "KickoffAPI", "FootballLeagues", "FootyStats", "Lumify",
    "FDB4", "FootballMashape", "Transfermarkt", "API-Football", "OpenFootAPI",
    "Highlightly", "Understat", "FBref", "OpenLigaDB", "datafc", "StatsBomb",
    "worldcup2026", "GitHubDatasets",
  ]),
  getStandings: vi.fn(),
  fetchRealMatchEnrichment: vi.fn(),
}));

vi.mock("../data/oracleStatsService", () => ({
  fetchOracleStats: mocks.fetchOracleStats,
  oracleStatsCacheKey: mocks.oracleStatsCacheKey,
  oracleSourcePriority: mocks.oracleSourcePriority,
}));
vi.mock("../footballData", () => ({ getStandings: mocks.getStandings }));
vi.mock("../data/matchEnrichment", () => ({
  fetchRealMatchEnrichment: mocks.fetchRealMatchEnrichment,
}));
vi.mock("../data/marketWing", () => ({
  fetchMarketWingOdds: async () => ({
    quotes: [],
    bettingSplits: [],
    attempts: [
      { source: "Oddsmagnet", status: "skipped", detail: "test fixture" },
      { source: "MoviOdds", status: "skipped", detail: "test fixture" },
    ],
  }),
}));

import {
  clearEnrichmentCache,
  runOracle,
  runOracleAllModesWithStandings,
  runOracleWithStandings,
  toLambdaSet,
} from "./oracle";

const BLOCK_CONTEXT_SOURCES = [
  "ESPN", "StatsBomb", "SportScore", "OpenLigaDB", "PremierLeagueOfficial",
  "LaLigaOfficial", "SerieAOfficial", "TheSportsDB", "ApiFootball", "FBref",
  "FootyStats", "WhoScored",
].join(",");

function fixture(id = "oracle-sources-test"): FixtureLite {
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
    id,
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2099-12-12T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Arsenal"),
    away: team("away", "Chelsea"),
    neutralSite: false,
  };
}

const query: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:oracle-sources-test",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2099-12-12",
  state: "pre",
};

function emptyStatsTrace() {
  return {
    stats: null,
    cacheKey: "stats-cache-key",
    attempts: [{ source: "API-Football", status: "empty", fields: 0 }],
    fieldSources: { home: {}, away: {} },
  };
}

function emptyContextData(): ExternalMatchData {
  return {
    formHome: null,
    formAway: null,
    h2h: null,
    homeXG: null,
    awayXG: null,
    homeAvgGoalsLast5: null,
    awayAvgGoalsLast5: null,
    leagueTablePositionHome: null,
    leagueTablePositionAway: null,
    injuriesHome: null,
    injuriesAway: null,
    oddsMovement: null,
    homeFormation: null,
    awayFormation: null,
  };
}

beforeEach(() => {
  clearEnrichmentCache();
  vi.stubEnv("ORACLE_BLOCK_SOURCES", BLOCK_CONTEXT_SOURCES);
  mocks.fetchOracleStats.mockReset();
  mocks.oracleStatsCacheKey.mockReturnValue("stats-cache-key");
  mocks.oracleSourcePriority.mockReturnValue([
    "FotMob", "TheSportsDB", "Bzzoiro", "SofaScoreExtra", "SportScore",
    "FootballStandings", "ClubElo", "Open-Meteo", "ASA Public", "MoviOdds",
    "Oddsmagnet", "OddsBench", "livescoreFootball", "FootballVideos", "StrikerAPI",
    "PitchAPI", "PlayerElo", "KickoffAPI", "FootballLeagues", "FootyStats", "Lumify",
    "FDB4", "FootballMashape", "Transfermarkt", "API-Football", "OpenFootAPI",
    "Highlightly", "Understat", "FBref", "OpenLigaDB", "datafc", "StatsBomb",
    "worldcup2026", "GitHubDatasets",
  ]);
  mocks.getStandings.mockResolvedValue([]);
  mocks.fetchRealMatchEnrichment.mockResolvedValue({ odds: null, marketPrices: [], attempts: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearEnrichmentCache();
});

describe("Oracle independent source meshes", () => {
  it("continues to canonical partial stats when the context mesh is empty and leaves xG unavailable", async () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.corners = 6;
    stats.away.corners = 4;
    stats.home.goals = 2;
    stats.away.goals = 1;
    stats.home.goalsConceded = 1;
    stats.away.goalsConceded = 2;
    stats.home.yellowCards = 2;
    stats.away.yellowCards = 1;
    stats.home.xg = null;
    stats.away.xg = null;
    stats.metadata.source = "FBref";
    stats.metadata.sources = ["FBref"];
    mocks.fetchOracleStats.mockResolvedValue({
      stats,
      cacheKey: "stats-cache-key",
      attempts: [{ source: "FBref", status: "ok", fields: 2, reason: "merged" }],
      fieldSources: {
        home: { corners: "SportScore" },
        away: { corners: "FBref" },
      },
    });

    const result = await runOracleWithStandings(fixture());

    expect(mocks.fetchOracleStats).toHaveBeenCalledOnce();
    expect(result).not.toBeNull();
    expect(result?.deepStats?.homeXg).toBeNull();
    expect(result?.deepStats?.awayXg).toBeNull();
    expect(result?.deepStats?.homeGfAvg).toBeNull();
    expect(result?.deepStats?.awayGfAvg).toBeNull();
    expect(result?.deepStats?.homeGaAvg).toBeNull();
    expect(result?.deepStats?.awayGaAvg).toBeNull();
    expect(result?.deepStats?.homeCornersAvg).toBeNull();
    expect(result?.deepStats?.awayCornersAvg).toBeNull();
    expect(result?.deepStats?.homeCardsAvg).toBeNull();
    expect(result?.deepStats?.awayCardsAvg).toBeNull();
    expect(result?.deepStats?.provenance?.homeCornersAvg).toBeUndefined();
    // Raw event counts are not per-game expectations; these families use the
    // clearly labeled league model baseline instead.
    expect(result?.lambdas["λ Home Corners"]).toBeCloseTo(5.304, 3);
    expect(result?.lambdas["λ Away Corners"]).toBeCloseTo(4.896, 3);
    expect(result?.lambdas["λ Home Cards"]).toBeCloseTo(1.75, 3);
    expect(result?.lambdas["λ Away Cards"]).toBeCloseTo(1.75, 3);
    expect(result?.fieldSources).toEqual({
      home: { corners: "SportScore" },
      away: { corners: "FBref" },
    });
    expect(result?.calibrationNotes).toContainEqual(expect.stringContaining("league prior only (no team-specific goal evidence)"));
    expect(result?.calibrationNotes).toContainEqual(expect.stringContaining("LOW CONFIDENCE / RANKING ONLY"));
    expect(result?.lowConfidence).toBe(true);
    expect(result?.match.dataCompletenessScore).toBeLessThanOrEqual(59);
    expect(result?.match.fallbackMode).toBe(true);
  });

  it("uses explicit per-game averages without promoting raw counts", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.avgCornersPerGame = 3.5;
    stats.away.avgCornersPerGame = 4.25;
    stats.home.corners = 6;
    stats.away.corners = 8;
    stats.home.avgCardsPerGame = 1.2;
    stats.away.avgCardsPerGame = 2.1;
    stats.home.yellowCards = 3;
    stats.away.yellowCards = 4;

    const result = runOracle(fixture("canonical-averages"), undefined, null, stats, {
      statsFieldSources: {
        home: { avgCornersPerGame: "FBref", corners: "SportScore", avgCardsPerGame: "FBref", yellowCards: "SportScore" },
        away: { avgCornersPerGame: "FBref", corners: "SportScore", avgCardsPerGame: "FBref", yellowCards: "SportScore" },
      },
    });

    expect(result.deepStats?.homeCornersAvg).toBe(3.5);
    expect(result.deepStats?.awayCornersAvg).toBe(4.25);
    expect(result.deepStats?.homeCardsAvg).toBe(1.2);
    expect(result.deepStats?.awayCardsAvg).toBe(2.1);
    expect(result.deepStats?.provenance).toMatchObject({
      homeCornersAvg: { source: "FBref", basis: "team-average" },
      awayCornersAvg: { source: "FBref", basis: "team-average" },
      homeCardsAvg: { source: "FBref", basis: "team-average" },
      awayCardsAvg: { source: "FBref", basis: "team-average" },
    });
  });

  it("keeps raw corner/card counts out of selector lambdas but accepts explicit averages", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.corners = 8;
    stats.away.corners = 5;
    stats.home.yellowCards = 3;
    stats.away.yellowCards = 2;

    const rawCountsOnly = toLambdaSet(stats, 1.4, 0.9);
    expect(rawCountsOnly.homeCorners).toBeNull();
    expect(rawCountsOnly.awayCorners).toBeNull();
    expect(rawCountsOnly.homeCards).toBeNull();
    expect(rawCountsOnly.awayCards).toBeNull();
    expect(rawCountsOnly.homeGoals).toBe(1.4);
    expect(rawCountsOnly.awayGoals).toBe(0.9);

    stats.home.avgCornersPerGame = 5.25;
    stats.away.avgCornersPerGame = 4.1;
    stats.home.avgCardsPerGame = 1.6;
    stats.away.avgCardsPerGame = 2.2;
    const explicitAverages = toLambdaSet(stats, 1.4, 0.9);
    expect(explicitAverages.homeCorners).toBe(5.25);
    expect(explicitAverages.awayCorners).toBe(4.1);
    expect(explicitAverages.homeCards).toBe(1.6);
    expect(explicitAverages.awayCards).toBe(2.2);
  });

  it("only surfaces de-vigged bookmaker probabilities for a complete real quote set", () => {
    const noQuote = runOracle(fixture("no-odds"), undefined, null, null);
    expect(noQuote.deepStats?.marketHomeProb).toBeNull();
    expect(noQuote.deepStats?.marketDrawProb).toBeNull();
    expect(noQuote.deepStats?.marketAwayProb).toBeNull();
    expect(noQuote.deepStats?.marketOddsSource).toBeNull();

    const quotedFixture = {
      ...fixture("with-odds"),
      odds: { homeML: 150, drawML: 300, awayML: 200, provider: "The Odds API" },
    };
    const quoted = runOracle(quotedFixture, undefined, null, null);

    expect(quoted.deepStats?.marketHomeProb).toBe(41);
    expect(quoted.deepStats?.marketDrawProb).toBe(25);
    expect(quoted.deepStats?.marketAwayProb).toBe(34);
    expect(quoted.deepStats?.marketOddsSource).toBe("The Odds API");
    expect(quoted.calibrationNotes).toContainEqual(expect.stringContaining("De-vigged bookmaker 1X2 probabilities from The Odds API"));
  });

  it("still tries canonical stats when every legacy context provider rejects", async () => {
    vi.stubEnv("ORACLE_BLOCK_SOURCES", "");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const stats = emptyCanonicalMatchStats(query);
    stats.home.corners = 5;
    stats.away.corners = 3;
    mocks.fetchOracleStats.mockResolvedValue({
      stats,
      cacheKey: "stats-cache-key",
      attempts: [{ source: "SportScore", status: "ok", fields: 2 }],
      fieldSources: {
        home: { corners: "SportScore" },
        away: { corners: "SportScore" },
      },
    });

    const result = await runOracleWithStandings(fixture("context-failure"));

    expect(mocks.fetchOracleStats).toHaveBeenCalledOnce();
    expect(result).not.toBeNull();
    expect(result?.deepStats?.homeXg).toBeNull();
    expect(result?.deepStats?.homeCornersAvg).toBeNull();
  });

  it("shares one canonical stats result across all ranking modes when context is empty", async () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.xg = 1.55;
    stats.away.xg = 1.1;
    stats.metadata.sources = ["Understat"];
    mocks.fetchOracleStats.mockResolvedValue({
      stats,
      cacheKey: "stats-cache-key",
      attempts: [{ source: "Understat", status: "ok", fields: 2 }],
      fieldSources: {
        home: { xg: "Understat" },
        away: { xg: "Understat" },
      },
    });

    const results = await runOracleAllModesWithStandings(fixture("all-modes-stats-only"));

    expect(mocks.fetchOracleStats).toHaveBeenCalledOnce();
    expect(results.size).toBe(4);
    for (const result of results.values()) {
      expect(result.deepStats?.homeXg).toBe(1.55);
      expect(result.deepStats?.awayXg).toBe(1.1);
      expect(result.lowConfidence).toBe(true);
      expect(result.fieldSources).toMatchObject({
        home: { xg: "Understat" },
        away: { xg: "Understat" },
      });
    }
  });

  it("returns no prediction when both context and canonical stats meshes are empty", async () => {
    mocks.fetchOracleStats.mockResolvedValue(emptyStatsTrace());

    const single = await runOracleWithStandings(fixture("empty-single"));
    const allModes = await runOracleAllModesWithStandings(fixture("empty-all-modes"));

    expect(single).toBeNull();
    expect(allModes.size).toBe(0);
    expect(mocks.fetchOracleStats).toHaveBeenCalledTimes(2);
  });

  it("preserves context and canonical field provenance separately, without treating goals-conceded as xGA", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.xga = null;
    stats.away.xga = null;
    stats.home.goals = 2;
    stats.home.goalsConceded = 2;
    stats.away.goalsConceded = 1;
    stats.home.corners = 5;
    stats.metadata.sources = ["FBref"];
    const enrichment: EnrichmentOutcome = {
      cacheKey: "context-cache-key",
      data: {
        ...emptyContextData(),
        homeXG: 1.35,
        homeAvgGoalsLast5: 1.4,
      },
      primarySource: "SportScore",
      fieldSources: {
        homeXG: "SportScore",
        homeAvgGoalsLast5: "ESPN",
      },
      attempts: [{ source: "SportScore", status: "ok", ms: 1, fields: ["homeXG"] }],
    };

    const result = runOracle(fixture("partial-context"), undefined, enrichment, stats, {
      statsFieldSources: {
        home: { goalsConceded: "FBref", corners: "SportScore" },
        away: { goalsConceded: "FBref" },
      },
    });

    expect(result.deepStats?.homeXg).toBe(1.35);
    expect(result.deepStats?.awayXg).toBeNull();
    expect(result.deepStats?.homeXga).toBeNull();
    expect(result.deepStats?.homeGfAvg).toBe(1.4);
    expect(result.deepStats?.homeGaAvg).toBeNull();
    expect(result.deepStats?.provenance?.homeXg).toMatchObject({ source: "SportScore" });
    expect(result.deepStats?.provenance?.homeGfAvg).toMatchObject({
      source: "ESPN",
      basis: "team-form",
    });
    expect(result.deepStats?.provenance?.homeGaAvg).toBeUndefined();
    expect(result.contextFieldSources).toMatchObject({
      homeXG: "SportScore",
      homeAvgGoalsLast5: "ESPN",
    });
  });
});
