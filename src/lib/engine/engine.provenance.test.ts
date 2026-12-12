import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeshProfile } from "./dataMesh";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import type { OracleStatsFetchResult } from "../data/oracleStatsService";
import { emptyCanonicalMatchStats } from "../data/types";

const meshProfiles = vi.hoisted(() => ({
  fetch: vi.fn(async (_team: string, _league: string, _beforeDate?: string): Promise<unknown> => null),
}));
const matchEnrichment = vi.hoisted(() => ({ fetch: vi.fn() }));
const oracleMocks = vi.hoisted(() => ({
  hasAvailableOracleSourceForField: vi.fn((_field: string, _match?: unknown) => false),
  fetch: vi.fn(),
  peek: vi.fn((_query?: unknown) => null as OracleStatsFetchResult | null),
  sourceReadiness: vi.fn(() => []),
  cacheKey: vi.fn(() => "test-cache-key"),
  prioritySnapshot: vi.fn(() => []),
}));

vi.mock("@/db", () => ({ db: {}, pool: {} }));
vi.mock("../data/matchEnrichment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/matchEnrichment")>();
  return { ...actual, fetchRealMatchEnrichment: matchEnrichment.fetch };
});
vi.mock("./dataMesh", () => ({ getCachedMeshProfile: meshProfiles.fetch }));
vi.mock("../data/oracleStatsService", () => ({
  fetchOracleStats: oracleMocks.fetch,
  peekOracleStats: oracleMocks.peek,
  hasAvailableOracleSourceForField: oracleMocks.hasAvailableOracleSourceForField,
  oracleSourceReadiness: oracleMocks.sourceReadiness,
  oracleStatsCacheKey: oracleMocks.cacheKey,
  oracleSourcePriority: oracleMocks.prioritySnapshot,
  oracleSourceCooldownSnapshot: vi.fn(() => ({})),
}));

import { getCachedMeshProfile } from "./dataMesh";
import { buildSourceQuality, runEngineFromRealWithProfiles } from "./engine";

const fixture = (): FixtureLite => {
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
    id: "profile-coverage-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-09-19T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Home FC"),
    away: team("away", "Away FC"),
    neutralSite: false,
  };
};

const distribution = (mean: number) => ({ mean, std: 0, n: 4 });
const noDistribution = { mean: null, std: null, n: 0 };

function profile(
  teamId: string,
  overrides: Partial<MeshProfile> = {},
): MeshProfile {
  return {
    teamId,
    samples: 4,
    shots: distribution(12),
    sot: distribution(4),
    corners: distribution(5),
    cards: distribution(1),
    fouls: distribution(10),
    offsides: distribution(1),
    saves: distribution(3),
    possession: distribution(50),
    passes: distribution(0), // observed zero still counts as covered data
    passAccuracy: distribution(80),
    crosses: distribution(15),
    longBalls: distribution(40),
    tackles: distribution(12),
    clearances: distribution(20),
    interceptions: distribution(7),
    blockedShots: distribution(2),
    providers: ["ESPN Boxscore"],
    providerCount: 1,
    fieldProviders: {
      shots: ["ESPN Boxscore"], sot: ["ESPN Boxscore"], corners: ["ESPN Boxscore"],
      cards: ["ESPN Boxscore"], fouls: ["ESPN Boxscore"], offsides: ["ESPN Boxscore"],
      saves: ["ESPN Boxscore"], possession: ["ESPN Boxscore"], passes: ["ESPN Boxscore"],
    },
    ...overrides,
  };
}

function tracedStats(fx: FixtureLite, source = "SportScore"): OracleStatsFetchResult {
  const stats = emptyCanonicalMatchStats({
    leagueSlug: fx.leagueSlug,
    eventId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    date: fx.date,
  });
  stats.home.xg = 1.2;
  stats.away.xg = 0.8;
  stats.metadata.source = source;
  stats.metadata.sources = [source];
  return {
    stats,
    cacheKey: `stats:${fx.leagueSlug}:${fx.id}`,
    attempts: [
      { source, status: "ok", fields: 2, reason: "merged" },
      { source: "TheSportsDB", status: "empty", fields: 0, reason: "empty-payload" },
    ],
    fieldSources: {
      home: { xg: source },
      away: { xg: source },
    },
    lifecycle: {},
    requested_fields: [],
    version: 2,
    initial_deadline_expired: false,
    from_cache: false,
  };
}

