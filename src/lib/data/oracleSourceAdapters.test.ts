import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResult } from "./http";
import {
  type CanonicalFixtureIdentity,
  type CanonicalMetricKey,
  type CanonicalMetricObservation,
  type SourceFailureReason,
} from "./oracleContract";
import {
  MAX_HISTORY_SOURCE_TIMEOUT_MS,
  MAX_SOURCE_TIMEOUT_MS,
  createUniversalAskOrchestrator,
  type MockSourceAdapter,
  type MockSourceAdapterResponse,
} from "./oracleOrchestrator";
import {
  clearFixtureIdCache,
  clearTeamIdCache,
} from "./sources/apiFootball";
import type { SourceContext } from "./sources/context";
import type { MatchStatsQuery } from "./types";
import { buildRealLambdas, type RealProfiles } from "../engine/realLambdas";
import type { FixtureLite } from "../espn";
import {
  canonicalIdentityForStatsQuery,
  fetchOracleStats,
  resetOracleStatsServiceForTests,
} from "./oracleStatsService";
import { clearPitchApiCachesForTests } from "./sources/pitchApi";
import {
  createOracleSourceAdapters,
  getOracleSourceNames,
  type OracleProviderSourceName,
} from "./oracleSourceAdapters";
import {
  createPythonBypassAdapters,
  createQiuxiaoceAdapter,
  createSoccerdataAdapter,
  type PythonScraperRunner,
} from "./pythonScraperAdapters";

const FIXTURE: CanonicalFixtureIdentity = {
  canonical_competition_id: "league-1",
  canonical_event_id: "event-1",
  canonical_home_team_id: "team-arsenal",
  canonical_away_team_id: "team-chelsea",
};

const API_MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "apif:88001",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00Z",
  state: "post",
};

const UNDERSTAT_MATCH: MatchStatsQuery = {
  ...API_MATCH,
  eventId: "understat:88002",
};

const NOW = Date.parse("2026-08-21T20:15:00Z");

type MockHttp = (url: string, options?: HttpRequestOptions) => Promise<HttpResult>;

function makeContext(options: {
  http: MockHttp;
  apiKey?: string;
  bzzoiroKey?: string;
  strikerApiKey?: string;
  strikerApiKeyAlias?: { name: string; value: string };
  pitchApiKey?: string;
}): { context: SourceContext; calls: Array<{ url: string; options?: HttpRequestOptions }> } {
  const calls: Array<{ url: string; options?: HttpRequestOptions }> = [];
  const context: SourceContext = {
    http: async (url, requestOptions) => {
      calls.push({ url, options: requestOptions });
      return options.http(url, requestOptions);
    },
    env: (name) => {
      if (name === "API_FOOTBALL_KEY") return options.apiKey ?? "";
      if (name === "BZOOIRO_KEY") return options.bzzoiroKey ?? "";
      if (name === "STRIKER_API_KEY") return options.strikerApiKey ?? "";
      if (options.strikerApiKeyAlias?.name === name) return options.strikerApiKeyAlias.value;
      if (name === "PITCH_API_KEY") return options.pitchApiKey ?? "";
      return "";
    },
    timeoutMs: 30_000,
    now: () => NOW,
    log: vi.fn(),
  };
  return { context, calls };
}

function adapterFor(
  sourceName: OracleProviderSourceName,
  match: MatchStatsQuery,
  context: SourceContext,
  timeoutMs = 500,
  fixture: CanonicalFixtureIdentity = FIXTURE,
): MockSourceAdapter {
  const adapter = createOracleSourceAdapters({
    fixture,
    match,
    context_for_source: () => context,
    now: () => NOW,
    timeout_ms: { [sourceName]: timeoutMs },
  }).find((candidate) => candidate.source_name === sourceName);
  if (!adapter) throw new Error(`Missing ${sourceName} adapter`);
  return adapter;
}

async function ask(
  adapter: MockSourceAdapter,
  fields: readonly CanonicalMetricKey[],
  deadlineMs = 1_000,
) {
  const orchestrator = createUniversalAskOrchestrator();
  const handle = orchestrator.ask({ fixture: FIXTURE, requested_fields: fields }, [adapter], {
    global_deadline_ms: deadlineMs,
  });
  return handle.completion;
}

function observationsFor(
  result: Awaited<ReturnType<typeof ask>>,
  metric: CanonicalMetricKey,
): readonly CanonicalMetricObservation[] | undefined {
  const state = result.fields[metric];
  return state?.status === "observed" || state?.status === "conflicting"
    ? state.observations
    : undefined;
}

function failureReasons(
  result: Awaited<ReturnType<typeof ask>>,
  metric: CanonicalMetricKey,
): SourceFailureReason[] {
  return result.fields[metric]?.failures.map(({ reason }) => reason) ?? [];
}

