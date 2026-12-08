import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import { assessAdvancedMetricQualification } from "../engine/qualification";
import { loadHistoricalBacktestFiles, parseFootballDataCsv, parseStatsBombMatchesJson } from "./historicalLoader";
import { runBacktest, type BacktestPredictionAdapter } from "./replay";

const tempDirectories: string[] = [];

async function tempFile(name: string, content: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "oracle-phase8-"));
  tempDirectories.push(directory);
  const path = join(directory, name);
  await writeFile(path, content, "utf8");
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(tempDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

const FOOTBALL_DATA_HEADER = [
  "Div", "Date", "Time", "HomeTeam", "AwayTeam", "FTHG", "FTAG",
  "HS", "AS", "HST", "AST", "HC", "AC", "HY", "AY", "HR", "AR",
  "B365H", "B365D", "B365A", "B365CH", "B365CD", "B365CA",
  "Avg>2.5", "Avg<2.5", "AvgC>2.5", "AvgC<2.5",
].join(",");

function footballDataRow(overrides: {
  date?: string;
  time?: string;
  home?: string;
  away?: string;
  homeGoals?: number;
  awayGoals?: number;
  homeCorners?: number;
  awayCorners?: number;
} = {}): string {
  return [
    "E0",
    overrides.date ?? "01/08/2025",
    overrides.time ?? "15:00",
    overrides.home ?? "Arsenal",
    overrides.away ?? "Chelsea",
    overrides.homeGoals ?? 2,
    overrides.awayGoals ?? 1,
    12, 7, 5, 3,
    overrides.homeCorners ?? 6,
    overrides.awayCorners ?? 3,
    1, 2, 0, 0,
    2.1, 3.4, 3.8,
    2.0, 3.5, 4.0,
    1.9, 1.9, 1.85, 2.0,
  ].join(",");
}

function csvWithRows(...rows: string[]): string {
  return [FOOTBALL_DATA_HEADER, ...rows].join("\n");
}

function canonicalPythonObservation(
  fixture: { id: string; league_slug: string; kickoff_at: string; home_team: string; away_team: string },
  options: {
    metric?: string;
    value?: number;
    timestamp?: string;
    as_of_date?: string;
    side?: "home" | "away";
    source_name?: string;
    basis?: "season_average" | "rolling_average";
  } = {},
) {
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  });
  const metric = options.metric ?? "team_xG";
  const basis = options.basis ?? "season_average";
  const side = options.side ?? "home";
  return {
    metric,
    value: options.value ?? 1.42,
    unit: metric === "corner_average_per_game" ? "corners_per_game" : "goals",
    measurement_basis: basis,
    subject: {
      entity_type: "team",
      canonical_team_id: side === "home"
        ? identity.canonical_home_team_id
        : identity.canonical_away_team_id,
      canonical_competition_id: identity.canonical_competition_id,
      canonical_event_id: identity.canonical_event_id,
      home_away_orientation: side,
    },
    provenance: {
      source_name: options.source_name ?? "soccerdata",
      timestamp: options.timestamp ?? "2025-01-15T14:00:00.000Z",
      as_of_date: options.as_of_date ?? "2025-01-14",
      measurement_basis: basis,
      sample_size: 9,
      fetch_method: "python_scraper",
    },
  };
}

const qualifiedHomePick: BacktestPredictionAdapter = ({ fixture }) => ({
  qualification: { status: "betting-qualified" },
  top10: [{
    id: `mock-pick-${fixture.id}`,
    name: "Match Result (1X2)",
    family: "Match Result",
    selection: `${fixture.home_team} Win`,
    rejected: false,
    qualification: { status: "betting-qualified" },
  }],
});

