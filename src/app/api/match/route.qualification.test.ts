import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite, MatchSummary, TeamForm } from "@/lib/espn";
import { emptyCanonicalMatchStats, STAT_FIELDS, type CanonicalMatchStats, type MatchStatsQuery, type StatField, type TeamStats } from "@/lib/data/types";
import type { CanonicalFixtureFieldStates } from "@/lib/data/oracleContract";
import type { OracleStatsFetchResult } from "@/lib/data/oracleStatsService";
import type { StatsFieldSources } from "@/lib/data/aggregator";
import type { RankingMode } from "@/lib/engine/selector";
import { runEngineFromReal } from "@/lib/engine/engine";

const routeMocks = vi.hoisted(() => ({
  runEngineFromRealWithProfiles: vi.fn(),
  evaluateFinishedMatch: vi.fn(),
  fetchSummary: vi.fn(async () => null as MatchSummary | null),
  loadOpenFootballRecentForm: vi.fn(async (_fixture: unknown, summary: unknown) => summary),
  searchFixture: vi.fn(async () => null),
  getMultiBookOdds: vi.fn(async () => null),
  findValueBets: vi.fn(() => [{
    marker: "mock-value-bet",
    market: { id: "MOCK_VALUE", name: "Mock value market", selection: "Over 2.5" },
    oracleProbability: 0.82,
    bookDecimalOdds: 2.1,
    valueEdge: 0.12,
    kellyStake: 0.05,
  }]),
  evaluateLeg: vi.fn(),
  simulateMatch: vi.fn(() => ({
    markets: { homeWin: 0.48, draw: 0.26, awayWin: 0.26 },
    topScorelines: [{ score: "1-0", probability: 0.12 }],
  })),
  dbInsert: vi.fn(),
  dbTransaction: vi.fn(),
  persistedWrites: [] as Array<{ table: string; rowCount: number }>,
}));

vi.mock("@/db", () => ({
  db: {
    insert: routeMocks.dbInsert,
    transaction: routeMocks.dbTransaction,
  },
  pool: {},
}));

vi.mock("@/db/schema", () => ({
  predictions: { table: "predictions" },
  performanceLog: { table: "performanceLog" },
  valueBetLog: { table: "valueBetLog" },
  errorLog: { table: "errorLog" },
}));

vi.mock("@/lib/engine", () => ({
  runEngineFromRealWithProfiles: routeMocks.runEngineFromRealWithProfiles,
  evaluateFinishedMatch: routeMocks.evaluateFinishedMatch,
}));

vi.mock("@/lib/espn", () => ({ fetchSummary: routeMocks.fetchSummary }));
vi.mock("@/lib/engine/openFootballForm", () => ({
  loadOpenFootballRecentForm: routeMocks.loadOpenFootballRecentForm,
}));
vi.mock("@/lib/apiFootball", () => ({
  searchFixture: routeMocks.searchFixture,
  getMultiBookOdds: routeMocks.getMultiBookOdds,
}));
vi.mock("@/lib/engine/value", () => ({ findValueBets: routeMocks.findValueBets }));
vi.mock("@/lib/settlement/evaluate", () => ({ evaluateLeg: routeMocks.evaluateLeg }));
vi.mock("@/lib/data/monteCarlo", () => ({ simulateMatch: routeMocks.simulateMatch }));
vi.mock("@/lib/monitoring", () => ({
  withMonitoring: (_source: string, handler: (request: Request) => Promise<Response>) => handler,
}));

const { POST } = await import("./route");

const MATCH_DATE = "2026-12-06";
const POSITIVE_FIXTURE_ID = "mock-arsenal-chelsea-positive";
const statsQuery: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "mock-arsenal-chelsea",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: MATCH_DATE,
};