function espnShotProfile(teamId: string): NonNullable<RealProfiles["home"]> {
  const distribution = (mean: number) => ({ mean, std: 1.2, n: 5 });
  return {
    teamId,
    samples: 5,
    shots: distribution(13),
    sot: distribution(5),
    corners: distribution(5),
    cards: distribution(2),
    fouls: distribution(11),
    offsides: distribution(2),
    saves: distribution(3),
    possession: distribution(52),
    passes: distribution(480),
    passAccuracy: distribution(82),
    crosses: distribution(18),
    longBalls: distribution(55),
    tackles: distribution(16),
    clearances: distribution(20),
    interceptions: distribution(10),
    blockedShots: distribution(4),
    providers: ["ESPN"],
    fieldSources: { shots: ["ESPN"], sot: ["ESPN"] },
  };
}

function engineFixtureForMatch(match: MatchStatsQuery): FixtureLite {
  const team = (side: "home" | "away", name: string, abbrev: string) => ({
    id: `${side}-${name.toLowerCase()}`,
    name,
    shortName: name,
    abbrev,
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: match.eventId,
    leagueSlug: match.leagueSlug,
    leagueName: "Premier League",
    date: match.date,
    state: match.state ?? "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", match.homeTeam, "ARS"),
    away: team("away", match.awayTeam, "CHE"),
    neutralSite: false,
    odds: null,
  };
}

