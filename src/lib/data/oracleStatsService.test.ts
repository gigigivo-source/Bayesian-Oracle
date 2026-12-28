import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceContext, SourceHandler } from "./sources/context";
import type { PartialTeamStats } from "./types";

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  failAll: false,
  failWith403: false,
  payloads: {
    SportScore: {
      home: {
        goals: 2, xg: 1.3, xga: 0.7, goalsConceded: 1, corners: 7,
        avgCornersPerGame: 5.2, shots: 11, possession: 56, cleanSheet: false,
      },
      away: {
        goals: 1, xg: 0.9, xga: 1.3, goalsConceded: 2, corners: 4,
        avgCornersPerGame: 4.1, shots: 8, possession: 44, cleanSheet: false,
      },
    },
    Understat: {
      home: {
        goals: 20, xg: 1.8, xga: 1.5, goalsConceded: 10, corners: 99,
        avgCornersPerGame: 9.9, shots: 99, possession: 70, cleanSheet: true,
      },
      away: {
        goals: 10, xg: 1.1, xga: 1.8, goalsConceded: 20, corners: 88,
        avgCornersPerGame: 8.8, shots: 88, possession: 30, cleanSheet: true,
      },
    },
  } as Record<string, { home: PartialTeamStats; away: PartialTeamStats }>,
}));

const historyMocks = vi.hoisted(() => ({
  loadHistoricalMatches: vi.fn(),
}));

vi.mock("./historical", () => ({
  loadHistoricalMatches: historyMocks.loadHistoricalMatches,
}));

vi.mock("./sources", () => {
  const makeHandler = (sourceName: "SportScore" | "Understat"): SourceHandler => ({
    name: sourceName,
    capabilities: [
      "goals", "xg", "xga", "goalsConceded", "corners", "avgCornersPerGame",
      "shots", "possession", "cleanSheet",
    ],
    available: () => true,
    fetch: async (_match, context: SourceContext) => {
      harness.calls.push(sourceName);
      const response = await context.http(`https://mock-provider.invalid/${sourceName}`);
      if (response.status !== "ok" || harness.failAll) return null;
      const payload = harness.payloads[sourceName];
      return {
        home: { ...payload.home },
        away: { ...payload.away },
      };
    },
  });

  const sportScore = makeHandler("SportScore");
  const understat = makeHandler("Understat");
  return {
    SOURCE_HANDLERS: { SportScore: sportScore, Understat: understat },
    REGISTERED_SOURCES: ["SportScore", "Understat"],
  };
});

import {
  canonicalIdentityForStatsQuery,
  fetchOracleStats,
  hasIncompleteOracleStatsLifecycle,
  ORACLE_TEAM_METRIC_FIELDS,
  oracleOrchestrator,
  oracleSourcePriority,
  oracleStatsCacheKey,
  peekOracleStats,
  resetOracleStatsServiceForTests,
  type OracleStatsProviderAdapter,
} from "./oracleStatsService";
import type { OracleVersionedResult } from "./oracleOrchestrator";
import type { CanonicalFixtureFieldStates } from "./oracleContract";
import type { MatchStatsQuery } from "./types";

const QUERY: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:match-42",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "pre",
};

beforeEach(() => {
  resetOracleStatsServiceForTests();
  harness.calls.length = 0;
  harness.failAll = false;
  harness.failWith403 = false;
  historyMocks.loadHistoricalMatches.mockReset().mockResolvedValue({ matches: [] });
  vi.stubEnv("SOCCERDATA_BYPASS_URL", "");
  vi.stubEnv("QIUXIAOCE_BYPASS_URL", "");
  vi.stubGlobal("fetch", vi.fn(async () => harness.failWith403
    ? new Response("Forbidden", { status: 403 })
    : new Response("{\"ok\":true}", { status: 200 })));
});

