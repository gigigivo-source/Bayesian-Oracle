import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtureData from "./__fixtures__/oracleAcademy-history.json";
import type { CanonicalFixtureIdentity, CanonicalMetricKey } from "./oracleContract";
import {
  createOracleAcademyAdapter,
  loadOracleAcademyDataset,
  ORACLE_ACADEMY_SOURCE,
  queryOracleAcademy,
  type OracleAcademyHistoricalMatch,
} from "./oracleAcademy";
import {
  createUniversalAskOrchestrator,
  type MockSourceAdapter,
  type MockSourceAdapterResponse,
} from "./oracleOrchestrator";
import type { MatchStatsQuery } from "./types";

const historyMocks = vi.hoisted(() => ({
  loadHistoricalMatches: vi.fn(),
}));

vi.mock("./historical", () => ({
  loadHistoricalMatches: historyMocks.loadHistoricalMatches,
}));

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:academy-target",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00.000Z",
  state: "pre",
};

const FIXTURE: CanonicalFixtureIdentity = {
  canonical_competition_id: "competition:eng-1",
  canonical_event_id: "event:eng-1:espn-academy-target",
  canonical_home_team_id: "team:eng-1:arsenal",
  canonical_away_team_id: "team:eng-1:chelsea",
};

const DATASET = fixtureData.records as OracleAcademyHistoricalMatch[];
const REQUESTED_FIELDS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
  "raw_corner_count",
] as const satisfies readonly CanonicalMetricKey[];

function liveFailureSource(): MockSourceAdapter {
  return {
    source_name: "MockLiveSource",
    supports: ["team_xG", "goals_scored"],
    speed_tier: "fast",
    reliability: 0.95,
    credentials_available: true,
    fetch: async () => ({ kind: "failure", reason: "environment-unreachable" }),
  };
}

function liveXgObservation(side: "home" | "away", value: number): Record<string, unknown> {
  return {
    metric: "team_xG",
    value,
    unit: "goals",
    measurement_basis: "match_observation",
    subject: {
      entity_type: "team",
      canonical_team_id: side === "home"
        ? FIXTURE.canonical_home_team_id
        : FIXTURE.canonical_away_team_id,
      canonical_competition_id: FIXTURE.canonical_competition_id,
      canonical_event_id: FIXTURE.canonical_event_id,
      home_away_orientation: side,
    },
    provenance: {
      source_name: "LiveSuccess",
      timestamp: "2026-08-21T18:00:00.000Z",
      as_of_date: "2026-08-20",
      measurement_basis: "match_observation",
      sample_size: 1,
    },
  };
}