const EMPTY_TEAM: TeamStats = {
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

function mockStats(): CanonicalMatchStats {
  const team = (xg: number, corners: number, shots: number): TeamStats => ({
    ...EMPTY_TEAM,
    goals: 1.3,
    xg,
    xga: 1.1,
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
  const result = emptyCanonicalMatchStats(statsQuery);
  result.home = team(1.5, 5.4, 13);
  result.away = team(1.2, 4.6, 11);
  result.metadata.source = "test-observation";
  result.metadata.fetchedAt = `${MATCH_DATE}T12:00:00Z`;
  return result;
}

function mockPositiveStatsTrace(fixtureId: string): OracleStatsFetchResult {
  const stats = mockStats();
  stats.metadata.source = "PythonScraper";
  const providerFor = (field: StatField): string =>
    field === "xg" || field === "xga"
      ? "PythonScraper"
      : field === "shotsOnTarget"
        ? "local_dataset"
        : "StatsBomb";
  const sideSources = Object.fromEntries(
    STAT_FIELDS.map((field) => [field, providerFor(field)]),
  ) as Partial<Record<StatField, string>>;
  const fieldSources: StatsFieldSources = {
    home: { ...sideSources },
    away: { ...sideSources },
  };
  const observation = (
    metric: "team_xG" | "team_xGA",
    value: number,
    orientation: "home" | "away",
  ) => ({
    metric,
    value,
    unit: "goals",
    measurement_basis: "season_average",
    subject: {
      entity_type: "team",
      canonical_team_id: orientation === "home" ? "arsenal" : "chelsea",
      canonical_competition_id: "eng.1",
      canonical_event_id: fixtureId,
      home_away_orientation: orientation,
    },
    provenance: {
      source_name: "PythonScraper",
      timestamp: `${MATCH_DATE}T12:00:00Z`,
      as_of_date: MATCH_DATE,
      measurement_basis: "season_average",
      sample_size: 100,
      fetch_method: "python_scraper",
    },
  });
  const lifecycle = {
    team_xG: {
      metric: "team_xG",
      status: "observed",
      observations: [
        observation("team_xG", 1.5, "home"),
        observation("team_xG", 1.2, "away"),
      ],
      failures: [],
      pending_source_names: [],
    },
    team_xGA: {
      metric: "team_xGA",
      status: "observed",
      observations: [
        observation("team_xGA", 1.1, "home"),
        observation("team_xGA", 1.1, "away"),
      ],
      failures: [],
      pending_source_names: [],
    },
  } as unknown as CanonicalFixtureFieldStates;

  return {
    stats,
    cacheKey: `mock-positive-${fixtureId}`,
    attempts: [],
    fieldSources,
    lifecycle,
    requested_fields: ["team_xG", "team_xGA"],
    version: 2,
    initial_deadline_expired: false,
    from_cache: false,
  };
}

function mockForm(teamId: string, teamName: string, gfAvg: number, gaAvg: number): TeamForm {
  return {
    teamId,
    teamName,
    source: "OpenFootball",
    gfAvg,
    gaAvg,
    points: 180,
    games: Array.from({ length: 100 }, (_, index) => ({
      date: `2026-08-${String((index % 28) + 1).padStart(2, "0")}`,
      opponent: "Mock Opponent",
      opponentLogo: null,
      result: "W",
      scoreFor: gfAvg,
      scoreAgainst: gaAvg,
      atVs: "vs",
      competition: "Premier League",
    })),
  };
}

function mockPositiveSummary(): MatchSummary {
  return {
    odds: {
      provider: "Mock Sportsbook",
      overUnder: 2.5,
      homeML: 145,
      drawML: 225,
      awayML: 205,
    },
    homeForm: mockForm("home-arsenal", "Arsenal", 1.7, 1.0),
    awayForm: mockForm("away-chelsea", "Chelsea", 1.5, 1.1),
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: "Emirates Stadium",
    boxscore: null,
  };
}

function mockFixture(
  state: "pre" | "post" = "pre",
  id = "mock-arsenal-chelsea",
): FixtureLite {
  const team = (side: "home" | "away", name: string, abbrev: string, score: string | null) => ({
    id: `${side}-${name.toLowerCase()}`,
    name,
    shortName: name,
    abbrev,
    logo: null,
    color: null,
    score,
    homeAway: side,
  });
  return {
    id,
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: `${MATCH_DATE}T15:00:00Z`,
    state,
    statusDetail: state === "post" ? "Final" : "Scheduled",
    venue: null,
    home: team("home", "Arsenal", "ARS", state === "post" ? "2" : null),
    away: team("away", "Chelsea", "CHE", state === "post" ? "1" : null),
    neutralSite: false,
  };
}

function pickerResponse(): Response {
  return Response.json({
    pickcenter: [{
      provider: { name: "Mock Sportsbook" },
      overUnder: 2.5,
      moneyline: {
        home: { close: { odds: 145 } },
        draw: { close: { odds: 225 } },
        away: { close: { odds: 205 } },
      },
      total: {
        over: { close: { odds: -110 } },
        under: { close: { odds: -110 } },
      },
    }],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  routeMocks.persistedWrites.length = 0;
  routeMocks.fetchSummary.mockResolvedValue(null);
  routeMocks.loadOpenFootballRecentForm.mockImplementation(async (_fixture, summary) => summary);
  routeMocks.dbTransaction.mockImplementation(async () => undefined);
  routeMocks.runEngineFromRealWithProfiles.mockImplementation(async (
    fixture: FixtureLite,
    summary: MatchSummary | null,
    _liveStats: Record<string, number> | null,
    rankingMode: RankingMode,
  ) => runEngineFromReal(
    fixture,
    summary,
    undefined,
    { rankingMode, stats: mockStats() },
    fixture.id === POSITIVE_FIXTURE_ID ? mockPositiveStatsTrace(fixture.id) : undefined,
  ));
  vi.stubGlobal("fetch", vi.fn(async () => pickerResponse()));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/match?ranking=all — server qualification gates", () => {
  it("returns all four actual engine Top-10 arrays and blocks prediction/value-bet persistence", async () => {
    const fixture = mockFixture();
    const request = new Request("http://localhost:3000/api/match?ranking=all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    });

    const response = await POST(request);
    const body = await response.json() as {
      bookOdds: { provider?: string } | null;
      rankings: Record<RankingMode, {
        prediction: Awaited<ReturnType<typeof runEngineFromReal>> & {
          top10Criteria?: { dataQuality?: string | null };
        };
        valueBets: unknown[];
      }>;
    };
    const modes: RankingMode[] = ["A", "B", "C", "D"];
    const sequences = Object.fromEntries(modes.map((mode) => [
      mode,
      body.rankings[mode].prediction.top10.map((pick) => pick.id),
    ])) as Record<RankingMode, string[]>;
    const pairwiseDivergence = modes.flatMap((mode, index) =>
      modes.slice(index + 1)
        .filter((other) => sequences[mode].join("|") !== sequences[other].join("|"))
        .map((other) => `${mode}≠${other}`),
    );
    const distinctTop10Sequences = new Set(modes.map((mode) => sequences[mode].join("|"))).size;
    const sideBySideTop10 = Array.from({ length: 10 }, (_, index) => {
      const marketFor = (mode: RankingMode) => {
        const pick = body.rankings[mode].prediction.top10[index];
        return pick ? `${pick.id}: ${pick.name} — ${pick.selection}` : null;
      };
      return {
        rank: index + 1,
        A: marketFor("A"),
        B: marketFor("B"),
        C: marketFor("C"),
        D: marketFor("D"),
      };
    });
    const modeFlags = Object.fromEntries(modes.map((mode) => {
      const prediction = body.rankings[mode].prediction;
      return [mode, {
        rankOnlyRanking: prediction.rankOnlyRanking,
        registryFallback: prediction.registryFallback,
        noUsableEvidence: prediction.noUsableEvidence,
        qualificationStatus: prediction.qualification?.status,
        advancedMetrics: `${prediction.qualification?.advancedMetrics.observedCount}/3; ${prediction.qualification?.advancedMetrics.required} required`,
        allTop10Rejected: prediction.top10.every((pick) => pick.rejected),
        allTop10EvidenceBacked: prediction.top10.every((pick) => pick.inputEvidence?.status === "observed" || pick.inputEvidence?.status === "form-derived"),
        allTop10RankOnly: prediction.top10.every((pick) => pick.qualification?.status === "rank-only"),
        valueBetCount: body.rankings[mode].valueBets.length,
      }];
    }));
    const proof = {
      bookOdds: body.bookOdds,
      distinctTop10Sequences,
      pairwiseDivergence,
      sideBySideTop10,
      modeFlags,
    };

    expect(response.status).toBe(200);
    expect(body.bookOdds?.provider).toBe("Mock Sportsbook");
    expect(Object.keys(body.rankings).sort()).toEqual(modes.slice().sort());
    for (const mode of modes) {
      const prediction = body.rankings[mode].prediction;
      expect(prediction.top10).toHaveLength(10);
      expect(prediction.rankOnlyRanking).toBe(true);
      expect(prediction.registryFallback).toBe(false);
      expect(prediction.noUsableEvidence).toBe(false);
      expect(prediction.qualification?.status).toBe("rank-only");
      expect(prediction.qualification?.advancedMetrics).toMatchObject({
        required: 2,
        observedCount: 0,
        qualifies: false,
      });
      expect(prediction.top1).toHaveLength(0);
      expect(prediction.top10.every((pick) => pick.rejected)).toBe(true);
      expect(prediction.top10.every((pick) => pick.qualification?.status === "rank-only")).toBe(true);
      expect(prediction.top10.every((pick) => pick.inputEvidence?.status === "observed" || pick.inputEvidence?.status === "form-derived")).toBe(true);
      for (const pick of prediction.top10) {
        const original = prediction.markets.find((market) => market.id === pick.id);
        expect(original).toBeDefined();
        expect(pick.rejected).toBe(original?.rejected);
        expect(pick.rejectReason).toBe(original?.rejectReason);
      }
      expect(body.rankings[mode].valueBets).toEqual([]);
    }
    expect(distinctTop10Sequences).toBe(4);
    expect(pairwiseDivergence).toHaveLength(6);
    expect(routeMocks.findValueBets).not.toHaveBeenCalled();
    expect(routeMocks.dbTransaction).not.toHaveBeenCalled();
    expect(routeMocks.dbInsert).not.toHaveBeenCalled();
    console.log(`RANKING_ALL_HANDLER_PROOF=${JSON.stringify(proof, null, 2)}`);
  });

  it("promotes the primary Top-1 only when 2/3 live/Python-scraper metrics qualify and persists value bets", async () => {
    const fixture = mockFixture("pre", POSITIVE_FIXTURE_ID);
    routeMocks.fetchSummary.mockResolvedValue(mockPositiveSummary());

    type MockTransaction = {
      insert: (table: { table?: string }) => {
        values: (rows: unknown) => { onConflictDoNothing: () => Promise<void> };
      };
    };
    routeMocks.dbTransaction.mockImplementation(async (
      work: (tx: MockTransaction) => Promise<void>,
    ) => {
      await work({
        insert: (table) => ({
          values: (rows) => {
            routeMocks.persistedWrites.push({
              table: table.table ?? "unknown",
              rowCount: Array.isArray(rows) ? rows.length : 1,
            });
            return { onConflictDoNothing: async () => undefined };
          },
        }),
      });
    });

    const response = await POST(new Request("http://localhost:3000/api/match?ranking=all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));
    const body = await response.json() as {
      bookOdds: { provider?: string } | null;
      rankings: Record<RankingMode, {
        prediction: Awaited<ReturnType<typeof runEngineFromReal>> & {
          top10Criteria?: { dataQuality?: string | null; available?: boolean };
        };
        valueBets: unknown[];
      }>;
    };
    const prediction = body.rankings.B.prediction;
    const primaryTop1 = prediction.top1[0];
    const metrics = prediction.qualification?.advancedMetrics.metrics ?? [];
    const lifecycleProvenance = (["team_xG", "team_xGA"] as const).map((metric) => {
      const state = prediction.statsFieldLifecycle?.[metric];
      return {
        metric,
        status: state?.status ?? "missing",
        observations: state?.status === "observed"
          ? state.observations.map((observation) => ({
              source_name: observation.provenance.source_name,
              fetch_method: observation.provenance.fetch_method ?? null,
            }))
          : [],
      };
    });
    const valueBetRows = routeMocks.persistedWrites
      .filter((write) => write.table === "valueBetLog")
      .reduce((total, write) => total + write.rowCount, 0);
    const predictionRows = routeMocks.persistedWrites
      .filter((write) => write.table === "predictions")
      .reduce((total, write) => total + write.rowCount, 0);
    const proof = {
      request: "POST /api/match?ranking=all",
      bookOddsProvider: body.bookOdds?.provider,
      modeB: {
        rankOnlyRanking: prediction.rankOnlyRanking,
        registryFallback: prediction.registryFallback,
        noUsableEvidence: prediction.noUsableEvidence,
        qualificationStatus: prediction.qualification?.status,
        advancedMetrics: {
          observedCount: prediction.qualification?.advancedMetrics.observedCount,
          required: prediction.qualification?.advancedMetrics.required,
          qualifies: prediction.qualification?.advancedMetrics.qualifies,
          metrics: metrics.map(({ metric, status, sources }) => ({ metric, status, sources })),
        },
        lifecycleProvenance,
        localOnlyShotsOnTargetSources: {
          home: prediction.deepStats?.provenance?.homeSotAvg?.source,
          away: prediction.deepStats?.provenance?.awaySotAvg?.source,
        },
        top10Criteria: {
          dataQuality: prediction.top10Criteria?.dataQuality,
          available: prediction.top10Criteria?.available,
        },
        primaryTop1: primaryTop1 ? {
          name: primaryTop1.name,
          selection: primaryTop1.selection,
          qualification: primaryTop1.qualification?.status,
        } : null,
        valueBetCount: body.rankings.B.valueBets.length,
        valueBetLookupCalls: routeMocks.findValueBets.mock.calls.length,
        persistence: {
          transactionCalls: routeMocks.dbTransaction.mock.calls.length,
          valueBetRows,
          predictionRows,
        },
        top10: prediction.top10.map((pick, index) => ({
          rank: index + 1,
          id: pick.id,
          name: pick.name,
          selection: pick.selection,
          qualification: pick.qualification?.status,
          primaryTop1: pick.id === primaryTop1?.id,
        })),
      },
    };

    expect(response.status).toBe(200);
    expect(body.bookOdds?.provider).toBe("Mock Sportsbook");
    expect(prediction.top10).toHaveLength(10);
    expect(prediction.rankOnlyRanking).toBe(false);
    expect(prediction.registryFallback).toBe(false);
    expect(prediction.noUsableEvidence).toBe(false);
    expect(prediction.qualification?.status).toBe("betting-qualified");
    expect(prediction.qualification?.advancedMetrics).toMatchObject({
      required: 2,
      observedCount: 2,
      qualifies: true,
    });
    expect(metrics.map(({ metric, status }) => [metric, status])).toEqual([
      ["team_xG", "observed"],
      ["team_xGA", "observed"],
      ["shots_on_target", "unavailable"],
    ]);
    expect(lifecycleProvenance).toEqual([
      {
        metric: "team_xG",
        status: "observed",
        observations: [
          { source_name: "PythonScraper", fetch_method: "python_scraper" },
          { source_name: "PythonScraper", fetch_method: "python_scraper" },
        ],
      },
      {
        metric: "team_xGA",
        status: "observed",
        observations: [
          { source_name: "PythonScraper", fetch_method: "python_scraper" },
          { source_name: "PythonScraper", fetch_method: "python_scraper" },
        ],
      },
    ]);
    expect(prediction.deepStats?.homeSotAvg).toBe(4.5);
    expect(prediction.deepStats?.awaySotAvg).toBe(4.5);
    expect(prediction.deepStats?.provenance?.homeSotAvg?.source).toBe("local_dataset");
    expect(prediction.deepStats?.provenance?.awaySotAvg?.source).toBe("local_dataset");
    expect(prediction.top10Criteria?.dataQuality).toBe("Real");
    expect(prediction.top10Criteria?.available).toBe(true);
    expect(primaryTop1).toBeDefined();
    expect(primaryTop1?.rejected).toBe(false);
    expect(primaryTop1?.qualification?.status).toBe("betting-qualified");
    expect(prediction.top10[0]?.id).toBe(primaryTop1?.id);
    expect(prediction.top10[0]?.qualification?.status).toBe("betting-qualified");
    expect(body.rankings.B.valueBets.length).toBeGreaterThan(0);
    expect(routeMocks.findValueBets).toHaveBeenCalled();
    expect(routeMocks.dbTransaction).toHaveBeenCalledOnce();
    expect(valueBetRows).toBeGreaterThan(0);
    expect(predictionRows).toBeGreaterThan(0);
    console.log(`RANKING_ALL_POSITIVE_HANDLER_PROOF=${JSON.stringify(proof, null, 2)}`);
  });

  it("does not log post-match performance for Rank-Only output", async () => {
    const fixture = mockFixture("post");
    const response = await POST(new Request("http://localhost:3000/api/match?ranking=all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));

    expect(response.status).toBe(200);
    expect(routeMocks.evaluateFinishedMatch).not.toHaveBeenCalled();
    expect(routeMocks.dbTransaction).not.toHaveBeenCalled();
    expect(routeMocks.dbInsert).not.toHaveBeenCalled();
  });
});