beforeEach(() => {
  meshProfiles.fetch.mockReset();
  matchEnrichment.fetch.mockReset();
  matchEnrichment.fetch.mockResolvedValue({ odds: null, xg: null, attempts: [] });
  oracleMocks.hasAvailableOracleSourceForField.mockReset().mockReturnValue(false);
  oracleMocks.fetch.mockReset();
  oracleMocks.peek.mockReset().mockReturnValue(null);
  oracleMocks.sourceReadiness.mockReset().mockReturnValue([]);
  oracleMocks.cacheKey.mockReset().mockReturnValue("test-cache-key");
  oracleMocks.prioritySnapshot.mockReset().mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runEngineFromRealWithProfiles — coverage-aware Oracle stats decision", () => {
  it("uses summary xG and complete profiles without an Oracle stats fetch when no missing-field source is available", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockReturnValue(false);
    const fetchTrace = oracleMocks.fetch;
    const sum = {
      __homeXg: 1.7,
      __awayXg: 0.8,
      __homeXgSource: "bzzoiro-match",
      __awayXgSource: "bzzoiro-match",
    } as never;

    const result = await runEngineFromRealWithProfiles(fixture(), sum);

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(result.deepStats?.homeXg).toBe(1.7);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.deepStats?.provenance).toMatchObject({
      homeXg: { source: "bzzoiro-match", basis: "reported-stat" },
      awayXg: { source: "bzzoiro-match", basis: "reported-stat" },
      homeSotAvg: { source: "ESPN Boxscore", samples: 4, basis: "profile-mean" },
    });
    expect(result.deepStats?.sources).toContainEqual({
      name: "ESPN Boxscore",
      trust: null,
      coverage: "home team profile, away team profile",
    });
  });

  it("does not borrow one side's xG source or the dominant stats source for an unattributed field", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockReturnValue(false);
    const trace = tracedStats(fixture(), "SportScore");
    delete trace.fieldSources.away.xg;
    oracleMocks.peek.mockReturnValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(result.deepStats?.provenance?.homeXg).toMatchObject({ source: "SportScore" });
    expect(result.deepStats?.provenance?.awayXg).toBeUndefined();
  });

  it("does not infer per-stat profile attribution from an aggregate provider list", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => ({
      ...profile(team),
      fieldProviders: {},
    }));
    oracleMocks.hasAvailableOracleSourceForField.mockReturnValue(false);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(result.deepStats?.homeSotAvg).toBe(4);
    expect(result.deepStats?.provenance?.homeSotAvg).toBeUndefined();
  });

  it("queries an available source for canonical-only lambda fields despite complete profiles and summary xG", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockImplementation((field) => field === "aerialBattlesWon");
    const trace = tracedStats(fixture(), "SportScore");
    trace.stats!.home.aerialBattlesWon = 8;
    trace.stats!.away.aerialBattlesWon = 6;
    trace.fieldSources.home.aerialBattlesWon = "SportScore";
    trace.fieldSources.away.aerialBattlesWon = "SportScore";
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(trace);
    const sum = { __homeXg: 1.4, __awayXg: 0.9 } as never;

    const result = await runEngineFromRealWithProfiles(fixture(), sum);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(result.lambdas["λ Total Aerial Duels Won"]).toBe(14);
    expect(result.deepStats?.sources).toContainEqual(expect.objectContaining({ name: "SportScore" }));
  });

  it("fetches an available xGA provider for deep stats even when profiles and summary xG are complete", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockImplementation((field) => field === "xga");
    oracleMocks.peek.mockReturnValue(null);
    const trace = tracedStats(fixture(), "Understat");
    trace.stats!.home.xga = 1.45;
    trace.stats!.away.xga = 0.82;
    trace.fieldSources.home.xga = "Understat";
    trace.fieldSources.away.xga = "Understat";
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), {
      __homeXg: 1.7,
      __awayXg: 0.9,
      __homeXgSource: "bzzoiro-match",
      __awayXgSource: "bzzoiro-match",
    } as never);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(result.deepStats?.homeXga).toBe(1.45);
    expect(result.deepStats?.awayXga).toBe(0.82);
    expect(result.deepStats?.provenance).toMatchObject({
      homeXga: { source: "Understat", basis: "reported-stat" },
      awayXga: { source: "Understat", basis: "reported-stat" },
    });
    expect(result.fieldSources).toMatchObject({
      home: { xga: "Understat" },
      away: { xga: "Understat" },
    });
  });

  it("fetches available API-Football xG even when profiles cover all secondary fields", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockImplementation((field) => field === "xg");
    const trace = tracedStats(fixture(), "API-Football");
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(fetchTrace).toHaveBeenCalledWith(expect.objectContaining({
      leagueSlug: "eng.1",
      eventId: "profile-coverage-1",
      state: "pre",
    }), {});
    expect(result.deepStats?.homeXg).toBe(1.2);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.fieldSources).toMatchObject({
      home: { xg: "API-Football" },
      away: { xg: "API-Football" },
    });
    expect(result.deepStats?.provenance).toMatchObject({
      homeXg: { source: "API-Football", basis: "reported-stat" },
      awayXg: { source: "API-Football", basis: "reported-stat" },
      homeSotAvg: { source: "ESPN Boxscore", samples: 4, basis: "profile-mean" },
      awayCornersAvg: { source: "ESPN Boxscore", samples: 4, basis: "profile-mean" },
    });
    expect(result.lambdas["λ Home Goals"]).toBe(1.2);
    expect(result.lambdas["λ Away Goals"]).toBe(0.8);
    expect(result.lambdas["P(Red Card)"]).toBeNull();
    expect(result.match.refereeName).toBe("Not reported by feed");
    expect(result.deepStats?.sources).toContainEqual({
      name: "API-Football",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("uses cached Oracle stats on the complete-profile fast path when no missing-field source is available", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockReturnValue(false);
    const trace = tracedStats(fixture(), "API-Football");
    oracleMocks.peek.mockReturnValue(trace);
    const fetchTrace = oracleMocks.fetch;

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(result.deepStats?.homeXg).toBe(1.2);
    expect(result.deepStats?.awayXg).toBe(0.8);
    expect(result.deepStats?.sources).toContainEqual({
      name: "API-Football",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("passes the caller's remaining route runway to the Oracle stats scheduler", async () => {
    const fx = fixture();
    meshProfiles.fetch.mockResolvedValue(null);
    const trace = tracedStats(fx, "API-Football");
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(trace);

    await runEngineFromRealWithProfiles(fx, null, undefined, "B", undefined, {
      statsDeadlineMs: 42_000,
    });

    expect(fetchTrace).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: fx.id }),
      { global_deadline_ms: 42_000 },
    );
  });

  it("fetches Oracle stats when a sampled profile has missing fields and carries only actual contributors", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team, {
      ...(team === "Home FC" ? { interceptions: noDistribution } : {}),
    }));
    const trace = tracedStats(fixture());
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(trace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(fetchTrace).toHaveBeenCalledWith(expect.objectContaining({
      leagueSlug: "eng.1",
      eventId: "profile-coverage-1",
    }), {});
    expect(result.deepStats?.sources).toContainEqual({
      name: "SportScore",
      trust: null,
      coverage: "home.xg, away.xg",
    });
    expect(result.deepStats?.sources.some((source) => source.name === "TheSportsDB")).toBe(false);
    expect(vi.mocked(getCachedMeshProfile)).toHaveBeenCalledTimes(2);
  });

  it("keeps cached field attribution even when the cache-hit trace has no attempts", async () => {
    meshProfiles.fetch.mockImplementation(async (team) => profile(team, {
      ...(team === "Home FC" ? { interceptions: noDistribution } : {}),
    }));
    const cachedTrace = tracedStats(fixture());
    cachedTrace.attempts = [];
    cachedTrace.from_cache = true;
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(cachedTrace);

    const result = await runEngineFromRealWithProfiles(fixture(), null);

    expect(fetchTrace).toHaveBeenCalledTimes(1);
    expect(cachedTrace.attempts).toEqual([]);
    expect(result.deepStats?.sources).toContainEqual({
      name: "SportScore",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("wires external xG and odds fallbacks into the standard real-engine path with provenance", async () => {
    const fx = fixture();
    meshProfiles.fetch.mockImplementation(async (team) => profile(team));
    oracleMocks.hasAvailableOracleSourceForField.mockReturnValue(false);
    oracleMocks.peek.mockReturnValue(null);
    const emptyStats = emptyCanonicalMatchStats({
      leagueSlug: fx.leagueSlug,
      eventId: fx.id,
      homeTeam: fx.home.name,
      awayTeam: fx.away.name,
      date: fx.date,
      state: fx.state,
    });
    const emptyTrace: OracleStatsFetchResult = {
      stats: emptyStats,
      cacheKey: `stats:${fx.leagueSlug}:${fx.id}`,
      attempts: [],
      fieldSources: { home: {}, away: {} },
      lifecycle: {},
      requested_fields: [],
      version: 2,
      initial_deadline_expired: false,
      from_cache: false,
    };
    const fetchTrace = oracleMocks.fetch.mockResolvedValue(emptyTrace);
    matchEnrichment.fetch.mockResolvedValue({
      odds: { homeML: 120, drawML: 230, awayML: 260, provider: "The Odds API" },
      xg: {
        data: { homeXG: 1.45, awayXG: 0.92 },
        source: "bzzoiro-team-avg",
        homeSamples: 4,
        awaySamples: 5,
        sourceAttempts: [{ source: "Bzzoiro", status: "used", detail: "rolling xG projection" }],
      },
      attempts: [
        { field: "xg", source: "Bzzoiro", status: "used", detail: "rolling xG projection" },
        { field: "odds", source: "The Odds API", status: "used", detail: "1X2 prices" },
      ],
    });

    const result = await runEngineFromRealWithProfiles(fx, null);

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(matchEnrichment.fetch).toHaveBeenCalledWith(fx, null, {
      needXg: true,
      needOdds: true,
      pointInTime: false,
    });
    expect(result.deepStats?.homeXg).toBe(1.45);
    expect(result.deepStats?.awayXg).toBe(0.92);
    expect(result.lambdaStatuses?.["λ Home Goals"]).toMatchObject({
      status: "form-derived",
      source: "bzzoiro-team-avg",
      samples: 4,
    });
    expect(result.deepStats?.sources).toContainEqual(expect.objectContaining({
      name: "The Odds API",
      coverage: "1X2 odds",
    }));
    expect(result.calibrationNotes.some((note) => note.includes("rolling xG projection"))).toBe(true);
  });

  it("excludes un-timestamped summary, odds, and live state in point-in-time runs", async () => {
    meshProfiles.fetch.mockResolvedValue(profile("historical", {
      interceptions: noDistribution,
    }));
    const liveFixture = {
      ...fixture(),
      state: "in" as const,
      statusDetail: "Half Time",
      odds: { homeML: 110, drawML: 220, awayML: 240, provider: "Current feed" },
      home: { ...fixture().home, score: "2", record: "W-W-W", form: "WWWWW" },
      away: { ...fixture().away, score: "1", record: "L-L-L", form: "LLLLL" },
    };
    const currentSummary = {
      odds: { homeML: 105, drawML: 215, awayML: 245, provider: "Current summary" },
      __homeXg: 2.1,
      __awayXg: 0.8,
    } as never;
    const fetchTrace = oracleMocks.fetch;

    const result = await runEngineFromRealWithProfiles(
      liveFixture,
      currentSummary,
      { homeShots: 10, awayShots: 4 },
      "B",
      "2020-09-15T00:00:00Z",
    );

    expect(fetchTrace).not.toHaveBeenCalled();
    expect(meshProfiles.fetch).toHaveBeenCalledWith(
      "Home FC",
      "eng.1",
      "2020-09-15T00:00:00Z",
      undefined,
    );
    expect(matchEnrichment.fetch).toHaveBeenCalledWith(
      expect.objectContaining({
        state: "pre",
        statusDetail: "Scheduled (point-in-time)",
        odds: null,
        home: expect.objectContaining({ score: null, record: null, form: null }),
        away: expect.objectContaining({ score: null, record: null, form: null }),
      }),
      null,
      { needXg: true, needOdds: true, pointInTime: true },
    );
    expect(result.deepStats?.homeXg).toBeNull();
    expect(result.deepStats?.awayXg).toBeNull();
    expect(result.deepStats?.marketHomeProb).toBeNull();
    expect(result.lambdas["λ Home Goals"]).toBeNull();
  });

  it("uses OpenFootball form as source provenance instead of assuming ESPN", () => {
    const makeForm = (teamName: string): TeamForm => ({
      teamId: teamName,
      teamName,
      source: "OpenFootball completed league results",
      games: [
        { date: "2026-09-12", opponent: "One", opponentLogo: null, result: "W", scoreFor: 2, scoreAgainst: 0, atVs: "vs", competition: "Premier League" },
        { date: "2026-09-13", opponent: "Two", opponentLogo: null, result: "D", scoreFor: 1, scoreAgainst: 1, atVs: "@", competition: "Premier League" },
        { date: "2026-09-14", opponent: "Three", opponentLogo: null, result: "L", scoreFor: 0, scoreAgainst: 1, atVs: "vs", competition: "Premier League" },
      ],
      gfAvg: 1,
      gaAvg: 2 / 3,
      points: 4,
    });
    const summary: MatchSummary = {
      odds: null,
      homeForm: makeForm("Home FC"),
      awayForm: makeForm("Away FC"),
      h2h: [],
      homeLineup: [],
      awayLineup: [],
      lineupAvailable: false,
      homeFormation: null,
      awayFormation: null,
      venue: null,
      boxscore: null,
    };

    const sourceQuality = buildSourceQuality(summary, null);

    expect(sourceQuality.primarySource).toBe("OpenFootball completed league results");
    expect(sourceQuality.contributingSources).toEqual(["OpenFootball completed league results"]);
    expect(sourceQuality.contributingSources).not.toContain("ESPN");
  });
});