afterEach(() => {
  vi.restoreAllMocks();
  resetOracleStatsServiceForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function settledOracleLifecycle(): CanonicalFixtureFieldStates {
  return Object.fromEntries(ORACLE_TEAM_METRIC_FIELDS.map((metric) => [metric, {
    status: "exhausted",
    metric,
    n_a_reason: "all-eligible-sources-exhausted",
    failures: [],
  }])) as unknown as CanonicalFixtureFieldStates;
}

describe("oracle stats cache lifecycle eligibility", () => {
  it("caches only after every requested field is terminal", () => {
    const settled = settledOracleLifecycle();
    expect(hasIncompleteOracleStatsLifecycle(settled)).toBe(false);

    const withDeferredField = {
      ...settled,
      team_xG: {
        status: "deferred",
        metric: "team_xG",
        reason: "global-deadline-expired",
        pending_source_names: ["StatsBomb"],
        failures: [],
      },
    } as unknown as CanonicalFixtureFieldStates;
    expect(hasIncompleteOracleStatsLifecycle(withDeferredField)).toBe(true);

    const observedButStillPending = {
      ...settled,
      team_xG: {
        status: "observed",
        metric: "team_xG",
        observations: [{}],
        failures: [],
        pending_source_names: ["Understat"],
      },
    } as unknown as CanonicalFixtureFieldStates;
    expect(hasIncompleteOracleStatsLifecycle(observedButStillPending)).toBe(true);

    const missingField = { ...settled };
    delete (missingField as Partial<CanonicalFixtureFieldStates>).goals_scored;
    expect(hasIncompleteOracleStatsLifecycle(missingField)).toBe(true);
  });
});

describe("oracleStatsService production compatibility path", () => {
  it("maps fixture-local canonical identity and merges strict lifecycle with legacy fields", async () => {
    const askSpy = vi.spyOn(oracleOrchestrator, "ask");
    expect(canonicalIdentityForStatsQuery(QUERY)).toEqual({
      canonical_competition_id: "competition:eng-1",
      canonical_event_id: "event:eng-1:espn-match-42",
      canonical_home_team_id: "team:eng-1:arsenal",
      canonical_away_team_id: "team:eng-1:chelsea",
    });
    expect(oracleStatsCacheKey({ ...QUERY, date: "2026-08-22T19:00:00.000Z" }))
      .not.toBe(oracleStatsCacheKey(QUERY));
    expect(oracleStatsCacheKey({ ...QUERY, homeTeam: "Manchester City" }))
      .not.toBe(oracleStatsCacheKey(QUERY));

    const result = await fetchOracleStats(QUERY, { global_deadline_ms: 500 });

    expect(askSpy).toHaveBeenCalledOnce();
    expect(result.stats?.home.xg).toBe(1.3);
    expect(result.stats?.away.xg).toBe(0.9);
    expect(result.stats?.home.xga).toBe(0.7);
    expect(result.stats?.home.goals).toBe(2);
    expect(result.stats?.home.goalsConceded).toBe(1);
    expect(result.stats?.home.avgCornersPerGame).toBe(5.2);
    expect(result.stats?.home.shots).toBe(11);
    expect(result.stats?.home.possession).toBe(56);
    expect(result.stats?.home.cleanSheet).toBe(false);
    expect(result.stats?.home.corners).toBeNull();
    expect(result.stats?.metadata.sources).toEqual(["SportScore"]);
    expect(result.fieldSources.home).toMatchObject({
      xg: "SportScore",
      xga: "SportScore",
      goals: "SportScore",
      goalsConceded: "SportScore",
      avgCornersPerGame: "SportScore",
      shots: "SportScore",
      cleanSheet: "SportScore",
    });
    expect(result.lifecycle.team_xG).toMatchObject({ status: "conflicting", metric: "team_xG" });
    expect(result.lifecycle.corner_average_per_game).toMatchObject({
      status: "conflicting",
      metric: "corner_average_per_game",
    });
    expect(result.lifecycle.raw_corner_count).toMatchObject({
      status: "exhausted",
      n_a_reason: "provider-no-data",
    });
    expect(result.attempts.map(({ source }) => source)).toEqual([
      "SportScore", "Understat", "Oracle Academy",
    ]);
    expect(result.attempts.find(({ source }) => source === "SportScore")?.fields).toBeGreaterThan(0);
    expect(result.attempts.find(({ source }) => source === "Understat")?.fields).toBe(0);
    expect(result.attempts.find(({ source }) => source === "Oracle Academy")?.reason)
      .toBe("no-historical-baseline");
    expect(harness.calls.sort()).toEqual(["SportScore", "Understat"]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it("retries an empty canonical cache only when requested", async () => {
    const originalSportScore = harness.payloads.SportScore;
    const originalUnderstat = harness.payloads.Understat;
    harness.payloads.SportScore = { home: { shots: 1 }, away: { shots: 1 } };
    harness.payloads.Understat = { home: { shots: 1 }, away: { shots: 1 } };

    try {
      const first = await fetchOracleStats(QUERY, { force: true, global_deadline_ms: 500 });
      expect(first.stats?.home.shots).toBe(1);
      expect(first.lifecycle.team_xG?.status).toBe("exhausted");

      harness.calls.length = 0;
      const cached = await fetchOracleStats(QUERY, { global_deadline_ms: 500 });
      expect(cached.from_cache).toBe(true);
      expect(harness.calls).toHaveLength(0);

      const refreshed = await fetchOracleStats(QUERY, {
        global_deadline_ms: 500,
        refreshIfEmpty: true,
      });
      expect(refreshed.from_cache).toBe(false);
      expect(harness.calls).toHaveLength(2);
    } finally {
      harness.payloads.SportScore = originalSportScore;
      harness.payloads.Understat = originalUnderstat;
    }
  });

  it("reorders historical priority without excluding sources and keeps cache reads isolated", async () => {
    const prioritized = await fetchOracleStats(QUERY, {
      priority: ["Understat"],
      global_deadline_ms: 500,
    });

    expect(oracleSourcePriority(["Understat"])).toEqual(["Understat", "SportScore"]);
    expect(prioritized.stats?.home.xg).toBe(1.8);
    expect(prioritized.stats?.home.shots).toBe(99);
    expect(prioritized.stats?.metadata.sources).toEqual(["Understat"]);
    expect(prioritized.cacheKey).toBe(oracleStatsCacheKey(QUERY, { priority: ["Understat"] }));
    expect(prioritized.cacheKey).not.toBe(oracleStatsCacheKey(QUERY));

    const requestsAfterFetch = vi.mocked(fetch).mock.calls.length;
    const cached = peekOracleStats(QUERY, { priority: ["Understat"] });
    expect(cached?.from_cache).toBe(true);
    expect(cached?.stats?.home.xg).toBe(1.8);
    expect(await fetchOracleStats(QUERY, { priority: ["Understat"] })).toMatchObject({ from_cache: true });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(requestsAfterFetch);

    const refreshed = await fetchOracleStats(QUERY, {
      priority: ["Understat"],
      force: true,
      global_deadline_ms: 500,
    });
    expect(refreshed.from_cache).toBe(false);
    expect(refreshed.stats?.metadata.sources).toEqual(["Understat"]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(requestsAfterFetch + 2);

    if (cached?.stats) cached.stats.home.xg = 999;
    expect(peekOracleStats(QUERY, { priority: ["Understat"] })?.stats?.home.xg).toBe(1.8);
  });

  it("joins an active provider walk when a forced refresh arrives", async () => {
    const askSpy = vi.spyOn(oracleOrchestrator, "ask");
    let resolveCompletion!: (result: OracleVersionedResult) => void;
    const completion = new Promise<OracleVersionedResult>((resolve) => {
      resolveCompletion = resolve;
    });
    askSpy.mockReturnValue({ initial: completion, completion });

    const first = fetchOracleStats(QUERY, { global_deadline_ms: 500 });
    expect(askSpy).toHaveBeenCalledTimes(1);

    const forced = fetchOracleStats(QUERY, { force: true, global_deadline_ms: 500 });
    expect(askSpy).toHaveBeenCalledTimes(1);

    resolveCompletion({
      version: 2,
      fixture: canonicalIdentityForStatsQuery(QUERY),
      requested_fields: ORACLE_TEAM_METRIC_FIELDS,
      fields: {},
      initial_deadline_expired: false,
      circuit_breakers: {},
      produced_at_ms: Date.now(),
    } as OracleVersionedResult);

    const [firstResult, forcedResult] = await Promise.all([first, forced]);
    expect(firstResult.from_cache).toBe(false);
    expect(forcedResult.from_cache).toBe(false);
    expect(askSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to database-backed Academy goals after live sources fail", async () => {
    harness.failAll = true;
    historyMocks.loadHistoricalMatches.mockResolvedValue({
      matches: [
        {
          id: "eng.1|arsenal|liverpool|2026-08-01",
          homeTeam: "Arsenal",
          awayTeam: "Liverpool",
          leagueSlug: "eng.1",
          matchDate: "2026-08-01T00:00:00.000Z",
          homeGoals: 2,
          awayGoals: 0,
          competitionName: "Premier League",
          source: "database",
        },
        {
          id: "eng.1|brighton|arsenal|2026-08-15",
          homeTeam: "Brighton",
          awayTeam: "Arsenal",
          leagueSlug: "eng.1",
          matchDate: "2026-08-15T00:00:00.000Z",
          homeGoals: 1,
          awayGoals: 1,
          competitionName: "Premier League",
          source: "database",
        },
        {
          id: "eng.1|manchester-city|chelsea|2026-08-10",
          homeTeam: "Manchester City",
          awayTeam: "Chelsea",
          leagueSlug: "eng.1",
          matchDate: "2026-08-10T00:00:00.000Z",
          homeGoals: 2,
          awayGoals: 1,
          competitionName: "Premier League",
          source: "database",
        },
      ],
    });

    const result = await fetchOracleStats(QUERY, { force: true, global_deadline_ms: 500 });

    expect(result.stats?.home.goals).toBe(1.5);
    expect(result.stats?.home.goalsConceded).toBe(0.5);
    expect(result.stats?.away.goals).toBe(1);
    expect(result.stats?.away.goalsConceded).toBe(2);
    expect(result.stats?.metadata.sources).toEqual(["Oracle Academy"]);
    expect(result.fieldSources).toMatchObject({
      home: { goals: "Oracle Academy", goalsConceded: "Oracle Academy" },
      away: { goals: "Oracle Academy", goalsConceded: "Oracle Academy" },
    });
    expect(result.lifecycle.goals_scored).toMatchObject({ status: "observed", metric: "goals_scored" });
    expect(result.lifecycle.goals_conceded).toMatchObject({ status: "observed", metric: "goals_conceded" });
    expect(result.lifecycle.team_xG).toMatchObject({ status: "exhausted", metric: "team_xG" });
    expect(result.attempts.at(-1)).toMatchObject({
      source: "Oracle Academy",
      status: "ok",
      fields: 4,
    });
    expect(historyMocks.loadHistoricalMatches).toHaveBeenCalledWith(expect.objectContaining({
      layers: ["database"],
      leagueSlug: "eng.1",
    }));
    // The only fetch calls above are the stubbed live-provider HTTP boundary.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it("preserves explicit average basis and field sample sizes in canonical match metadata", async () => {
    const identity = canonicalIdentityForStatsQuery(QUERY);
    const observation = (
      metric: "team_xG" | "team_xGA",
      canonicalTeamId: string,
      orientation: "home" | "away",
      value: number,
    ) => ({
      metric,
      value,
      unit: "goals",
      measurement_basis: "average",
      subject: {
        entity_type: "team",
        canonical_team_id: canonicalTeamId,
        canonical_competition_id: identity.canonical_competition_id,
        canonical_event_id: identity.canonical_event_id,
        home_away_orientation: orientation,
      },
      provenance: {
        source_name: "point-in-time-average",
        timestamp: "2026-08-21T20:15:00.000Z",
        as_of_date: "2026-08-21",
        measurement_basis: "average",
        sample_size: 7,
      },
    });
    const adapter: OracleStatsProviderAdapter = {
      source_name: "point-in-time-average",
      supports: ["team_xG", "team_xGA"],
      speed_tier: "fast",
      reliability: 0.9,
      credentials_available: true,
      timeout_ms: 500,
      fetch: async () => ({
        kind: "observations",
        observations: [
          observation("team_xG", identity.canonical_home_team_id, "home", 1.3),
          observation("team_xGA", identity.canonical_home_team_id, "home", 0.8),
          observation("team_xG", identity.canonical_away_team_id, "away", 1.1),
          observation("team_xGA", identity.canonical_away_team_id, "away", 1.4),
        ],
      }),
    };

    const result = await fetchOracleStats(QUERY, {
      provider_adapters: [adapter],
      force: true,
      global_deadline_ms: 500,
    });

    expect(result.stats?.metadata.fieldMeasurementBasis).toEqual({
      home: { xg: "average", xga: "average" },
      away: { xg: "average", xga: "average" },
    });
    expect(result.stats?.metadata.fieldSampleSizes).toEqual({
      home: { xg: 7, xga: 7 },
      away: { xg: 7, xga: 7 },
    });
    expect(result.fieldSources).toEqual({
      home: { xg: "point-in-time-average", xga: "point-in-time-average" },
      away: { xg: "point-in-time-average", xga: "point-in-time-average" },
    });
  });

  it("reports a partial normalized payload as an error when a timeout yielded no canonical field", async () => {
    const adapter: OracleStatsProviderAdapter = {
      source_name: "partial-history-provider",
      supports: ["team_xG"],
      speed_tier: "fast",
      reliability: 0.9,
      credentials_available: true,
      timeout_ms: 500,
      legacy_payload: {
        home: { xg: 1.24 },
        away: { xg: 1.07 },
      },
      fetch: async () => ({
        kind: "observations",
        // The adapter payload collector sees normalized xG, but the response
        // contains no matching canonical team_xG observation to merge.
        observations: [{ metric: "team_xGA" }],
        field_failures: { team_xG: "timeout" },
      }),
    };

    const result = await fetchOracleStats(QUERY, {
      provider_adapters: [adapter],
      force: true,
      global_deadline_ms: 500,
    });

    expect(result.stats).toBeNull();
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "partial-history-provider",
      status: "error",
      fields: 0,
      detail: "provider returned normalized fields, but none won the compatibility merge",
      reason: "timeout",
    }));
  });

  it("keeps a partial source successful when one canonical field was observed despite another timeout", async () => {
    const identity = canonicalIdentityForStatsQuery(QUERY);
    const observation = (teamId: string, orientation: "home" | "away", value: number) => ({
      metric: "team_xG",
      value,
      unit: "goals",
      measurement_basis: "average",
      subject: {
        entity_type: "team",
        canonical_team_id: teamId,
        canonical_competition_id: identity.canonical_competition_id,
        canonical_event_id: identity.canonical_event_id,
        home_away_orientation: orientation,
      },
      provenance: {
        source_name: "partial-history-success",
        timestamp: "2026-08-21T20:15:00.000Z",
        as_of_date: "2026-08-21",
        measurement_basis: "average",
        sample_size: 4,
      },
    });
    const adapter: OracleStatsProviderAdapter = {
      source_name: "partial-history-success",
      supports: ["team_xG", "team_xGA"],
      speed_tier: "fast",
      reliability: 0.9,
      credentials_available: true,
      timeout_ms: 500,
      fetch: async () => ({
        kind: "observations",
        observations: [
          observation(identity.canonical_home_team_id, "home", 1.2),
          observation(identity.canonical_away_team_id, "away", 1.1),
        ],
        field_failures: { team_xGA: "timeout" },
      }),
    };

    const result = await fetchOracleStats(QUERY, {
      provider_adapters: [adapter],
      force: true,
      global_deadline_ms: 500,
    });

    expect(result.stats?.home.xg).toBe(1.2);
    expect(result.stats?.away.xg).toBe(1.1);
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "partial-history-success",
      status: "ok",
      fields: 2,
      reason: "timeout",
    }));
  });

  it("schedules a configured catalog source through the canonical stats lifecycle", async () => {
    harness.failAll = true;
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_URL", "https://sidecar.example.test/fotmob-stats");
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_TOKEN", "private-token");
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_METRICS", "team_xG");
    const identity = canonicalIdentityForStatsQuery(QUERY);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://sidecar.example.test/fotmob-stats") {
        return Response.json({
          source_id: "fotmob-live-api",
          feed: "canonical-match-stats",
          data: {
            kind: "observations",
            observations: [{
              metric: "team_xG",
              value: 1.25,
              unit: "goals",
              measurement_basis: "match_observation",
              subject: {
                entity_type: "team",
                canonical_team_id: identity.canonical_home_team_id,
                canonical_competition_id: identity.canonical_competition_id,
                canonical_event_id: identity.canonical_event_id,
                home_away_orientation: "home",
              },
              provenance: {
                source_name: "sidecar-claimed-source",
                timestamp: "2026-08-21T19:05:00.000Z",
                as_of_date: "2026-08-21",
                measurement_basis: "match_observation",
                sample_size: 1,
              },
            }],
          },
        });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchOracleStats(QUERY, { force: true, global_deadline_ms: 500 });

    expect(fetchMock).toHaveBeenCalledWith("https://sidecar.example.test/fotmob-stats", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer private-token" }),
    }));
    expect(result.stats?.home.xg).toBe(1.25);
    expect(result.stats?.metadata.sources).toEqual(["fotmob-live-api"]);
    expect(result.fieldSources.home.xg).toBe("fotmob-live-api");
    expect(result.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "fotmob-live-api", status: "ok", fields: 1 }),
    ]));
  });

  it("launches the Soccerdata Python bypass after a REST 403 and retains python_scraper provenance", async () => {
    harness.failWith403 = true;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      expect(url.searchParams.get("home")).toBe("Arsenal");
      expect(url.searchParams.get("away")).toBe("Chelsea");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        measurement_basis: "season_average",
        as_of_date: "2026-08-21",
        sample_size: 8,
        home: { team_xG: { value: 1.44, measurement_basis: "season_average", sample_size: 8 } },
        away: { team_xG: { value: 1.18, measurement_basis: "season_average", sample_size: 8 } },
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    vi.stubEnv("SOCCERDATA_BYPASS_URL", `http://127.0.0.1:${address.port}/stats`);

    try {
      const result = await fetchOracleStats(QUERY, { force: true, global_deadline_ms: 500 });

      expect(result.stats?.home.xg).toBe(1.44);
      expect(result.stats?.away.xg).toBe(1.18);
      expect(result.fieldSources).toMatchObject({ home: { xg: "soccerdata" }, away: { xg: "soccerdata" } });
      expect(result.fieldFetchMethods).toMatchObject({
        home: { xg: "python_scraper" },
        away: { xg: "python_scraper" },
      });
      expect(result.attempts.some((attempt) => attempt.source === "SportScore" && attempt.http?.some((http) => http.httpStatus === 403))).toBe(true);
      expect(result.attempts).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: "soccerdata", status: "ok", fields: 2 }),
      ]));
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