describe("Phase 8 local historical loader", () => {
  it("reports malformed local JSON with its source path", async () => {
    const matchesFile = await tempFile("malformed.json", "{");
    await expect(loadHistoricalBacktestFiles({ matches: matchesFile }))
      .rejects.toThrow(/malformed\.json: contains invalid JSON/);
  });

  it("maps football-data.co.uk columns into fixtures, results, pre-match odds and closing odds", () => {
    const report = parseFootballDataCsv(csvWithRows(footballDataRow()));
    const { dataset, metadata } = report;
    expect(dataset.fixtures).toHaveLength(1);
    expect(dataset.fixtures[0]).toMatchObject({
      id: "fdata:eng.1:2025-08-01:15:00:arsenal:chelsea",
      league_slug: "eng.1",
      league_name: "Premier League",
      kickoff_at: "2025-08-01T15:00:00.000Z",
      prediction_at: "2025-08-01T14:30:00.000Z",
      prediction_time_basis: "inferred-lead-time",
    });
    expect(dataset.results[0]).toMatchObject({
      home_score: 2,
      away_score: 1,
      home_stats: { shots: 12, shotsOnTarget: 5, corners: 6, yellowCards: 1 },
      away_stats: { shots: 7, shotsOnTarget: 3, corners: 3, yellowCards: 2 },
    });
    expect(dataset.odds).toHaveLength(10);
    expect(dataset.odds).toEqual(expect.arrayContaining([
      expect.objectContaining({
        phase: "decision",
        market_label: "h2h",
        selection: "Home",
        decimal_odds: 2.1,
        source_column: "B365H",
        timestamp_basis: "inferred-decision-cutoff",
        bookmaker: "Bet365",
      }),
      expect.objectContaining({
        phase: "closing",
        market_label: "h2h",
        selection: "Home",
        decimal_odds: 2,
        source_column: "B365CH",
        observed_at: "2025-08-01T14:59:59.999Z",
        timestamp_basis: "inferred-pre-kickoff-close",
        bookmaker: "Bet365",
      }),
      expect.objectContaining({
        phase: "decision",
        market_label: "totals",
        selection: "Over 2.5",
        line: 2.5,
        decimal_odds: 1.9,
      }),
      expect.objectContaining({
        phase: "closing",
        market_label: "totals",
        selection: "Under 2.5",
        line: 2.5,
        decimal_odds: 2,
      }),
    ]));
    expect(metadata).toMatchObject({
      format: "football-data-csv",
      rows_seen: 1,
      fixtures_loaded: 1,
      decision_odds_loaded: 5,
      closing_odds_loaded: 5,
      results_loaded: 1,
    });
    expect(metadata.provenance_note).toMatch(/does not verify/);
    expect(metadata.warnings.join(" ")).toMatch(/do not carry quote timestamps/);
  });

  it("does not silently call a lone unlabelled odds snapshot closing; explicit phase override is required", () => {
    const header = FOOTBALL_DATA_HEADER.split(",")
      .filter((name) => !["B365CH", "B365CD", "B365CA", "AvgC>2.5", "AvgC<2.5"].includes(name))
      .join(",");
    const row = footballDataRow().split(",")
      .filter((_, index) => ![20, 21, 22, 25, 26].includes(index))
      .join(",");
    const csv = [header, row].join("\n");

    const conservative = parseFootballDataCsv(csv);
    expect(conservative.dataset.odds).toHaveLength(0);
    expect(conservative.metadata.warnings.join(" ")).toMatch(/Ignored .* odds columns/);

    const explicitClosing = parseFootballDataCsv(csv, { single_snapshot_phase: "closing" });
    expect(explicitClosing.dataset.odds).toHaveLength(5);
    expect(explicitClosing.dataset.odds.every((quote) => quote.phase === "closing")).toBe(true);
    expect(explicitClosing.dataset.odds[0]).toMatchObject({
      timestamp_basis: "inferred-pre-kickoff-close",
      observed_at: "2025-08-01T14:59:59.999Z",
    });
  });

  it("skips ambiguous daylight-saving wall clocks instead of inventing a UTC kickoff", () => {
    const report = parseFootballDataCsv(csvWithRows(footballDataRow({
      date: "26/10/2025",
      time: "01:30",
    })), { source_timezone: "Europe/London" });

    expect(report.dataset.fixtures).toHaveLength(0);
    expect(report.metadata.skipped_rows_by_reason).toMatchObject({ "missing-or-invalid-date-time": 1 });
  });

  it("derives Academy averages only from earlier completed local matches", () => {
    const rows = [
      footballDataRow({ date: "01/01/2025", home: "Arsenal", away: "Chelsea", homeGoals: 2, awayGoals: 1, homeCorners: 6 }),
      footballDataRow({ date: "10/01/2025", home: "Arsenal", away: "Tottenham", homeGoals: 1, awayGoals: 0, homeCorners: 5 }),
      footballDataRow({ date: "15/01/2025", home: "Arsenal", away: "Liverpool", homeGoals: 3, awayGoals: 2, homeCorners: 99 }),
    ];
    const report = parseFootballDataCsv(csvWithRows(...rows));
    const target = report.dataset.fixtures[2];
    expect(target?.pre_match_observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metric: "goals_scored",
        value: 1.5,
        subject: expect.objectContaining({ home_away_orientation: "home" }),
        provenance: expect.objectContaining({
          source_name: "Oracle Academy",
          fetch_method: "local_dataset",
          sample_size: 2,
          as_of_date: "2025-01-10",
        }),
      }),
      expect.objectContaining({
        metric: "corner_average_per_game",
        value: 5.5,
        subject: expect.objectContaining({ home_away_orientation: "home" }),
      }),
    ]));
    expect(target?.pre_match_observations?.some((observation) => observation.value === 99)).toBe(false);
    expect(report.metadata.academy_observations_added).toBeGreaterThan(0);
  });

  it("maps StatsBomb match JSON scores and identities without inventing odds", () => {
    const report = parseStatsBombMatchesJson({ matches: [
      {
        match_id: 3942819,
        match_date: "2024-09-14",
        kick_off: "20:00:00.000",
        competition: { competition_id: 2, competition_name: "Premier League", country_name: "England" },
        season: { season_id: 27, season_name: "2024/2025" },
        home_team: { home_team_id: 37, home_team_name: "Liverpool" },
        away_team: { away_team_id: 43, away_team_name: "Chelsea" },
        home_score: 2,
        away_score: 1,
        match_status: "available",
      },
      {
        match_id: 3942820,
        match_date: "2024-09-15",
        kick_off: "15:00:00.000",
        competition: { competition_id: 2, competition_name: "Premier League" },
        season: { season_name: "2024/2025" },
        home_team: { home_team_name: "Arsenal" },
        away_team: { away_team_name: "Spurs" },
        home_score: null,
        away_score: null,
      },
    ] });

    expect(report.dataset.fixtures).toHaveLength(1);
    expect(report.dataset.fixtures[0]).toMatchObject({
      id: "statsbomb:3942819",
      league_slug: "statsbomb-2",
      league_name: "Premier League 2024/2025",
      kickoff_at: "2024-09-14T20:00:00.000Z",
      prediction_at: "2024-09-14T19:30:00.000Z",
    });
    expect(report.dataset.results).toEqual([{ fixture_id: "statsbomb:3942819", home_score: 2, away_score: 1 }]);
    expect(report.dataset.odds).toEqual([]);
    expect(report.metadata.fixtures_skipped).toBe(1);
    expect(report.metadata.warnings.join(" ")).toMatch(/does not provide bookmaker closing odds/);
  });

  it("derives point-in-time StatsBomb xG from local shot events", async () => {
    const directory = await mkdtemp(join(tmpdir(), "oracle-phase8-statsbomb-"));
    tempDirectories.push(directory);
    const matchesFile = join(directory, "matches.json");
    const eventsDirectory = join(directory, "events");
    await mkdir(eventsDirectory);
    await writeFile(matchesFile, JSON.stringify({ matches: [
      {
        match_id: 3942819,
        match_date: "2024-09-14",
        kick_off: "20:00:00.000",
        competition: { competition_id: 2, competition_name: "Premier League" },
        season: { season_id: 27, season_name: "2024/2025" },
        home_team: { home_team_id: 37, home_team_name: "Liverpool" },
        away_team: { away_team_id: 43, away_team_name: "Chelsea" },
        home_score: 2,
        away_score: 1,
      },
      {
        match_id: 3942820,
        match_date: "2024-09-20",
        kick_off: "19:00:00.000",
        competition: { competition_id: 2, competition_name: "Premier League" },
        season: { season_id: 27, season_name: "2024/2025" },
        home_team: { home_team_id: 37, home_team_name: "Liverpool" },
        away_team: { away_team_id: 44, away_team_name: "Everton" },
        home_score: 1,
        away_score: 0,
      },
    ] }));
    await writeFile(join(eventsDirectory, "3942819.json"), JSON.stringify([
      { type: { name: "Shot" }, team: { name: "Liverpool" }, period: 1, shot: { statsbomb_xg: 0.31 } },
      { type: { name: "Shot" }, team: { name: "Liverpool" }, period: 2, shot: { statsbomb_xg: 0.14 } },
      { type: { name: "Shot" }, team: { name: "Chelsea" }, period: 1, shot: { statsbomb_xg: 0.22 } },
    ]));
    await writeFile(join(eventsDirectory, "3942820.json"), JSON.stringify([]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const loaded = await loadHistoricalBacktestFiles({
      matches: matchesFile,
      statsbomb_events: eventsDirectory,
    }, { format: "statsbomb-matches-json" });

    expect(loaded.dataset.results[0]).toMatchObject({
      home_stats: { xg: 0.45 },
      away_stats: { xg: 0.22 },
    });
    expect(loaded.dataset.fixtures[1]?.pre_match_observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metric: "team_xG",
        value: 0.45,
        provenance: expect.objectContaining({ source_name: "Oracle Academy", as_of_date: "2024-09-14" }),
      }),
      expect.objectContaining({
        metric: "team_xGA",
        value: 0.22,
        provenance: expect.objectContaining({ source_name: "Oracle Academy" }),
      }),
    ]));
    expect(loaded.dataset.results[1]?.home_stats).toBeUndefined();
    expect(loaded.metadata.statsbomb_event_matches_used).toBe(1);
    expect(loaded.metadata.warnings.join(" ")).toMatch(/did not add shot xG/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads local Phase 4 Academy and archived Phase 6 scraper evidence with strict point-in-time checks", async () => {
    const matchesFile = await tempFile("matches.csv", csvWithRows(
      footballDataRow({ date: "15/01/2025", home: "Arsenal", away: "Chelsea" }),
    ));
    const preliminary = parseFootballDataCsv(csvWithRows(
      footballDataRow({ date: "15/01/2025", home: "Arsenal", away: "Chelsea" }),
    )).dataset.fixtures[0];
    if (!preliminary) throw new Error("Test fixture was not parsed.");
    const validObservation = canonicalPythonObservation(preliminary);
    const futureObservation = canonicalPythonObservation(preliminary, {
      value: 99,
      timestamp: "2025-01-15T14:31:00.000Z",
      as_of_date: "2025-01-15",
    });
    const academyFile = await tempFile("academy.json", JSON.stringify({ records: [
      {
        id: "historic-arsenal-chelsea",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        leagueSlug: "eng.1",
        matchDate: "2025-01-01T00:00:00.000Z",
        homeGoals: 2,
        awayGoals: 1,
        competitionName: "Premier League",
        source: "database",
      },
    ] }));
    const pythonFile = await tempFile("scraper.json", JSON.stringify({
      kind: "observations",
      observations: [validObservation, futureObservation],
    }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const loaded = await loadHistoricalBacktestFiles({
      matches: matchesFile,
      academy_history: academyFile,
      python_scraper_snapshots: pythonFile,
    });
    const fixture = loaded.dataset.fixtures[0];
    expect(fixture?.pre_match_observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metric: "team_xG",
        value: 1.42,
        provenance: expect.objectContaining({ source_name: "soccerdata", fetch_method: "python_scraper" }),
      }),
      expect.objectContaining({
        metric: "goals_scored",
        value: 2,
        provenance: expect.objectContaining({ source_name: "Oracle Academy", fetch_method: "local_dataset" }),
      }),
    ]));
    expect(fixture?.pre_match_observations?.some((observation) => observation.value === 99)).toBe(false);
    expect(loaded.metadata).toMatchObject({
      academy_observations_added: expect.any(Number),
      python_scraper_observations_used: 1,
      python_scraper_observations_skipped: 1,
    });

    const observedLifecycle: string[] = [];
    await runBacktest(loaded.dataset, {
      prediction_adapter: ({ stats_lifecycle }) => {
        observedLifecycle.push(stats_lifecycle.fields.team_xG?.status ?? "missing");
        return null;
      },
    });
    expect(observedLifecycle).toEqual(["observed"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads Understat rolling xG/xGA as eligible Python-scraper provenance without changing the live engine", async () => {
    const matchesFile = await tempFile("understat-match.csv", csvWithRows(
      footballDataRow({ date: "15/01/2025", home: "Arsenal", away: "Chelsea" }),
    ));
    const preliminary = parseFootballDataCsv(csvWithRows(
      footballDataRow({ date: "15/01/2025", home: "Arsenal", away: "Chelsea" }),
    )).dataset.fixtures[0];
    if (!preliminary) throw new Error("Test fixture was not parsed.");
    const observations = [
      canonicalPythonObservation(preliminary, { source_name: "Understat", basis: "rolling_average", metric: "team_xG", side: "home" }),
      canonicalPythonObservation(preliminary, { source_name: "Understat", basis: "rolling_average", metric: "team_xGA", side: "home", value: 0.9 }),
      canonicalPythonObservation(preliminary, { source_name: "Understat", basis: "rolling_average", metric: "team_xG", side: "away", value: 1.1 }),
      canonicalPythonObservation(preliminary, { source_name: "Understat", basis: "rolling_average", metric: "team_xGA", side: "away", value: 1.4 }),
    ];
    const snapshotFile = await tempFile("understat-snapshot.json", JSON.stringify({
      kind: "observations",
      observations,
    }));
    const loaded = await loadHistoricalBacktestFiles({
      matches: matchesFile,
      python_scraper_snapshots: snapshotFile,
    });
    expect(loaded.metadata.python_scraper_observations_used).toBe(4);
    expect(loaded.dataset.fixtures[0]?.pre_match_observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metric: "team_xG",
        measurement_basis: "rolling_average",
        provenance: expect.objectContaining({ source_name: "Understat", fetch_method: "python_scraper" }),
      }),
      expect.objectContaining({
        metric: "team_xGA",
        measurement_basis: "rolling_average",
        provenance: expect.objectContaining({ source_name: "Understat", fetch_method: "python_scraper" }),
      }),
    ]));

    let qualification: ReturnType<typeof assessAdvancedMetricQualification> | null = null;
    await runBacktest(loaded.dataset, {
      prediction_adapter: ({ stats_lifecycle }) => {
        qualification = assessAdvancedMetricQualification({ statsFieldLifecycle: stats_lifecycle.fields });
        return null;
      },
    });
    expect(qualification).toMatchObject({ required: 2, observedCount: 2, qualifies: true });
  });

  it("runs a 50-fixture mocked CSV-structure sample and separates it from verified performance", async () => {
    const dates = Array.from({ length: 50 }, (_, index) => {
      const date = new Date(Date.UTC(2025, 0, 1 + index));
      return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear()}`;
    });
    const rows = dates.map((date, index) => footballDataRow({
      date,
      home: `Home FC ${index + 1}`,
      away: `Away FC ${index + 1}`,
      homeGoals: index < 28 ? 1 : 0,
      awayGoals: index < 28 ? 0 : 1,
    }));
    const loaded = parseFootballDataCsv(csvWithRows(...rows));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const report = await runBacktest(loaded.dataset, {
      prediction_adapter: qualifiedHomePick,
    });

    expect(report).toMatchObject({
      fixture_count: 50,
      oracle_requests: 50,
      fixtures_with_qualified_picks: 50,
      qualified_picks: 50,
      unsettled_qualified_picks: 0,
      prediction_mode: "injected-demo-or-test",
      financials: {
        settled_bets: 50,
        wins: 28,
        losses: 22,
        pushes: 0,
        total_stake_units: 50,
        net_profit_units: 8.8,
        roi_pct: 17.6,
        yield_pct: 17.6,
        average_clv_pct: 5,
        clv_samples: 50,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(loaded.metadata.provenance_note).toMatch(/does not verify/);
  });
});