beforeEach(() => {
  clearFixtureIdCache();
  clearTeamIdCache();
  clearPitchApiCachesForTests();
  resetOracleStatsServiceForTests();
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("Live fetch is forbidden in oracle source adapter tests");
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("real provider adapters through Universal Ask", () => {
  it("registers active canonical stats sources, keeps priority overrides exhaustive, and exposes key gates", () => {
    const { context } = makeContext({ http: vi.fn(async () => ({
      status: "ok" as const,
      httpStatus: 200,
      data: {},
    })) });
    const expectedSources = [
      "SportScore", "API-Football", "Bzzoiro", "ESPN", "StatsBomb", "datafc",
      "worldcup2026", "Understat", "OpenLigaDB", "Highlightly", "StrikerAPI", "PitchAPI",
      "GitHubDatasets", "Football-Data.org",
    ];
    const options = {
      fixture: FIXTURE,
      match: API_MATCH,
      context_for_source: () => context,
    };
    const adapters = createOracleSourceAdapters(options);
    const preMatchAdapters = createOracleSourceAdapters({
      ...options,
      match: { ...API_MATCH, state: "pre" },
    });
    const historicalFirst = createOracleSourceAdapters({
      ...options,
      priority: ["GitHubDatasets"],
    });
    const byName = new Map(adapters.map((adapter) => [adapter.source_name, adapter]));
    const preMatchByName = new Map(preMatchAdapters.map((adapter) => [adapter.source_name, adapter]));

    expect(byName.get("SportScore")?.timeout_ms).toBe(MAX_SOURCE_TIMEOUT_MS);
    expect(byName.get("StrikerAPI")?.timeout_ms).toBe(MAX_SOURCE_TIMEOUT_MS);
    expect(byName.get("PitchAPI")?.timeout_ms).toBe(MAX_SOURCE_TIMEOUT_MS);
    expect(preMatchByName.get("StrikerAPI")).toMatchObject({
      timeout_class: "history",
      timeout_ms: MAX_HISTORY_SOURCE_TIMEOUT_MS,
    });
    expect(preMatchByName.get("PitchAPI")).toMatchObject({
      timeout_class: "history",
      timeout_ms: MAX_HISTORY_SOURCE_TIMEOUT_MS,
    });
    expect(getOracleSourceNames()).toEqual(expectedSources);
    expect(adapters.map((adapter) => adapter.source_name)).toEqual(expectedSources);
    expect(historicalFirst.map((adapter) => adapter.source_name)).toEqual([
      "GitHubDatasets", ...expectedSources.filter((source) => source !== "GitHubDatasets"),
    ]);
    expect(new Set(historicalFirst.map((adapter) => adapter.source_name))).toEqual(new Set(expectedSources));
    expect(byName.get("API-Football")?.credentials_available).toBe(false);
    expect(byName.get("Bzzoiro")?.credentials_available).toBe(false);
    expect(byName.get("datafc")?.credentials_available).toBe(false);
    expect(byName.get("Highlightly")?.credentials_available).toBe(false);
    expect(byName.get("StrikerAPI")?.credentials_available).toBe(false);
    expect(byName.get("PitchAPI")?.credentials_available).toBe(false);
    expect(byName.get("OpenLigaDB")?.supports).toEqual([]);

    const configuredStrikerContext = makeContext({
      strikerApiKey: "mock-striker-key",
      http: vi.fn(async () => ({ status: "empty" as const, httpStatus: 200 })),
    }).context;
    const configuredStriker = createOracleSourceAdapters({
      ...options,
      context_for_source: () => configuredStrikerContext,
    }).find((adapter) => adapter.source_name === "StrikerAPI");
    expect(configuredStriker?.credentials_available).toBe(true);

    const aliasedStrikerContext = makeContext({
      strikerApiKeyAlias: { name: "STRIKERAPI_KEY", value: "mock-striker-alias" },
      http: vi.fn(async () => ({ status: "empty" as const, httpStatus: 200 })),
    }).context;
    const aliasedStriker = createOracleSourceAdapters({
      ...options,
      context_for_source: () => aliasedStrikerContext,
    }).find((adapter) => adapter.source_name === "StrikerAPI");
    expect(aliasedStriker?.credentials_available).toBe(true);

    const configuredPitchContext = makeContext({
      pitchApiKey: "mock-pitch-key",
      http: vi.fn(async () => ({ status: "empty" as const, httpStatus: 200 })),
    }).context;
    const configuredPitch = createOracleSourceAdapters({
      ...options,
      context_for_source: () => configuredPitchContext,
    }).find((adapter) => adapter.source_name === "PitchAPI");
    expect(configuredPitch?.credentials_available).toBe(true);

    const keyedContext = makeContext({
      bzzoiroKey: "mock-bzzoiro-key",
      http: async () => ({ status: "empty", httpStatus: 200 }),
    }).context;
    const keyedBzzoiro = createOracleSourceAdapters({
      ...options,
      context_for_source: () => keyedContext,
    }).find((adapter) => adapter.source_name === "Bzzoiro");
    expect(keyedBzzoiro?.credentials_available).toBe(true);
    expect(keyedBzzoiro?.supports).toContain("team_xG");
    expect(keyedBzzoiro?.supports).toContain("team_xGA");
  });

  it("keeps StrikerAPI and PitchAPI eligible for ESPN minute-precision future kickoffs", () => {
    const match: MatchStatsQuery = {
      ...API_MATCH,
      date: "2026-09-02T19:00Z",
      state: "pre",
    };
    const { context } = makeContext({
      strikerApiKey: "mock-striker-key",
      pitchApiKey: "mock-pitch-key",
      http: vi.fn(async () => ({ status: "empty" as const, httpStatus: 200 })),
    });
    const adapters = createOracleSourceAdapters({
      fixture: FIXTURE,
      match,
      context_for_source: () => context,
      now: () => NOW,
    });
    const byName = new Map(adapters.map((adapter) => [adapter.source_name, adapter]));

    expect(byName.get("StrikerAPI")?.credentials_available).toBe(true);
    expect(byName.get("StrikerAPI")?.supports).toContain("team_xG");
    expect(byName.get("PitchAPI")?.credentials_available).toBe(true);
    expect(byName.get("PitchAPI")?.supports).toContain("team_xG");
  });

  it("passes Bzzoiro match xG and xGA through a fully mocked HTTP boundary", async () => {
    const { context, calls } = makeContext({
      bzzoiroKey: "mock-bzzoiro-key",
      http: async (url) => url.includes("/events/?")
        ? {
            status: "ok",
            httpStatus: 200,
            data: { results: [{
              id: 771122,
              event_date: API_MATCH.date,
              home_team: { name: "Arsenal FC" },
              away_team: { name: "Chelsea" },
            }] },
          }
        : {
            status: "ok",
            httpStatus: 200,
            data: { stats: {
              home: { xg: { actual: 1.42 } },
              away: { xg: { actual: 0.87 } },
            } },
          },
    });
    const adapter = adapterFor("Bzzoiro", API_MATCH, context);
    const result = await ask(adapter, ["team_xG", "team_xGA"]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(result.fields.team_xGA?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.42, 0.87]);
    expect(observationsFor(result, "team_xGA")?.map(({ value }) => value)).toEqual([0.87, 1.42]);
    expect(observationsFor(result, "team_xG")?.[0].provenance).toMatchObject({
      source_name: "Bzzoiro",
      measurement_basis: "match_observation",
      timestamp: "2026-08-21T20:15:00.000Z",
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("/events/?date_from=");
    expect(calls[1].url).toContain("/events/771122/stats/");
    expect(calls.every(({ options: requestOptions }) => requestOptions?.signal instanceof AbortSignal)).toBe(true);
    expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("passes API-Football xG, xGA, and match corners through a fully mocked HTTP boundary", async () => {
    const { context, calls } = makeContext({
      apiKey: "mock-api-key",
      http: async (url) => {
        expect(url).toContain("/fixtures/statistics?fixture=88001");
        return {
          status: "ok",
          httpStatus: 200,
          data: {
            response: [
              {
                team: { name: "Arsenal" },
                statistics: [
                  { type: "Expected Goals (xG)", value: "1.42" },
                  { type: "Expected Goals Against (xGA)", value: "0.91" },
                  { type: "Corner Kicks", value: "6" },
                ],
              },
              {
                team: { name: "Chelsea" },
                statistics: [
                  { type: "Expected Goals (xG)", value: "0.87" },
                  { type: "Expected Goals Against (xGA)", value: "1.42" },
                  { type: "Corner Kicks", value: "3" },
                ],
              },
            ],
          },
        };
      },
    });
    const adapter = adapterFor("API-Football", API_MATCH, context);
    const result = await ask(adapter, ["team_xG", "team_xGA", "raw_corner_count"]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(result.fields.team_xGA?.status).toBe("observed");
    expect(result.fields.raw_corner_count?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.42, 0.87]);
    expect(observationsFor(result, "team_xGA")?.map(({ value }) => value)).toEqual([0.91, 1.42]);
    expect(observationsFor(result, "raw_corner_count")?.map(({ value }) => value)).toEqual([6, 3]);
    expect(observationsFor(result, "team_xG")?.[0].provenance).toMatchObject({
      source_name: "API-Football",
      measurement_basis: "match_observation",
      timestamp: "2026-08-21T20:15:00.000Z",
    });
    expect(observationsFor(result, "team_xG")?.[0].provenance).not.toHaveProperty("fetch_method");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/fixtures/statistics");
    expect(calls[0].options?.timeoutMs).toBe(500);
    expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
    expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("keeps API-Football pre-match averages distinct from raw match corner counts", async () => {
    const preMatch: MatchStatsQuery = { ...API_MATCH, state: "pre" };
    const { context } = makeContext({
      apiKey: "mock-api-key",
      http: async (url) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^\/v3(?=\/|$)/, "");
        const search = parsed.searchParams;
        if (path === "/teams") {
          const name = search.get("search") ?? "";
          const id = name === "Arsenal" ? 35 : name === "Chelsea" ? 49 : 0;
          return {
            status: "ok",
            httpStatus: 200,
            data: { response: [{ team: { id, name } }] },
          };
        }
        if (path === "/teams/statistics") {
          const id = Number(search.get("team"));
          const name = id === 35 ? "Arsenal" : "Chelsea";
          const goals = id === 35 ? 10 : 8;
          const xg = id === 35 ? 8 : 6;
          const corners = id === 35 ? 25 : 15;
          return {
            status: "ok",
            httpStatus: 200,
            data: {
              response: [{
                team: { id, name },
                season: 2026,
                statistics: [
                  { type: "Games", value: 5 },
                  { type: "Goals", value: goals },
                  { type: "Expected Goals (xG)", value: xg },
                  { type: "Corner Kicks", value: corners },
                ],
              }],
            },
          };
        }
        if (path === "/fixtures" && search.has("last")) {
          return { status: "ok", httpStatus: 200, data: { response: [] } };
        }
        return { status: "not-found", httpStatus: 404 };
      },
    });
    const adapter = adapterFor("API-Football", preMatch, context);
    const result = await ask(adapter, ["team_xG", "corner_average_per_game", "raw_corner_count"]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(result.fields.corner_average_per_game?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.6, 1.2]);
    expect(observationsFor(result, "corner_average_per_game")?.map(({ value }) => value)).toEqual([5, 3]);
    expect(observationsFor(result, "corner_average_per_game")?.[0].measurement_basis).toBe("season_average");
    expect(adapter.supports).not.toContain("raw_corner_count");
    expect(result.fields.raw_corner_count).toMatchObject({
      status: "exhausted",
      n_a_reason: "no-eligible-sources",
    });
  });

  it("passes Understat match xG and xGA through the same canonical boundary", async () => {
    const teamsData = { h: { title: "Arsenal" }, a: { title: "Chelsea" } };
    const shotsData = [
      { h_a: "h", xG: 0.6, result: "Goal" },
      { h_a: "h", xG: 0.5, result: "SavedShot" },
      { h_a: "a", xG: 0.3, result: "MissedShots" },
    ];
    const html = `<script>var teamsData = JSON.parse('${JSON.stringify(teamsData)}');var shotsData = JSON.parse('${JSON.stringify(shotsData)}');</script>`;
    const { context, calls } = makeContext({
      http: async (url, requestOptions) => {
        expect(url).toBe("https://understat.com/match/88002");
        expect(requestOptions?.text).toBe(true);
        return { status: "ok", httpStatus: 200, data: html };
      },
    });
    const adapter = adapterFor("Understat", UNDERSTAT_MATCH, context);
    const result = await ask(adapter, ["team_xG", "team_xGA", "goals_scored"]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(result.fields.team_xGA?.status).toBe("observed");
    expect(result.fields.goals_scored?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.1, 0.3]);
    expect(observationsFor(result, "team_xGA")?.map(({ value }) => value)).toEqual([0.3, 1.1]);
    expect(observationsFor(result, "goals_scored")?.map(({ value }) => value)).toEqual([1, 0]);
    expect(observationsFor(result, "team_xG")?.[0].provenance.measurement_basis).toBe("match_observation");
    expect(calls).toHaveLength(1);
    expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("labels Understat's pre-match history as a season average", async () => {
    const history = [{
      isResult: true,
      datetime: "2026-08-10 15:00:00",
      h: { title: "Arsenal" },
      a: { title: "Chelsea" },
      goals: { h: "2", a: "1" },
      xG: { h: "1.4", a: "0.7" },
    }];
    const html = `<script>var datesData = JSON.parse('${JSON.stringify(history)}');</script>`;
    const { context } = makeContext({
      http: async () => ({ status: "ok", httpStatus: 200, data: html }),
    });
    const adapter = adapterFor("Understat", { ...UNDERSTAT_MATCH, state: "pre" }, context);
    const result = await ask(adapter, ["team_xG", "team_xGA"]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.4, 0.7]);
    expect(observationsFor(result, "team_xGA")?.map(({ value }) => value)).toEqual([0.7, 1.4]);
    expect(observationsFor(result, "team_xG")?.[0].measurement_basis).toBe("season_average");
  });

  it.each([401, 200] as const)("passes PitchAPI pre-match averages through canonical observations when API-Football rejects with HTTP %i", async (apiFootballStatus) => {
    const preMatch: MatchStatsQuery = {
      ...API_MATCH,
      date: "2026-09-02T19:00:00.000Z",
      state: "pre",
    };
    const target = {
      id: "pitch-adapter-target",
      time_utc: preMatch.date,
      status: "scheduled",
      league: { id: "pitch-adapter-league", season: "2026" },
      home_team: { id: "pitch-home", name: "Arsenal" },
      away_team: { id: "pitch-away", name: "Chelsea" },
    };
    const history = [
      {
        id: "pitch-adapter-arsenal-prev",
        time_utc: "2026-08-10T12:00:00.000Z",
        status: "played",
        league: { season: "2026" },
        home_team: { id: "pitch-home", name: "Arsenal" },
        away_team: { id: "pitch-liverpool", name: "Liverpool" },
        score_home: 2,
        score_away: 1,
      },
      {
        id: "pitch-adapter-chelsea-prev",
        time_utc: "2026-08-11T12:00:00.000Z",
        status: "finished",
        league: { season: "2026" },
        home_team: { id: "pitch-fulham", name: "Fulham" },
        away_team: { id: "pitch-away", name: "Chelsea" },
        score_home: 1,
        score_away: 0,
      },
      target,
    ];
    const statsById: Record<string, {
      home: number;
      away: number;
      homeCorners: number;
      awayCorners: number;
    }> = {
      "pitch-adapter-arsenal-prev": { home: 1.25, away: 0.6, homeCorners: 5, awayCorners: 3 },
      "pitch-adapter-chelsea-prev": { home: 0.7, away: 1.1, homeCorners: 8, awayCorners: 4 },
    };
    const { context, calls } = makeContext({
      apiKey: "mock-api-football-key",
      pitchApiKey: "mock-pitch-key",
      http: async (url) => {
        if (url.includes("api-football-v1.p.rapidapi.com")) {
          return apiFootballStatus === 200
            ? {
                status: "ok" as const,
                httpStatus: 200,
                data: {
                  results: 0,
                  response: [],
                  errors: [{ info: "This endpoint is not available on your current plan" }],
                },
              }
            : { status: "http-error" as const, httpStatus: 401, body: "Invalid API key" };
        }
        if (url.includes("/date/")) {
          return {
            status: "ok",
            httpStatus: 200,
            data: { data: { date: "2026-09-02", matches: [target] } },
          };
        }
        if (url.includes("/leagues/pitch-adapter-league/matches")) {
          return {
            status: "ok",
            httpStatus: 200,
            data: { data: { league: { id: "pitch-adapter-league", season: "2026" }, matches: history } },
          };
        }
        const id = Object.keys(statsById).find((candidate) => url.includes(`/matches/${candidate}/stats`));
        const values = id ? statsById[id] : null;
        const fixture = id ? history.find((row) => row.id === id) : null;
        if (!id || !values || !fixture) return { status: "not-found", httpStatus: 404 };
        return {
          status: "ok",
          httpStatus: 200,
          data: {
            data: {
              match_id: id,
              home_team: fixture.home_team,
              away_team: fixture.away_team,
              periods: [{
                period: "Match",
                groups: [
                  {
                    group_name: "Expected goals",
                    items: [{
                      key: "expected_goals",
                      home: String(values.home),
                      away: String(values.away),
                    }],
                  },
                  {
                    group_name: "Attacking",
                    items: [{
                      key: "corners",
                      home: String(values.homeCorners),
                      away: String(values.awayCorners),
                    }],
                  },
                ],
              }],
            },
          },
        };
      },
    });
    const adapter = adapterFor("PitchAPI", preMatch, context, MAX_HISTORY_SOURCE_TIMEOUT_MS);
    const result = await ask(adapter, [
      "team_xG",
      "team_xGA",
      "goals_scored",
      "goals_conceded",
      "corner_average_per_game",
    ]);

    expect(result.fields.team_xG?.status).toBe("observed");
    expect(result.fields.team_xGA?.status).toBe("observed");
    expect(result.fields.goals_scored?.status).toBe("observed");
    expect(result.fields.goals_conceded?.status).toBe("observed");
    expect(result.fields.corner_average_per_game?.status).toBe("observed");
    expect(observationsFor(result, "team_xG")?.map(({ value }) => value)).toEqual([1.25, 1.1]);
    expect(observationsFor(result, "team_xGA")?.map(({ value }) => value)).toEqual([0.6, 0.7]);
    expect(observationsFor(result, "team_xG")?.[0].measurement_basis).toBe("season_average");
    expect(observationsFor(result, "team_xG")?.map(({ provenance }) => provenance.sample_size)).toEqual([1, 1]);
    expect(observationsFor(result, "team_xGA")?.map(({ provenance }) => provenance.sample_size)).toEqual([1, 1]);

    const goalsScored = observationsFor(result, "goals_scored");
    const goalsConceded = observationsFor(result, "goals_conceded");
    const corners = observationsFor(result, "corner_average_per_game");
    expect(goalsScored?.map(({ value }) => value)).toEqual([2, 0]);
    expect(goalsConceded?.map(({ value }) => value)).toEqual([1, 1]);
    expect(goalsScored?.every(({ unit, measurement_basis }) =>
      unit === "goals" && measurement_basis === "season_average",
    )).toBe(true);
    expect(goalsConceded?.every(({ unit, measurement_basis }) =>
      unit === "goals" && measurement_basis === "season_average",
    )).toBe(true);
    expect(corners?.map(({ value }) => value)).toEqual([5, 4]);
    expect(corners?.every(({ unit, measurement_basis }) =>
      unit === "corners_per_game" && measurement_basis === "season_average",
    )).toBe(true);
    expect([...(goalsScored ?? []), ...(goalsConceded ?? []), ...(corners ?? [])]
      .map(({ provenance }) => provenance.sample_size)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(calls.every(({ options }) =>
      (options?.timeoutMs ?? MAX_SOURCE_TIMEOUT_MS) <= MAX_SOURCE_TIMEOUT_MS,
    )).toBe(true);

    // Put a 401-rejected provider ahead of PitchAPI, then run the successful
    // PitchAPI response through the production merger and the ESPN shot gate.
    clearPitchApiCachesForTests();
    resetOracleStatsServiceForTests();
    const identity = canonicalIdentityForStatsQuery(preMatch);
    const rejectedAdapter = adapterFor(
      "API-Football",
      preMatch,
      context,
      MAX_SOURCE_TIMEOUT_MS,
      identity,
    );
    const pipelineAdapter = adapterFor(
      "PitchAPI",
      preMatch,
      context,
      MAX_HISTORY_SOURCE_TIMEOUT_MS,
      identity,
    );
    const pipelineResult = await fetchOracleStats(preMatch, {
      provider_adapters: [rejectedAdapter, pipelineAdapter],
      force: true,
      global_deadline_ms: 1_000,
    });

    expect(pipelineResult.stats?.home.xg).toBe(1.25);
    expect(pipelineResult.stats?.away.xg).toBe(1.1);
    expect(pipelineResult.lifecycle.team_xG).toMatchObject({ status: "observed" });
    expect(pipelineResult.lifecycle.team_xG?.failures).toContainEqual({
      source_name: "API-Football",
      reason: "provider-access-denied",
    });
    expect(pipelineResult.attempts).toContainEqual(expect.objectContaining({
      source: "API-Football",
      status: "error",
      reason: "provider-access-denied",
    }));
    expect(pipelineResult.stats?.metadata.fieldSources).toMatchObject({
      home: { xg: "PitchAPI", xga: "PitchAPI" },
      away: { xg: "PitchAPI", xga: "PitchAPI" },
    });
    expect(pipelineResult.stats?.metadata.fieldMeasurementBasis).toMatchObject({
      home: { xg: "season_average", xga: "season_average" },
      away: { xg: "season_average", xga: "season_average" },
    });

    const { deepStats } = buildRealLambdas(
      engineFixtureForMatch(preMatch),
      null,
      {
        home: espnShotProfile(identity.canonical_home_team_id),
        away: espnShotProfile(identity.canonical_away_team_id),
      },
      pipelineResult.stats,
    );
    expect(deepStats.provenance?.advancedEvidence).toMatchObject({
      minimumPerTeam: 2,
      requiredTotal: 4,
      observedTotal: 6,
      qualified: true,
      home: { xg: true, xga: true, shots: true },
      away: { xg: true, xga: true, shots: true },
    });
    expect(deepStats.provenance?.fields.home.xg?.sourceNames).toEqual(["PitchAPI"]);
    expect(deepStats.provenance?.fields.home.xga?.sourceNames).toEqual(["PitchAPI"]);
    expect(deepStats.provenance?.fields.home.shots?.sourceNames).toEqual(["ESPN"]);
  });

  it("does not create canonical stats adapters for deregistered providers", () => {
    const { context } = makeContext({ http: vi.fn(async () => ({
      status: "ok" as const,
      httpStatus: 200,
      data: {},
    })) });
    const names = getOracleSourceNames();
    const adapters = createOracleSourceAdapters({
      fixture: FIXTURE,
      match: API_MATCH,
      context_for_source: () => context,
    });

    expect(names).not.toContain("FBref");
    expect(names).not.toContain("TheSportsDB");
    expect(adapters.some(({ source_name }) => source_name === "FBref" || source_name === "TheSportsDB"))
      .toBe(false);
  });

  it.each([
    {
      name: "timeout",
      source: "API-Football" as const,
      match: API_MATCH,
      field: "team_xG" as const,
      apiKey: "mock-api-key",
      result: { status: "timeout", httpStatus: null } as HttpResult,
      expected: "timeout" as const,
    },
    {
      name: "environment unreachable",
      source: "Understat" as const,
      match: UNDERSTAT_MATCH,
      field: "team_xG" as const,
      apiKey: undefined,
      result: { status: "network-error", httpStatus: null } as HttpResult,
      expected: "environment-unreachable" as const,
    },
  ])("maps $name to an exhausted eligible-source attempt", async ({ source, match, field, result: httpResult, expected, apiKey }) => {
    const { context, calls } = makeContext({ apiKey, http: async () => httpResult });
    const adapter = adapterFor(source, match, context);
    const final = await ask(adapter, [field]);

    expect(final.fields[field]?.status).toBe("exhausted");
    expect(failureReasons(final, field)).toContain(expected);
    expect(calls).toHaveLength(1);
    expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("keeps a real-source timeout deferred until eligible fallback work also resolves", async () => {
    vi.useFakeTimers();
    const { context } = makeContext({
      http: (_url, requestOptions) => new Promise<HttpResult>((_resolve, reject) => {
        if (requestOptions?.signal?.aborted) {
          reject(new Error("request aborted"));
          return;
        }
        requestOptions?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), {
          once: true,
        });
      }),
    });
    const understat = adapterFor("Understat", UNDERSTAT_MATCH, context, 10);
    const fallback: MockSourceAdapter = {
      source_name: "PendingFallback",
      supports: ["team_xG"],
      speed_tier: "slow",
      reliability: 0.5,
      credentials_available: true,
      timeout_ms: 15,
      fetch: async () => new Promise<MockSourceAdapterResponse>(() => undefined),
    };
    const handle = createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [understat, fallback], { global_deadline_ms: 5 });

    await vi.advanceTimersByTimeAsync(5);
    const initial = await handle.initial;
    expect(initial.initial_deadline_expired).toBe(true);
    expect(initial.fields.team_xG?.status).toBe("deferred");

    await vi.advanceTimersByTimeAsync(30);
    const completed = await handle.completion;
    expect(completed.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(completed, "team_xG")).toContain("timeout");
  });

  it("rejects an Understat page with a different fixture identity", async () => {
    const teamsData = { h: { title: "Liverpool" }, a: { title: "Chelsea" } };
    const shotsData = [{ h_a: "h", xG: 1.2, result: "Goal" }];
    const html = `<script>var teamsData = JSON.parse('${JSON.stringify(teamsData)}');var shotsData = JSON.parse('${JSON.stringify(shotsData)}');</script>`;
    const { context } = makeContext({
      http: async () => ({ status: "ok", httpStatus: 200, data: html }),
    });
    const result = await ask(adapterFor("Understat", UNDERSTAT_MATCH, context), ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("identity-mismatch");
  });

  it.each([401, 402] as const)(
    "marks API-Football HTTP %i as provider-access-denied and exhausts only that source attempt",
    async (httpStatus) => {
      const { context, calls } = makeContext({
        apiKey: "mock-api-key",
        http: async () => ({
          status: "http-error",
          httpStatus,
          body: httpStatus === 401 ? "Invalid API key" : "Plan access required",
        }),
      });
      const result = await ask(adapterFor("API-Football", API_MATCH, context), ["team_xG"]);

      expect(result.fields.team_xG?.status).toBe("exhausted");
      expect(failureReasons(result, "team_xG")).toContain("provider-access-denied");
      expect(result.fields.team_xG?.failures).toContainEqual({
        source_name: "API-Football",
        reason: "provider-access-denied",
      });
      expect(calls).toHaveLength(1);
      expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    },
  );

  it("classifies an HTTP-200 API-Football provider error envelope as a provider failure", async () => {
    const { context, calls } = makeContext({
      apiKey: "mock-api-key",
      http: async () => ({
        status: "ok",
        httpStatus: 200,
        data: { errors: [{ info: "Provider statistics are temporarily unavailable" }], response: [] },
      }),
    });
    const result = await ask(adapterFor("API-Football", API_MATCH, context), ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("environment-unreachable");
    expect(failureReasons(result, "team_xG")).not.toContain("provider-no-data");
    expect(calls).toHaveLength(1);
  });

  it("classifies API-Football 403 as an eligible attempt without a diagnostic retry", async () => {
    const { context, calls } = makeContext({
      apiKey: "mock-api-key",
      http: async () => ({
        status: "http-error",
        httpStatus: 403,
        body: "Invalid API key",
      }),
    });
    const result = await ask(adapterFor("API-Football", API_MATCH, context), ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("environment-unreachable");
    expect(calls).toHaveLength(1);
    expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("rejects an API-Football statistics payload whose teams do not match the fixture", async () => {
    const { context } = makeContext({
      apiKey: "mock-api-key",
      http: async () => ({
        status: "ok",
        httpStatus: 200,
        data: {
          response: [
            { team: { name: "Liverpool" }, statistics: [{ type: "Expected Goals (xG)", value: "1.5" }] },
            { team: { name: "Chelsea" }, statistics: [{ type: "Expected Goals (xG)", value: "0.8" }] },
          ],
        },
      }),
    });
    const result = await ask(adapterFor("API-Football", API_MATCH, context), ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("identity-mismatch");
  });

  it("treats a missing API-Football credential as ineligible and makes no request", async () => {
    const { context, calls } = makeContext({ http: vi.fn(async () => ({
      status: "ok" as const,
      httpStatus: 200,
      data: { response: [] },
    })) });
    const adapter = adapterFor("API-Football", API_MATCH, context);
    expect(adapter.credentials_available).toBe(false);

    const result = await ask(adapter, ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("credential-unavailable");
    expect(calls).toHaveLength(0);
  });

  it("does not advertise out-of-scope Understat coverage as an eligible source", () => {
    const { context } = makeContext({ http: vi.fn(async () => ({
      status: "ok" as const,
      httpStatus: 200,
      data: {},
    })) });
    const adapter = adapterFor("Understat", { ...UNDERSTAT_MATCH, leagueSlug: "uefa.champions" }, context);
    expect(adapter.supports).toEqual([]);
  });

  it("binds each concrete adapter to its resolved canonical fixture", async () => {
    const { context, calls } = makeContext({ http: vi.fn(async () => ({
      status: "ok" as const,
      httpStatus: 200,
      data: { response: [] },
    })) });
    const adapter = adapterFor("API-Football", API_MATCH, context);
    const result = await adapter.fetch({
      fixture: { ...FIXTURE, canonical_event_id: "another-event" },
      fields: ["team_xG"],
    }, { signal: new AbortController().signal });

    expect(result).toEqual({ kind: "failure", reason: "identity-mismatch" });
    expect(calls).toHaveLength(0);
  });
});

describe("authorized Python scraper adapter skeletons", () => {
  it.each(["soccerdata", "qiuxiaoce"] as const)(
    "tags %s observations with the explicit Python scraper provenance",
    async (toolName) => {
      const runnerCalls: unknown[] = [];
      const runner: PythonScraperRunner = async (request) => {
        runnerCalls.push(request);
        const { fixture, fields } = request;
        return {
          kind: "observations",
          observations: fields.includes("team_xG") ? [{
            metric: "team_xG",
            value: 1.37,
            unit: "goals",
            measurement_basis: "season_average",
            subject: {
              entity_type: "team",
              canonical_team_id: fixture.canonical_home_team_id,
              canonical_competition_id: fixture.canonical_competition_id,
              canonical_event_id: fixture.canonical_event_id,
              home_away_orientation: "home",
            },
            provenance: {
              source_name: "runner-supplied-name-is-replaced",
              timestamp: "2026-08-21T20:15:00Z",
              as_of_date: "2026-08-21",
              measurement_basis: "season_average",
              sample_size: null,
            },
          }] : [],
        };
      };
      const adapter = toolName === "soccerdata"
        ? createSoccerdataAdapter({ supports: ["team_xG"], runner })
        : createQiuxiaoceAdapter({ supports: ["team_xG"], runner });
      const result = await ask(adapter, ["team_xG"]);
      const observations = observationsFor(result, "team_xG");

      expect(result.fields.team_xG?.status).toBe("observed");
      expect(runnerCalls).toHaveLength(1);
      expect(runnerCalls[0]).toMatchObject({
        fixture: FIXTURE,
        fields: ["team_xG"],
        signal: expect.any(AbortSignal),
      });
      expect(observations?.[0].provenance).toMatchObject({
        source_name: toolName,
        fetch_method: "python_scraper",
        measurement_basis: "season_average",
      });
      expect((globalThis.fetch as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    },
  );

  it("does not emit a Python observation without complete provenance to tag", async () => {
    const adapter = createSoccerdataAdapter({
      supports: ["team_xG"],
      runner: async () => ({
        kind: "observations",
        observations: [{ metric: "team_xG", value: 1.2 }],
      }),
    });
    const result = await ask(adapter, ["team_xG"]);

    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("provider-no-data");
  });

  it("keeps both adapters inert until capabilities are explicitly configured", () => {
    const adapters = createPythonBypassAdapters();
    expect(adapters.map(({ source_name }) => source_name)).toEqual(["soccerdata", "qiuxiaoce"]);
    expect(adapters.every(({ supports }) => supports.length === 0)).toBe(true);
  });

  it("maps an unconfigured but eligible Python runner to environment-unreachable", async () => {
    const adapter = createSoccerdataAdapter({ supports: ["team_xG"] });
    const result = await ask(adapter, ["team_xG"]);
    expect(result.fields.team_xG?.status).toBe("exhausted");
    expect(failureReasons(result, "team_xG")).toContain("environment-unreachable");
  });
});
