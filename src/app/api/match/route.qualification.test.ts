import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite, MatchSummary, TeamForm } from "@/lib/espn";
import {
  emptyCanonicalMatchStats,
  type CanonicalMatchStats,
  type MatchStatsQuery,
  type SourcePayload,
  type TeamStats,
} from "@/lib/data/types";
import type {
  CanonicalFixtureFieldStates,
  CanonicalFixtureIdentity,
  CanonicalMetricKey,
} from "@/lib/data/oracleContract";
import {
  canonicalIdentityForStatsQuery as getCanonicalFixtureIdentity,
  fetchOracleStats,
  resetOracleStatsServiceForTests,
  type OracleStatsFetchResult,
  type OracleStatsProviderAdapter,
} from "@/lib/data/oracleStatsService";
import { createSoccerdataAdapter, type PythonScraperRunner } from "@/lib/data/pythonScraperAdapters";
import type { InjuryContext, RankingMode, WeatherContext } from "@/lib/engine/selector";
import { buildRankingContext, runEngineFromReal } from "@/lib/engine/engine";

const routeMocks = vi.hoisted(() => ({
  runEngineFromRealWithProfiles: vi.fn(),
  evaluateFinishedMatch: vi.fn(),
  fetchSummary: vi.fn(async (_leagueSlug?: string, _eventId?: string, _options?: { signal?: AbortSignal }): Promise<MatchSummary | null> => null),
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

function mockStats(query: MatchStatsQuery = statsQuery): CanonicalMatchStats {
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
  const result = emptyCanonicalMatchStats(query);
  result.home = team(1.5, 5.4, 13);
  result.away = team(1.2, 4.6, 11);
  result.metadata.source = "test-observation";
  result.metadata.fetchedAt = `${MATCH_DATE}T12:00:00Z`;
  return result;
}

function mockStatsTrace(
  query: MatchStatsQuery = statsQuery,
  sourceName = "test-observation",
): OracleStatsFetchResult {
  const stats = mockStats(query);
  const sources = {
    goals: sourceName,
    xg: sourceName,
    xga: sourceName,
    shots: sourceName,
    shotsOnTarget: sourceName,
    corners: sourceName,
    yellowCards: sourceName,
    fouls: sourceName,
    possession: sourceName,
    goalsConceded: sourceName,
    avgCornersPerGame: sourceName,
    avgCardsPerGame: sourceName,
  } as const;
  return {
    stats,
    cacheKey: `test:${query.eventId}`,
    attempts: [],
    fieldSources: { home: { ...sources }, away: { ...sources } },
    lifecycle: {},
    requested_fields: [],
    version: 2,
    initial_deadline_expired: false,
    from_cache: false,
  };
}

type RichMetric = Extract<
  CanonicalMetricKey,
  "team_xG" | "team_xGA" | "goals_scored" | "goals_conceded" | "corner_average_per_game"
>;

const MOCK_AUXILIARY_SOURCE_NAMES = [
  "StatsBomb",
  ...Array.from({ length: 49 }, (_, index) => `Fixture Squad Mock Source ${String(index + 1).padStart(2, "0")}`),
];
const MOCKED_SQUAD_SOURCE_CATALOG = [
  "API-Football",
  "Understat",
  "soccerdata",
  ...MOCK_AUXILIARY_SOURCE_NAMES,
  "Open-Meteo",
  "Injury API",
];

const RICH_SOURCE_VALUES = {
  apiFootball: {
    source_name: "API-Football",
    transport: "rest_api",
    metric: "team_xG" as const,
    values: { home: 1.45, away: 1.22 },
  },
  understat: {
    source_name: "Understat",
    transport: "rest_api",
    metric: "team_xGA" as const,
    values: { home: 1.2, away: 1.34 },
  },
  pythonScraper: {
    source_name: "soccerdata",
    fetch_method: "python_scraper" as const,
    shotsOnTarget: { home: 5.4, away: 4.8 },
    goalsScored: { home: 1.7, away: 1.5 },
  },
  statsBomb: {
    source_name: "StatsBomb",
    transport: "rest_api",
    goalsConceded: { home: 1.0, away: 1.2 },
    avgCornersPerGame: { home: 5.4, away: 4.6 },
  },
  openMeteo: {
    source_name: "Open-Meteo",
    transport: "rest_api",
    weather: {
      dataAvailable: true,
      condition: "Light rain",
      temperatureC: 11.2,
      precipitationProbability: 28,
      windKph: 13,
      asOf: `${MATCH_DATE}T12:00:00Z`,
    } satisfies WeatherContext,
  },
  injuries: {
    source_name: "Injury API",
    transport: "rest_api",
    status: {
      home: {
        teamName: "Arsenal",
        dataAvailable: true,
        fullSquadAvailable: false,
        startersOut: 1,
        confirmedOut: ["Mock Arsenal midfielder"],
      },
      away: {
        teamName: "Chelsea",
        dataAvailable: true,
        fullSquadAvailable: false,
        startersOut: 1,
        confirmedOut: ["Mock Chelsea defender"],
      },
    } satisfies InjuryContext,
  },
} as const;

const STATS_BOMB_LEGACY_PAYLOAD: SourcePayload = {
  home: {
    shots: 13,
    shotsOnTarget: 4.6,
    shotsOffTarget: 5,
    blockedShots: 3,
    corners: 5,
    avgCornersPerGame: RICH_SOURCE_VALUES.statsBomb.avgCornersPerGame.home,
    goalKicks: 8,
    throwIns: 18,
    freeKicks: 11,
    penalties: 0,
    yellowCards: 2,
    avgCardsPerGame: 1.8,
    redCards: 0,
    fouls: 12,
    offsides: 1,
    possession: 56,
    passes: 430,
    passAccuracy: 82,
    saves: 3,
    cleanSheet: false,
    dribbling: 9,
    aerialBattlesWon: 20,
    interceptions: 8,
    tackles: 14,
    clearances: 21,
  },
  away: {
    shots: 11,
    shotsOnTarget: 4.2,
    shotsOffTarget: 4,
    blockedShots: 3,
    corners: 4,
    avgCornersPerGame: RICH_SOURCE_VALUES.statsBomb.avgCornersPerGame.away,
    goalKicks: 9,
    throwIns: 17,
    freeKicks: 12,
    penalties: 0,
    yellowCards: 2,
    avgCardsPerGame: 2.1,
    redCards: 0,
    fouls: 13,
    offsides: 2,
    possession: 44,
    passes: 390,
    passAccuracy: 79,
    saves: 4,
    cleanSheet: false,
    dribbling: 8,
    aerialBattlesWon: 18,
    interceptions: 9,
    tackles: 16,
    clearances: 24,
  },
};

const PYTHON_SCRAPER_LEGACY_PAYLOAD: SourcePayload = {
  home: { shotsOnTarget: RICH_SOURCE_VALUES.pythonScraper.shotsOnTarget.home },
  away: { shotsOnTarget: RICH_SOURCE_VALUES.pythonScraper.shotsOnTarget.away },
};

function canonicalObservation(
  metric: RichMetric,
  value: number,
  orientation: "home" | "away",
  fixture: CanonicalFixtureIdentity,
  sourceName: string,
  fetchMethod?: "python_scraper" | "local_dataset",
) {
  const isCornerAverage = metric === "corner_average_per_game";
  return {
    metric,
    value,
    unit: isCornerAverage ? "corners_per_game" as const : "goals" as const,
    measurement_basis: "season_average" as const,
    subject: {
      entity_type: "team" as const,
      canonical_team_id: orientation === "home"
        ? fixture.canonical_home_team_id
        : fixture.canonical_away_team_id,
      canonical_competition_id: fixture.canonical_competition_id,
      canonical_event_id: fixture.canonical_event_id,
      home_away_orientation: orientation,
    },
    provenance: {
      source_name: sourceName,
      timestamp: `${MATCH_DATE}T12:00:00Z`,
      as_of_date: MATCH_DATE,
      measurement_basis: "season_average" as const,
      sample_size: 38,
      ...(fetchMethod ? { fetch_method: fetchMethod } : {}),
    },
  };
}

function makeRestStatAdapter(
  sourceName: string,
  metric: "team_xG" | "team_xGA",
  values: { home: number; away: number },
  queriedSources: string[],
): OracleStatsProviderAdapter {
  return {
    source_name: sourceName,
    supports: [metric],
    speed_tier: "fast",
    reliability: 0.96,
    credentials_available: true,
    fetch_method: "rest_api",
    fetch: async ({ fixture, fields }) => {
      queriedSources.push(sourceName);
      return {
        kind: "observations",
        observations: fields.includes(metric)
          ? (["home", "away"] as const).map((orientation) =>
              canonicalObservation(metric, values[orientation], orientation, fixture, sourceName),
            )
          : [],
      };
    },
  };
}

function makeAuxiliaryStatAdapter(
  sourceName: string,
  queriedSources: string[],
): OracleStatsProviderAdapter {
  const isStatsBomb = sourceName === RICH_SOURCE_VALUES.statsBomb.source_name;
  const supports: RichMetric[] = isStatsBomb
    ? ["goals_scored", "goals_conceded", "corner_average_per_game"]
    : ["goals_scored"];
  return {
    source_name: sourceName,
    supports,
    speed_tier: "fast",
    reliability: isStatsBomb ? 0.94 : 0.7,
    credentials_available: true,
    ...(isStatsBomb ? {
      legacy_payload: STATS_BOMB_LEGACY_PAYLOAD,
      measurement_basis: "season_average" as const,
      fetch_method: "rest_api" as const,
    } : {}),
    fetch: async ({ fixture, fields }) => {
      queriedSources.push(sourceName);
      const observations = fields.flatMap((metric) => {
        if (metric === "goals_scored") {
          return (["home", "away"] as const).map((orientation) =>
            canonicalObservation(
              metric,
              RICH_SOURCE_VALUES.pythonScraper.goalsScored[orientation],
              orientation,
              fixture,
              sourceName,
            ),
          );
        }
        if (isStatsBomb && metric === "goals_conceded") {
          return (["home", "away"] as const).map((orientation) =>
            canonicalObservation(
              metric,
              RICH_SOURCE_VALUES.statsBomb.goalsConceded[orientation],
              orientation,
              fixture,
              sourceName,
            ),
          );
        }
        if (isStatsBomb && metric === "corner_average_per_game") {
          return (["home", "away"] as const).map((orientation) =>
            canonicalObservation(
              metric,
              RICH_SOURCE_VALUES.statsBomb.avgCornersPerGame[orientation],
              orientation,
              fixture,
              sourceName,
            ),
          );
        }
        return [];
      });
      return { kind: "observations", observations };
    },
  };
}

function observationValueFor(
  fields: CanonicalFixtureFieldStates,
  metric: RichMetric,
  orientation: "home" | "away",
): number {
  const state = fields[metric];
  if (state?.status !== "observed" && state?.status !== "conflicting") {
    throw new Error(`Expected Universal Ask to observe ${metric} for ${orientation}.`);
  }
  const observation = state.observations.find((entry) =>
    entry.subject.home_away_orientation === orientation,
  );
  if (!observation) throw new Error(`Universal Ask returned no ${orientation} ${metric} observation.`);
  return observation.value;
}

function observationSourceFor(
  fields: CanonicalFixtureFieldStates,
  metric: RichMetric,
  orientation: "home" | "away",
): string {
  const state = fields[metric];
  if (state?.status !== "observed" && state?.status !== "conflicting") {
    throw new Error(`Expected Universal Ask to observe ${metric}.`);
  }
  const observation = state.observations.find((entry) =>
    entry.subject.home_away_orientation === orientation,
  );
  if (!observation) throw new Error(`Universal Ask returned no ${orientation} ${metric} provenance.`);
  return observation.provenance.source_name;
}

async function queryMockContextSource<T>(
  sourceName: string,
  payload: T,
  queriedSources: string[],
): Promise<T> {
  // Local REST boundary for context feeds, separate from canonical team metrics.
  queriedSources.push(sourceName);
  return structuredClone(payload);
}

async function buildRichPositiveStatsTrace(fixture: FixtureLite) {
  const query: MatchStatsQuery = {
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date.slice(0, 10),
    state: "pre",
  };
  const canonicalFixture = getCanonicalFixtureIdentity(query);
  const universalAskQueries: string[] = [];
  const contextSourceQueries: string[] = [];
  let pythonScrapedShots: { home: number; away: number } | null = null;
  const pythonRunner: PythonScraperRunner = async ({ fixture: scraperFixture, fields }) => {
    universalAskQueries.push(RICH_SOURCE_VALUES.pythonScraper.source_name);
    pythonScrapedShots = { ...RICH_SOURCE_VALUES.pythonScraper.shotsOnTarget };
    return {
      kind: "observations",
      observations: fields.includes("goals_scored")
        ? (["home", "away"] as const).map((orientation) => canonicalObservation(
            "goals_scored",
            RICH_SOURCE_VALUES.pythonScraper.goalsScored[orientation],
            orientation,
            scraperFixture,
            "runner-provided-name-is-replaced-by-adapter",
            "python_scraper",
          ))
        : [],
    };
  };
  const pythonAdapter: OracleStatsProviderAdapter = {
    ...createSoccerdataAdapter({
      supports: ["goals_scored"],
      runner: pythonRunner,
      speed_tier: "fast",
      reliability: 0.95,
    }),
    legacy_payload: PYTHON_SCRAPER_LEGACY_PAYLOAD,
    measurement_basis: "season_average",
    fetch_method: RICH_SOURCE_VALUES.pythonScraper.fetch_method,
  };
  const adapters: OracleStatsProviderAdapter[] = [
    makeRestStatAdapter(
      RICH_SOURCE_VALUES.apiFootball.source_name,
      RICH_SOURCE_VALUES.apiFootball.metric,
      RICH_SOURCE_VALUES.apiFootball.values,
      universalAskQueries,
    ),
    makeRestStatAdapter(
      RICH_SOURCE_VALUES.understat.source_name,
      RICH_SOURCE_VALUES.understat.metric,
      RICH_SOURCE_VALUES.understat.values,
      universalAskQueries,
    ),
    pythonAdapter,
    ...MOCK_AUXILIARY_SOURCE_NAMES.map((sourceName) =>
      makeAuxiliaryStatAdapter(sourceName, universalAskQueries),
    ),
  ];
  const [statsTrace, weather, injuryStatus] = await Promise.all([
    fetchOracleStats(query, {
      provider_adapters: adapters,
      global_deadline_ms: 1_000,
    }),
    queryMockContextSource(
      RICH_SOURCE_VALUES.openMeteo.source_name,
      RICH_SOURCE_VALUES.openMeteo.weather,
      contextSourceQueries,
    ),
    queryMockContextSource(
      RICH_SOURCE_VALUES.injuries.source_name,
      RICH_SOURCE_VALUES.injuries.status,
      contextSourceQueries,
    ),
  ]);
  if (!statsTrace.stats) throw new Error("The local Universal Ask mesh returned no merged stats.");
  if (!pythonScrapedShots) throw new Error("Universal Ask never invoked the mocked Python scraper.");
  for (const side of ["home", "away"] as const) {
    if (statsTrace.stats[side].shotsOnTarget !== pythonScrapedShots[side]) {
      throw new Error(`The Python-scraper ${side} shots-on-target result was not ingested.`);
    }
  }

  const rankingContext = {
    weather: { ...weather, dataAvailable: true },
    injury: injuryStatus,
  } satisfies { weather: WeatherContext; injury: InjuryContext };
  const queriedSources = [...universalAskQueries, ...contextSourceQueries].sort();
  const goalsState = statsTrace.lifecycle.goals_scored;
  const sourceEvidence = {
    mockedSourceCount: MOCKED_SQUAD_SOURCE_CATALOG.length,
    universalAskSourceCount: universalAskQueries.length,
    contextSourceCount: contextSourceQueries.length,
    queriedSourceCount: queriedSources.length,
    queriedSources,
    universalAsk: {
      requestedFields: [...statsTrace.requested_fields],
      queriedSourceCount: universalAskQueries.length,
      queriedSources: [...universalAskQueries].sort(),
      lifecycle: {
        team_xG: statsTrace.lifecycle.team_xG?.status,
        team_xGA: statsTrace.lifecycle.team_xGA?.status,
        goals_scored: goalsState?.status,
        goals_conceded: statsTrace.lifecycle.goals_conceded?.status,
        corner_average_per_game: statsTrace.lifecycle.corner_average_per_game?.status,
      },
      agreeingGoalEvidence: goalsState?.status === "observed" ? goalsState.observations.length : 0,
    },
    mergedStats: {
      home: {
        xg: statsTrace.stats.home.xg,
        xga: statsTrace.stats.home.xga,
        goals: statsTrace.stats.home.goals,
        shotsOnTarget: statsTrace.stats.home.shotsOnTarget,
      },
      away: {
        xg: statsTrace.stats.away.xg,
        xga: statsTrace.stats.away.xga,
        goals: statsTrace.stats.away.goals,
        shotsOnTarget: statsTrace.stats.away.shotsOnTarget,
      },
      sources: statsTrace.stats.metadata.sources,
    },
    metricLineage: {
      team_xG: {
        home: {
          value: statsTrace.stats.home.xg,
          source: statsTrace.fieldSources.home.xg,
          fetch_method: statsTrace.fieldFetchMethods?.home.xg,
        },
        away: {
          value: statsTrace.stats.away.xg,
          source: statsTrace.fieldSources.away.xg,
          fetch_method: statsTrace.fieldFetchMethods?.away.xg,
        },
      },
      team_xGA: {
        home: {
          value: statsTrace.stats.home.xga,
          source: statsTrace.fieldSources.home.xga,
          fetch_method: statsTrace.fieldFetchMethods?.home.xga,
        },
        away: {
          value: statsTrace.stats.away.xga,
          source: statsTrace.fieldSources.away.xga,
          fetch_method: statsTrace.fieldFetchMethods?.away.xga,
        },
      },
      shots_on_target: {
        home: {
          value: statsTrace.stats.home.shotsOnTarget,
          source: statsTrace.fieldSources.home.shotsOnTarget,
          fetch_method: statsTrace.fieldFetchMethods?.home.shotsOnTarget,
        },
        away: {
          value: statsTrace.stats.away.shotsOnTarget,
          source: statsTrace.fieldSources.away.shotsOnTarget,
          fetch_method: statsTrace.fieldFetchMethods?.away.shotsOnTarget,
        },
      },
    },
    context: {
      weather: {
        source: RICH_SOURCE_VALUES.openMeteo.source_name,
        transport: RICH_SOURCE_VALUES.openMeteo.transport,
        ...weather,
      },
      injuries: {
        source: RICH_SOURCE_VALUES.injuries.source_name,
        transport: RICH_SOURCE_VALUES.injuries.transport,
        ...injuryStatus,
      },
    },
  };
  return { statsTrace, sourceEvidence, rankingContext };
}

let positiveTracePromise: ReturnType<typeof buildRichPositiveStatsTrace> | null = null;

async function richPositiveTraceFor(fixture: FixtureLite) {
  positiveTracePromise ??= buildRichPositiveStatsTrace(fixture);
  return positiveTracePromise;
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

function mockPositiveSummary(context: {
  weather: WeatherContext;
  injury: InjuryContext;
}): MatchSummary {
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
    weather: context.weather,
    injury: context.injury,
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
  resetOracleStatsServiceForTests();
  positiveTracePromise = null;
  routeMocks.persistedWrites.length = 0;
  routeMocks.fetchSummary.mockResolvedValue(null);
  routeMocks.loadOpenFootballRecentForm.mockImplementation(async (_fixture, summary) => summary);
  routeMocks.dbTransaction.mockImplementation(async () => undefined);
  routeMocks.runEngineFromRealWithProfiles.mockImplementation(async (
    fixture: FixtureLite,
    summary: MatchSummary | null,
    _liveStats: Record<string, number> | null,
    rankingMode: RankingMode,
  ) => {
    const richTrace = fixture.id === POSITIVE_FIXTURE_ID
      ? await richPositiveTraceFor(fixture)
      : null;
    const statsTrace = richTrace?.statsTrace ?? mockStatsTrace({
      ...statsQuery,
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
      homeTeam: fixture.home.name,
      awayTeam: fixture.away.name,
      state: fixture.state,
    });
    const stats = statsTrace.stats;
    return runEngineFromReal(
      fixture,
      summary,
      undefined,
      { rankingMode, stats, context: buildRankingContext(fixture, summary) },
      statsTrace,
    );
  });
  vi.stubGlobal("fetch", vi.fn(async () => pickerResponse()));
});

afterEach(() => {
  resetOracleStatsServiceForTests();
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
        advancedMetrics: `${prediction.qualification?.advancedMetrics.observedCount}/6; ${prediction.qualification?.advancedMetrics.required} required`,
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
    expect(routeMocks.runEngineFromRealWithProfiles).toHaveBeenCalledTimes(4);
    const engineOptions = routeMocks.runEngineFromRealWithProfiles.mock.calls.map((call) => call[5]);
    expect(engineOptions.every((options) => options?.enrichment === engineOptions[0]?.enrichment)).toBe(true);
    expect(engineOptions.every((options) => typeof options?.onBackgroundTask === "function")).toBe(true);
    expect(engineOptions.every((options) => typeof options?.statsDeadlineMs === "number" && options.statsDeadlineMs > 0 && options.statsDeadlineMs <= 55_000)).toBe(true);
    for (const mode of modes) {
      const prediction = body.rankings[mode].prediction;
      expect(prediction.top10).toHaveLength(10);
      expect(prediction.rankOnlyRanking).toBe(true);
      expect(prediction.registryFallback).toBe(false);
      expect(prediction.noUsableEvidence).toBe(false);
      expect(prediction.qualification?.status).toBe("rank-only");
      expect(prediction.top10Criteria?.dataQuality).toBe("Synthetic");
      expect(prediction.qualification?.advancedMetrics).toMatchObject({
        required: 1,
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

  it.each([
    { slots: 2, quality: "Real" },
    { slots: 1, quality: "Mixed" },
  ])("classifies $slots of 16 real pre-match slots as $quality at the two-field minimum", async ({ slots, quality }) => {
    routeMocks.runEngineFromRealWithProfiles.mockImplementation(async (
      fixture: FixtureLite,
      summary: MatchSummary | null,
      _liveStats: Record<string, number> | null,
      rankingMode: RankingMode,
    ) => {
      const statsTrace = mockStatsTrace({
        ...statsQuery,
        eventId: fixture.id,
        leagueSlug: fixture.leagueSlug,
        homeTeam: fixture.home.name,
        awayTeam: fixture.away.name,
        state: fixture.state,
      }, "StatsBomb");
      const result = runEngineFromReal(
        fixture,
        summary,
        undefined,
        { rankingMode, stats: statsTrace.stats, context: buildRankingContext(fixture, summary) },
        statsTrace,
      );
      const deepStats = result.deepStats;
      if (!deepStats) throw new Error("Expected the engine to return deep stats for the qualification fixture");
      const allGateSlots: Record<string, number | null> = {
        homeXg: deepStats.homeXg,
        awayXg: deepStats.awayXg,
        homeGfAvg: deepStats.homeGfAvg,
        awayGfAvg: deepStats.awayGfAvg,
        homeGaAvg: deepStats.homeGaAvg,
        awayGaAvg: deepStats.awayGaAvg,
        homeShotsAvg: deepStats.homeShotsAvg ?? null,
        awayShotsAvg: deepStats.awayShotsAvg ?? null,
        homeSotAvg: deepStats.homeSotAvg,
        awaySotAvg: deepStats.awaySotAvg,
        homeCornersAvg: deepStats.homeCornersAvg,
        awayCornersAvg: deepStats.awayCornersAvg,
        homeCardsAvg: deepStats.homeCardsAvg,
        awayCardsAvg: deepStats.awayCardsAvg,
        homeFoulsAvg: deepStats.homeFoulsAvg,
        awayFoulsAvg: deepStats.awayFoulsAvg,
      };
      const present = new Set(Object.keys(allGateSlots).slice(0, slots));
      for (const key of Object.keys(allGateSlots)) {
        if (!present.has(key)) allGateSlots[key] = null;
      }
      return {
        ...result,
        deepStats: { ...result.deepStats, ...allGateSlots },
      };
    });

    const fixture = mockFixture("pre", `coverage-boundary-${slots}`);
    const response = await POST(new Request("http://localhost:3000/api/match?ranking=B", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));
    const body = await response.json() as {
      prediction: Awaited<ReturnType<typeof runEngineFromReal>>;
      top10Criteria: { dataQuality?: string | null } | null;
    };

    expect(response.status).toBe(200);
    expect(body.top10Criteria?.dataQuality).toBe(quality);
    if (slots === 2) {
      expect(body.prediction.deepStats?.homeXg).toBe(1.5);
      expect(body.prediction.deepStats?.awayXg).toBe(1.2);
      expect(body.prediction.deepStats?.homeShotsAvg).toBeNull();
      expect(body.prediction.deepStats?.awayShotsAvg).toBeNull();
    }
  });

  it("does not pass the two-field Top-10 gate when populated values lack trusted provenance", async () => {
    routeMocks.runEngineFromRealWithProfiles.mockImplementation(async (
      fixture: FixtureLite,
      summary: MatchSummary | null,
      _liveStats: Record<string, number> | null,
      rankingMode: RankingMode,
    ) => {
      const statsTrace = mockStatsTrace({
        ...statsQuery,
        eventId: fixture.id,
        leagueSlug: fixture.leagueSlug,
        homeTeam: fixture.home.name,
        awayTeam: fixture.away.name,
        state: fixture.state,
      }, "UnlistedProvider");
      const result = runEngineFromReal(
        fixture,
        summary,
        undefined,
        { rankingMode, stats: statsTrace.stats, context: buildRankingContext(fixture, summary) },
        statsTrace,
      );
      if (!result.deepStats) throw new Error("Expected populated stats for the provenance gate fixture");
      return {
        ...result,
        deepStats: {
          ...result.deepStats,
          homeXg: 1.5,
          awayXg: 1.2,
          homeGfAvg: null,
          awayGfAvg: null,
          homeGaAvg: null,
          awayGaAvg: null,
          homeShotsAvg: null,
          awayShotsAvg: null,
          homeSotAvg: null,
          awaySotAvg: null,
          homeCornersAvg: null,
          awayCornersAvg: null,
          homeCardsAvg: null,
          awayCardsAvg: null,
          homeFoulsAvg: null,
          awayFoulsAvg: null,
        },
      };
    });

    const fixture = mockFixture("pre", "untrusted-top10-provenance");
    const response = await POST(new Request("http://localhost:3000/api/match?ranking=B", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));
    const body = await response.json() as {
      top10Criteria: { dataQuality?: string | null; available?: boolean } | null;
    };

    expect(response.status).toBe(200);
    expect(body.top10Criteria?.dataQuality).toBe("Synthetic");
    expect(body.top10Criteria?.available).toBe(false);
  });

  it("ingests the local 50+ source mesh, qualifies the actual route pick, and persists value bets", async () => {
    const fixture = mockFixture("pre", POSITIVE_FIXTURE_ID);
    routeMocks.fetchSummary.mockImplementation(async () => {
      const richTrace = await richPositiveTraceFor(fixture);
      return mockPositiveSummary(richTrace.rankingContext);
    });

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
      summary: MatchSummary | null;
      bookOdds: { provider?: string } | null;
      rankings: Record<RankingMode, {
        prediction: Awaited<ReturnType<typeof runEngineFromReal>> & {
          top10Criteria?: { dataQuality?: string | null; available?: boolean };
        };
        valueBets: unknown[];
      }>;
    };
    const richTrace = await richPositiveTraceFor(fixture);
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
    const modeAContextPick = body.rankings.A.prediction.top10.find((pick) =>
      typeof pick.factors?.["Weather / pitch"] === "number" &&
      typeof pick.factors?.["Injury impact"] === "number",
    );
    const metricProvenanceLog =
      `xG: ${richTrace.statsTrace.stats?.home.xg?.toFixed(2)} ` +
      `[${richTrace.statsTrace.fieldSources.home.xg}, ${richTrace.statsTrace.fieldFetchMethods?.home.xg}]; ` +
      `xGA: ${richTrace.statsTrace.stats?.home.xga?.toFixed(2)} ` +
      `[${richTrace.statsTrace.fieldSources.home.xga}, ${richTrace.statsTrace.fieldFetchMethods?.home.xga}]; ` +
      `shots_on_target: ${richTrace.statsTrace.stats?.home.shotsOnTarget?.toFixed(1)} ` +
      `[${richTrace.statsTrace.fieldSources.home.shotsOnTarget}, ${richTrace.statsTrace.fieldFetchMethods?.home.shotsOnTarget}]`;
    const valueBetRows = routeMocks.persistedWrites
      .filter((write) => write.table === "valueBetLog")
      .reduce((total, write) => total + write.rowCount, 0);
    const predictionRows = routeMocks.persistedWrites
      .filter((write) => write.table === "predictions")
      .reduce((total, write) => total + write.rowCount, 0);
    const proof = {
      request: "POST /api/match?ranking=all",
      bookOddsProvider: body.bookOdds?.provider,
      sourceEvidence: richTrace.sourceEvidence,
      metricProvenanceLog,
      matchContext: {
        weather: body.summary?.weather,
        injury: body.summary?.injury,
        modeASelectorFactors: {
          weather: modeAContextPick?.factors?.["Weather / pitch"],
          injury: modeAContextPick?.factors?.["Injury impact"],
        },
      },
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
        shotsOnTargetProvenance: {
          home: {
            value: prediction.deepStats?.homeSotAvg,
            source: prediction.deepStats?.provenance?.homeSotAvg?.source,
            fetchMethod: prediction.deepStats?.provenance?.homeSotAvg?.fetchMethod,
          },
          away: {
            value: prediction.deepStats?.awaySotAvg,
            source: prediction.deepStats?.provenance?.awaySotAvg?.source,
            fetchMethod: prediction.deepStats?.provenance?.awaySotAvg?.fetchMethod,
          },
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
    expect(richTrace.sourceEvidence).toMatchObject({
      mockedSourceCount: 55,
      universalAskSourceCount: 53,
      contextSourceCount: 2,
      queriedSourceCount: 55,
      universalAsk: {
        lifecycle: {
          team_xG: "observed",
          team_xGA: "observed",
          goals_scored: "observed",
          goals_conceded: "observed",
          corner_average_per_game: "observed",
        },
      },
    });
    expect(richTrace.sourceEvidence.universalAsk.queriedSources).toEqual(
      expect.arrayContaining(["API-Football", "Understat", "soccerdata", "StatsBomb"]),
    );
    expect(richTrace.sourceEvidence.queriedSources).toEqual(
      expect.arrayContaining(["Open-Meteo", "Injury API"]),
    );
    expect(richTrace.statsTrace.stats?.home.xg).toBe(1.45);
    expect(richTrace.statsTrace.stats?.home.xga).toBe(1.2);
    expect(richTrace.statsTrace.stats?.home.shotsOnTarget).toBe(5.4);
    expect(richTrace.statsTrace.fieldSources.home.xg).toBe("API-Football");
    expect(richTrace.statsTrace.fieldSources.home.xga).toBe("Understat");
    expect(richTrace.statsTrace.fieldSources.home.shotsOnTarget).toBe("soccerdata");
    expect(richTrace.statsTrace.fieldFetchMethods?.home.xg).toBe("rest_api");
    expect(richTrace.statsTrace.fieldFetchMethods?.home.xga).toBe("rest_api");
    expect(richTrace.statsTrace.fieldFetchMethods?.home.shotsOnTarget).toBe("python_scraper");
    expect(body.summary?.weather).toMatchObject({
      dataAvailable: true,
      condition: "Light rain",
      temperatureC: 11.2,
      precipitationProbability: 28,
      windKph: 13,
    });
    expect(body.summary?.injury?.home).toMatchObject({
      teamName: "Arsenal",
      dataAvailable: true,
      startersOut: 1,
    });
    expect(body.summary?.injury?.away).toMatchObject({
      teamName: "Chelsea",
      dataAvailable: true,
      confirmedOut: ["Mock Chelsea defender"],
    });
    expect(metricProvenanceLog).toBe(
      "xG: 1.45 [API-Football, rest_api]; xGA: 1.20 [Understat, rest_api]; " +
      "shots_on_target: 5.4 [soccerdata, python_scraper]",
    );
    expect(modeAContextPick).toBeDefined();
    expect(modeAContextPick?.factors?.["Weather / pitch"]).toBe(0.5);
    expect(modeAContextPick?.factors?.["Injury impact"]).toBe(0.8);
    expect(prediction.top10).toHaveLength(10);
    expect(prediction.rankOnlyRanking).toBe(false);
    expect(prediction.registryFallback).toBe(false);
    expect(prediction.noUsableEvidence).toBe(false);
    expect(prediction.qualification?.status).toBe("betting-qualified");
    expect(prediction.qualification?.advancedMetrics).toMatchObject({
      required: 1,
      observedCount: 6,
      qualifies: true,
    });
    expect(metrics.map(({ metric, status }) => [metric, status])).toEqual([
      ["team_xG", "observed"],
      ["team_xGA", "observed"],
      ["shots_on_target", "observed"],
      ["goals", "observed"],
      ["shots", "observed"],
      ["form", "observed"],
    ]);
    expect(lifecycleProvenance).toEqual([
      {
        metric: "team_xG",
        status: "observed",
        observations: [
          { source_name: "API-Football", fetch_method: null },
          { source_name: "API-Football", fetch_method: null },
        ],
      },
      {
        metric: "team_xGA",
        status: "observed",
        observations: [
          { source_name: "Understat", fetch_method: null },
          { source_name: "Understat", fetch_method: null },
        ],
      },
    ]);
    expect(prediction.deepStats?.homeSotAvg).toBe(5.4);
    expect(prediction.deepStats?.awaySotAvg).toBe(4.8);
    expect(prediction.deepStats?.provenance?.homeSotAvg).toMatchObject({
      source: "soccerdata",
      fetchMethod: "python_scraper",
    });
    expect(prediction.deepStats?.provenance?.awaySotAvg).toMatchObject({
      source: "soccerdata",
      fetchMethod: "python_scraper",
    });
    expect(prediction.top10Criteria?.dataQuality).toBe("Real");
    expect(prediction.top10Criteria?.available).toBe(true);
    expect(primaryTop1).toBeDefined();
    expect(primaryTop1?.rejected).toBe(false);
    expect(primaryTop1?.qualification?.status).toBe("betting-qualified");
    expect(prediction.top10[0]?.id).toBe(primaryTop1?.id);
    expect(prediction.top10[0]?.qualification?.status).toBe("betting-qualified");
    expect(body.rankings.B.valueBets.length).toBeGreaterThan(0);
    expect(routeMocks.findValueBets).toHaveBeenCalledTimes(4);
    expect(routeMocks.dbTransaction).toHaveBeenCalledOnce();
    expect(valueBetRows).toBeGreaterThan(0);
    expect(predictionRows).toBeGreaterThan(0);
    console.log(`MATCH_METRIC_PROVENANCE=${metricProvenanceLog}`);
    console.log(`RANKING_ALL_SOURCE_INGEST_PROOF=${JSON.stringify(richTrace.sourceEvidence, null, 2)}`);
    console.log(`RANKING_ALL_POSITIVE_HANDLER_PROOF=${JSON.stringify(proof, null, 2)}`);
  });

  it("returns real markets completed during finalization grace after the 55-second deadline", async () => {
    const fixture = mockFixture("pre", POSITIVE_FIXTURE_ID);
    const richTrace = await richPositiveTraceFor(fixture);
    const summary = mockPositiveSummary(richTrace.rankingContext);
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    routeMocks.fetchSummary.mockResolvedValue(summary);
    routeMocks.runEngineFromRealWithProfiles.mockImplementation((
      engineFixture: FixtureLite,
      engineSummary: MatchSummary | null,
      _liveStats: Record<string, number> | null,
      rankingMode: RankingMode,
      _beforeDate: string | undefined,
      options?: { signal?: AbortSignal },
    ) => {
      requestSignal = options?.signal;
      const result = runEngineFromReal(
        engineFixture,
        engineSummary,
        undefined,
        {
          rankingMode,
          stats: richTrace.statsTrace.stats,
          context: buildRankingContext(engineFixture, engineSummary),
        },
        richTrace.statsTrace,
      );
      return new Promise((resolve) => {
        const finishAfterAbort = () => setTimeout(() => resolve(result), 1_000);
        if (options?.signal?.aborted) finishAfterAbort();
        else options?.signal?.addEventListener("abort", finishAfterAbort, { once: true });
      });
    });

    try {
      const responsePromise = POST(new Request("http://localhost:3000/api/match?ranking=all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fixture }),
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(routeMocks.runEngineFromRealWithProfiles).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(requestSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);

      const response = await responsePromise;
      const body = await response.json() as {
        partial: boolean;
        rankings: Record<string, { prediction: {
          top10: unknown[];
          qualification?: { advancedMetrics?: { qualifies: boolean } };
        } }>;
        lifecycle: {
          deadline_ms: number;
          deadline_expired: boolean;
          fields: Record<string, unknown> & {
            live_stats: { status: string; label: string };
            persistence: { status: string; label: string; reason?: string };
            summary: { status: string; label: string };
            ranking_modes: Record<string, { status: string; label: string }>;
          };
        };
      };
      const pending = {
        status: "deferred",
        label: "Pending",
        reason: "global-deadline-expired",
      };

      expect(response.status).toBe(200);
      expect(body.partial).toBe(true);
      expect(Object.keys(body.rankings).sort()).toEqual(["A", "B", "C", "D"]);
      expect(Object.values(body.rankings).every(({ prediction }) => prediction.top10.length > 0)).toBe(true);
      expect(Object.values(body.rankings).every(({ prediction }) => prediction.qualification?.advancedMetrics?.qualifies)).toBe(true);
      expect(body.lifecycle.deadline_ms).toBe(55_000);
      expect(body.lifecycle.deadline_expired).toBe(true);
      expect(body.lifecycle.fields.summary).toMatchObject({ status: "complete", label: "Complete" });
      expect(body.lifecycle.fields).toMatchObject({
        ranking_modes: {
          A: { status: "complete", label: "Complete" },
          B: { status: "complete", label: "Complete" },
          C: { status: "complete", label: "Complete" },
          D: { status: "complete", label: "Complete" },
        },
        persistence: pending,
      });
      expect(body.lifecycle.fields.live_stats).toMatchObject({ status: "complete", label: "Complete" });
    } finally {
      vi.useRealTimers();
    }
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