beforeEach(() => {
  historyMocks.loadHistoricalMatches.mockReset().mockResolvedValue({ matches: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Oracle Academy point-in-time historical baselines", () => {
  it("uses only records available before the exact as_of_date kickoff and tags every baseline", () => {
    const result = queryOracleAcademy({
      match: MATCH,
      fixture: FIXTURE,
      requested_fields: REQUESTED_FIELDS,
      as_of_date: MATCH.date,
    }, DATASET, () => Date.parse("2026-12-05T12:00:00.000Z"));

    const homeXg = result.observations.find((observation) =>
      observation.metric === "team_xG" && observation.subject.home_away_orientation === "home",
    );
    const homeGoals = result.observations.find((observation) =>
      observation.metric === "goals_scored" && observation.subject.home_away_orientation === "home",
    );
    const homeCorners = result.observations.find((observation) =>
      observation.metric === "corner_average_per_game" && observation.subject.home_away_orientation === "home",
    );
    const awayGoalsAgainst = result.observations.find((observation) =>
      observation.metric === "goals_conceded" && observation.subject.home_away_orientation === "away",
    );

    // Three Arsenal matches were available before kickoff. The exact-boundary,
    // later, same-day date-only, and other-competition rows are not in the mean.
    expect(homeXg).toMatchObject({ value: 1.5, measurement_basis: "historical_average" });
    expect(homeGoals).toMatchObject({ value: 2, measurement_basis: "historical_average" });
    expect(homeCorners).toMatchObject({ value: 6.33, measurement_basis: "historical_average" });
    expect(awayGoalsAgainst?.value).toBe(2);
    expect(result.sample_sizes["home.team_xG"]).toBe(3);
    expect(result.sample_sizes["home.goals_scored"]).toBe(3);
    expect(homeXg?.provenance).toMatchObject({
      source_name: ORACLE_ACADEMY_SOURCE,
      fetch_method: "local_dataset",
      measurement_basis: "historical_average",
      sample_size: 3,
      as_of_date: "2026-08-21",
      timestamp: "2026-12-05T12:00:00.000Z",
    });
    expect(result.observations.some((observation) => observation.metric === "raw_corner_count")).toBe(false);
  });

  it("treats date-only records conservatively and excludes evidence at the as_of_date boundary", () => {
    const result = queryOracleAcademy({
      match: MATCH,
      fixture: FIXTURE,
      requested_fields: ["goals_scored"],
      as_of_date: "2026-08-15T18:00:00.000Z",
    }, DATASET, () => Date.parse("2026-12-05T12:00:00.000Z"));

    const homeGoals = result.observations.find((observation) =>
      observation.metric === "goals_scored" && observation.subject.home_away_orientation === "home",
    );
    // The August 15 result is exactly at the cutoff and is excluded; the one
    // timestamped prior match remains. Date-only rows on the cutoff day are
    // also excluded because their completion order is unknown.
    expect(homeGoals).toMatchObject({ value: 2, provenance: { sample_size: 1 } });
  });

  it("queries the local database history layer only and preserves its date precision", async () => {
    historyMocks.loadHistoricalMatches.mockResolvedValue({
      matches: [{
        id: "eng.1|arsenal|chelsea|2026-08-18",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        leagueSlug: "eng.1",
        matchDate: "2026-08-18T00:00:00.000Z",
        homeGoals: 2,
        awayGoals: 1,
        competitionName: "Premier League",
        source: "database",
      }, {
        id: "eng.1|arsenal|future|2026-08-21",
        homeTeam: "Arsenal",
        awayTeam: "SameDayResult",
        leagueSlug: "eng.1",
        matchDate: "2026-08-21T00:00:00.000Z",
        homeGoals: 9,
        awayGoals: 0,
        competitionName: "Premier League",
        source: "database",
      }, {
        id: "eng.1|arsenal|future|2026-08-22",
        homeTeam: "Arsenal",
        awayTeam: "FutureResult",
        leagueSlug: "eng.1",
        matchDate: "2026-08-22T00:00:00.000Z",
        homeGoals: 10,
        awayGoals: 0,
        competitionName: "Premier League",
        source: "database",
      }],
    });

    const result = await loadOracleAcademyDataset(MATCH);

    expect(historyMocks.loadHistoricalMatches).toHaveBeenCalledWith(expect.objectContaining({
      leagueSlug: "eng.1",
      layers: ["database"],
      minMatches: 1,
      maxMatches: 6_000,
    }));
    expect(result).toEqual([{
      competition_slug: "eng.1",
      home_team: "Arsenal",
      away_team: "Chelsea",
      available_at: "2026-08-18",
      home: { goals: 2 },
      away: { goals: 1 },
    }]);
  });

  it("propagates read-only to the default historical loader", async () => {
    const academy = createOracleAcademyAdapter({ match: MATCH, readOnly: true });

    await academy.fetch(
      { fixture: FIXTURE, fields: ["team_xG"] },
      { signal: new AbortController().signal },
    );

    expect(historyMocks.loadHistoricalMatches).toHaveBeenCalledWith(expect.objectContaining({
      layers: ["database"],
      readOnly: true,
    }));
  });

  it("runs after exhausted live sources and returns validated historical observations", async () => {
    const academy = createOracleAcademyAdapter({
      match: MATCH,
      dataset_loader: vi.fn(async () => DATASET),
      now: () => Date.parse("2026-12-05T12:00:00.000Z"),
    });
    const events: Array<{ type: string; source_name?: string; fallback?: boolean }> = [];
    const result = await createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG", "goals_scored"],
    }, [liveFailureSource(), academy], {
      global_deadline_ms: 500,
      on_event: (event) => events.push(event),
    }).completion;

    const started = events.filter((event) => event.type === "source-started");
    expect(started.map((event) => event.source_name)).toEqual([
      "MockLiveSource",
      ORACLE_ACADEMY_SOURCE,
    ]);
    expect(events.some((event) => event.type === "wave-started" && event.fallback === true)).toBe(true);
    expect(result.fields.team_xG).toMatchObject({ status: "observed", metric: "team_xG" });
    if (result.fields.team_xG?.status !== "observed") throw new Error("Expected Academy xG observation.");
    expect(result.fields.team_xG.observations[0].provenance).toMatchObject({
      source_name: ORACLE_ACADEMY_SOURCE,
      fetch_method: "local_dataset",
      measurement_basis: "historical_average",
      sample_size: 3,
    });
  });

  it("leaves fields exhausted when the local dataset has no eligible baseline", async () => {
    const academy = createOracleAcademyAdapter({
      match: MATCH,
      dataset_loader: async () => [],
    });
    const result = await createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [liveFailureSource(), academy], { global_deadline_ms: 500 }).completion;

    expect(result.fields.team_xG).toMatchObject({
      status: "exhausted",
      metric: "team_xG",
      failures: expect.arrayContaining([
        expect.objectContaining({ source_name: ORACLE_ACADEMY_SOURCE, reason: "provider-no-data" }),
      ]),
    });
    if (result.fields.team_xG?.status === "observed" || result.fields.team_xG?.status === "conflicting") {
      throw new Error("A missing Academy baseline must not become fabricated data.");
    }
  });

  it("does not query the Academy when both team sides already have live evidence", async () => {
    const datasetLoader = vi.fn(async () => DATASET);
    const academy = createOracleAcademyAdapter({ match: MATCH, dataset_loader: datasetLoader });
    const live: MockSourceAdapter = {
      source_name: "LiveSuccess",
      supports: ["team_xG"],
      speed_tier: "fast",
      reliability: 0.95,
      credentials_available: true,
      fetch: async () => ({
        kind: "observations",
        observations: [liveXgObservation("home", 1.25), liveXgObservation("away", 0.95)],
      }),
    };

    const result = await createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [live, academy], { global_deadline_ms: 500 }).completion;

    expect(result.fields.team_xG).toMatchObject({ status: "observed" });
    expect(datasetLoader).not.toHaveBeenCalled();
  });

  it("fills only the missing team side without replacing live evidence", async () => {
    const datasetLoader = vi.fn(async () => DATASET);
    const academy = createOracleAcademyAdapter({
      match: MATCH,
      dataset_loader: datasetLoader,
      now: () => Date.parse("2026-12-05T12:00:00.000Z"),
    });
    const live: MockSourceAdapter = {
      source_name: "LiveSuccess",
      supports: ["team_xG"],
      speed_tier: "fast",
      reliability: 0.95,
      credentials_available: true,
      fetch: async () => ({
        kind: "observations",
        observations: [liveXgObservation("home", 1.25)],
      }),
    };

    const result = await createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [live, academy], { global_deadline_ms: 500 }).completion;

    expect(datasetLoader).toHaveBeenCalledOnce();
    expect(result.fields.team_xG).toMatchObject({ status: "observed" });
    if (result.fields.team_xG?.status !== "observed") throw new Error("Expected two team-side observations.");
    expect(result.fields.team_xG.observations).toHaveLength(2);
    expect(result.fields.team_xG.observations.find(({ subject }) =>
      subject.home_away_orientation === "home",
    )?.provenance.source_name).toBe("LiveSuccess");
    expect(result.fields.team_xG.observations.find(({ subject }) =>
      subject.home_away_orientation === "away",
    )?.provenance).toMatchObject({
      source_name: ORACLE_ACADEMY_SOURCE,
      fetch_method: "local_dataset",
    });
  });

  it("waits for deferred live work to settle before querying the Academy", async () => {
    vi.useFakeTimers();
    let resolveLive!: (response: MockSourceAdapterResponse) => void;
    const pendingLiveResponse = new Promise<MockSourceAdapterResponse>((resolve) => {
      resolveLive = resolve;
    });
    const live: MockSourceAdapter = {
      source_name: "SlowLiveSource",
      supports: ["team_xG"],
      speed_tier: "fast",
      reliability: 0.95,
      credentials_available: true,
      timeout_ms: 1_000,
      fetch: () => pendingLiveResponse,
    };
    const datasetLoader = vi.fn(async () => DATASET);
    const academy = createOracleAcademyAdapter({
      match: MATCH,
      dataset_loader: datasetLoader,
      now: () => Date.parse("2026-12-05T12:00:00.000Z"),
    });
    const handle = createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [live, academy], { global_deadline_ms: 10 });

    await vi.advanceTimersByTimeAsync(10);
    const initial = await handle.initial;
    expect(initial.initial_deadline_expired).toBe(true);
    expect(initial.fields.team_xG).toMatchObject({ status: "deferred" });
    expect(datasetLoader).not.toHaveBeenCalled();

    resolveLive({ kind: "failure", reason: "environment-unreachable" });
    const completed = await handle.completion;

    expect(datasetLoader).toHaveBeenCalledOnce();
    expect(completed.initial_deadline_expired).toBe(true);
    expect(completed.fields.team_xG).toMatchObject({ status: "observed" });
  });
});
