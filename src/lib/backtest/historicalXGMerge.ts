import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import type { CanonicalMetricObservation } from "../data/oracleContract";
import type { HistoricalBacktestDataset, HistoricalFixture } from "./ingestion";
import type { HistoricalXGMatch } from "./historicalXGFetcher";

export const HISTORICAL_XG_FEATURE_POLICY = {
  window_matches: 5,
  minimum_prior_matches: 3,
  completion_buffer_hours: 3,
} as const;

export interface HistoricalXGPartition {
  season: string;
  league: string;
  timezone: string;
  dataset: HistoricalBacktestDataset;
}

export interface HistoricalXGFixtureCoverage {
  season: string;
  league: string;
  fixtures: number;
  understat_matches: number;
  joined_fixtures: number;
  xg_feature_fixtures: number;
}

export interface HistoricalXGSnapshot {
  fixture_id: string;
  observations: CanonicalMetricObservation[];
}

export interface HistoricalXGMergeResult {
  /** Base historical results/odds/fixtures, with no source loader side-effects. */
  base_dataset: HistoricalBacktestDataset;
  /** Snapshots ready for the Phase 8 python_scraper_snapshots loader. */
  snapshots: HistoricalXGSnapshot[];
  coverage: HistoricalXGFixtureCoverage[];
  feature_fixture_count: number;
  joined_match_count: number;
}

interface JoinedFixture {
  fixture: HistoricalFixture;
  season: string;
  league: string;
  timezone: string;
  xg: HistoricalXGMatch;
  completed_at_ms: number;
}

interface TeamHistoryEntry {
  fixture_id: string;
  completed_at_ms: number;
  xg_for: number;
  xg_against: number;
}

const TEAM_ALIAS_GROUPS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  E0: [
    ["mancity", "manchestercity"],
    ["manutd", "manunited", "manchesterunited"],
    ["newcastle", "newcastleunited"],
    ["wolves", "wolverhamptonwanderers"],
    ["westbrom", "westbromwichalbion"],
  ],
  SP1: [
    ["athbilbao", "athleticclub"],
    ["athmadrid", "atleticomadrid"],
    ["sociedad", "realsociedad"],
    ["celta", "celtavigo"],
    ["espanol", "espanyol"],
    ["betis", "realbetis"],
    ["huesca", "sdhuesca"],
    ["valladolid", "realvalladolid"],
  ],
  D1: [
    ["leverkusen", "bayerleverkusen"],
    ["dortmund", "borussiadortmund"],
    ["gladbach", "borussiamgladbach", "mgladbach", "borussiamonchengladbach", "monchengladbach"],
    ["frankfurt", "einfrankfurt", "eintrachtfrankfurt"],
    ["koln", "fckoln", "fccologne", "cologne"],
    ["dusseldorf", "fortunadusseldorf", "fortunaduesseldorf"],
    ["hertha", "hertha berlin", "herthaberlin"],
    ["mainz", "mainz05"],
    ["leipzig", "rbleipzig", "rasenballsportleipzig"],
    ["bielefeld", "arminiabielefeld"],
    ["stuttgart", "vfbstuttgart"],
    ["freiburg", "scfreiburg"],
  ],
  I1: [
    ["milan", "acmilan"],
    ["parma", "parmacalcio1913"],
    ["spal", "spal2013"],
  ],
  F1: [
    ["psg", "parissg", "parissaintgermain"],
    ["stetienne", "saintetienne", "asstetienne"],
  ],
};

const TEAM_ALIAS_LOOKUP: Readonly<Record<string, ReadonlyMap<string, string>>> = Object.fromEntries(
  Object.entries(TEAM_ALIAS_GROUPS).map(([league, groups]) => [
    league,
    new Map(groups.flatMap(([canonical, ...aliases]) => [canonical, ...aliases].map((alias) => [alias, canonical] as const))),
  ]),
);

function normalizedTeamName(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function historicalTeamKey(league: string, value: string): string {
  const normalized = normalizedTeamName(value);
  return TEAM_ALIAS_LOOKUP[league]?.get(normalized) ?? normalized;
}

function localCalendarDate(timestamp: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function dayDistance(left: string, right: string): number {
  const leftMs = Date.parse(`${left}T00:00:00.000Z`);
  const rightMs = Date.parse(`${right}T00:00:00.000Z`);
  return Math.abs(leftMs - rightMs) / 86_400_000;
}

function matchPairKey(league: string, home: string, away: string): string {
  return `${historicalTeamKey(league, home)}\u0000${historicalTeamKey(league, away)}`;
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function teamHistoryKey(league: string, leagueSlug: string, team: string): string {
  return `${league}\u0000${leagueSlug}\u0000${historicalTeamKey(league, team)}`;
}

function observationsForTeam(
  fixture: HistoricalFixture,
  side: "home" | "away",
  history: readonly TeamHistoryEntry[],
): CanonicalMetricObservation[] {
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  });
  const canonicalTeamId = side === "home"
    ? identity.canonical_home_team_id
    : identity.canonical_away_team_id;
  const sampleSize = history.length;
  const lastRecord = history[history.length - 1];
  if (!lastRecord) return [];
  const timestamp = new Date(lastRecord.completed_at_ms).toISOString();
  const asOfDate = timestamp.slice(0, 10);
  const subject = {
    entity_type: "team" as const,
    canonical_team_id: canonicalTeamId,
    canonical_competition_id: identity.canonical_competition_id,
    canonical_event_id: identity.canonical_event_id,
    home_away_orientation: side,
  };
  const aggregate = (metric: "team_xG" | "team_xGA", values: number[]): CanonicalMetricObservation => {
    const value = round(values.reduce((total, item) => total + item, 0) / values.length);
    return {
      metric,
      value,
      unit: "goals",
      measurement_basis: "rolling_average",
      subject,
      provenance: {
        source_name: "Understat",
        timestamp,
        as_of_date: asOfDate,
        measurement_basis: "rolling_average",
        sample_size: sampleSize,
        // The source dataset was produced by the Python scraper shipped in its repository.
        fetch_method: "python_scraper",
      },
    };
  };
  return [
    aggregate("team_xG", history.map((entry) => entry.xg_for)),
    aggregate("team_xGA", history.map((entry) => entry.xg_against)),
  ];
}

/**
 * Match Understat shot xG to the matching football-data fixture (date, ordered
 * teams, and final score), then reconstruct strictly prior rolling xG/xGA.
 */
export function mergeHistoricalXG(
  partitions: readonly HistoricalXGPartition[],
  xgMatches: readonly HistoricalXGMatch[],
): HistoricalXGMergeResult {
  const baseFixtures: HistoricalFixture[] = [];
  const odds = [] as HistoricalBacktestDataset["odds"];
  const results = [] as HistoricalBacktestDataset["results"];
  const partitionByFixture = new Map<string, HistoricalXGPartition>();
  const usedXgRows = new Set<string>();
  const joined: JoinedFixture[] = [];
  const coverage: HistoricalXGFixtureCoverage[] = [];

  for (const partition of partitions) {
    const matches = xgMatches.filter((match) => match.season === partition.season && match.league === partition.league);
    const byTeamPair = new Map<string, HistoricalXGMatch[]>();
    for (const match of matches) {
      const key = matchPairKey(partition.league, match.home_team, match.away_team);
      const entries = byTeamPair.get(key) ?? [];
      entries.push(match);
      byTeamPair.set(key, entries);
    }
    const partitionCoverage: HistoricalXGFixtureCoverage = {
      season: partition.season,
      league: partition.league,
      fixtures: partition.dataset.fixtures.length,
      understat_matches: matches.length,
      joined_fixtures: 0,
      xg_feature_fixtures: 0,
    };

    for (const sourceFixture of partition.dataset.fixtures) {
      if (partitionByFixture.has(sourceFixture.id)) {
        throw new Error(`Duplicate historical fixture id '${sourceFixture.id}' across Phase 10 files.`);
      }
      const { pre_match_observations: _oldObservations, ...fixture } = sourceFixture;
      baseFixtures.push(fixture);
      partitionByFixture.set(fixture.id, partition);
      const candidates = byTeamPair.get(matchPairKey(partition.league, fixture.home_team, fixture.away_team)) ?? [];
      const fixtureDate = localCalendarDate(fixture.kickoff_at, partition.timezone);
      const exactDateMatches = candidates.filter((candidate) => candidate.match_date === fixtureDate);
      const dateMatches = exactDateMatches.length > 0
        ? exactDateMatches
        : candidates.filter((candidate) => dayDistance(candidate.match_date, fixtureDate) <= 1);
      if (dateMatches.length !== 1) {
        throw new Error(
          `Expected one Understat match for ${partition.season}/${partition.league} ` +
          `${fixture.home_team} vs ${fixture.away_team} on ${fixtureDate}; found ${dateMatches.length}.`,
        );
      }
      const xg = dateMatches[0];
      if (!xg) throw new Error(`Understat match join unexpectedly failed for '${fixture.id}'.`);
      const result = partition.dataset.results.find((item) => item.fixture_id === fixture.id);
      if (!result) throw new Error(`Phase 8 loader produced no actual result for fixture '${fixture.id}'.`);
      if (result.home_score !== xg.home_score || result.away_score !== xg.away_score) {
        throw new Error(
          `Understat/football-data score mismatch for ${fixture.home_team} vs ${fixture.away_team} ` +
          `(${partition.season}/${partition.league}): ${xg.home_score}-${xg.away_score} vs ` +
          `${result.home_score}-${result.away_score}.`,
        );
      }
      const sourceKey = `${xg.season}\u0000${xg.league}\u0000${xg.source_match_id}`;
      if (usedXgRows.has(sourceKey)) throw new Error(`Understat match '${sourceKey}' was joined more than once.`);
      usedXgRows.add(sourceKey);
      const completedAt = Date.parse(fixture.kickoff_at) + HISTORICAL_XG_FEATURE_POLICY.completion_buffer_hours * 3_600_000;
      joined.push({ fixture, season: partition.season, league: partition.league, timezone: partition.timezone, xg, completed_at_ms: completedAt });
      partitionCoverage.joined_fixtures += 1;
    }
    if (partitionCoverage.joined_fixtures !== partitionCoverage.understat_matches) {
      throw new Error(
        `Understat coverage mismatch for ${partition.season}/${partition.league}: ` +
        `${partitionCoverage.joined_fixtures} fixtures joined from ${partitionCoverage.understat_matches} xG matches.`,
      );
    }
    coverage.push(partitionCoverage);
    odds.push(...partition.dataset.odds);
    results.push(...partition.dataset.results);
  }

  const unassignedXgRows = xgMatches.length - usedXgRows.size;
  if (unassignedXgRows !== 0) {
    throw new Error(`Phase 10 match merge left ${unassignedXgRows} Understat match-xG rows unmatched.`);
  }
  const fixtureIds = new Set(baseFixtures.map((fixture) => fixture.id));
  if (results.some((result) => !fixtureIds.has(result.fixture_id)) ||
    odds.some((quote) => !fixtureIds.has(quote.fixture_id))) {
    throw new Error("Phase 10 source files contain a result or odds quote without a matching fixture.");
  }
  const histories = new Map<string, TeamHistoryEntry[]>();
  for (const entry of joined) {
    const homeKey = teamHistoryKey(entry.league, entry.fixture.league_slug, entry.fixture.home_team);
    const awayKey = teamHistoryKey(entry.league, entry.fixture.league_slug, entry.fixture.away_team);
    const homeHistory = histories.get(homeKey) ?? [];
    homeHistory.push({
      fixture_id: entry.fixture.id,
      completed_at_ms: entry.completed_at_ms,
      xg_for: entry.xg.home_xg,
      xg_against: entry.xg.away_xg,
    });
    histories.set(homeKey, homeHistory);
    const awayHistory = histories.get(awayKey) ?? [];
    awayHistory.push({
      fixture_id: entry.fixture.id,
      completed_at_ms: entry.completed_at_ms,
      xg_for: entry.xg.away_xg,
      xg_against: entry.xg.home_xg,
    });
    histories.set(awayKey, awayHistory);
  }
  for (const entries of histories.values()) {
    entries.sort((left, right) => left.completed_at_ms - right.completed_at_ms || left.fixture_id.localeCompare(right.fixture_id));
  }

  const snapshots: HistoricalXGSnapshot[] = [];
  const fixturesWithFeatures = new Set<string>();
  for (const entry of joined) {
    const cutoff = Date.parse(entry.fixture.prediction_at);
    const homeKey = teamHistoryKey(entry.league, entry.fixture.league_slug, entry.fixture.home_team);
    const awayKey = teamHistoryKey(entry.league, entry.fixture.league_slug, entry.fixture.away_team);
    const eligibleHistory = (key: string) => (histories.get(key) ?? [])
      .filter((history) => history.fixture_id !== entry.fixture.id && history.completed_at_ms <= cutoff)
      .slice(-HISTORICAL_XG_FEATURE_POLICY.window_matches);
    const homeHistory = eligibleHistory(homeKey);
    const awayHistory = eligibleHistory(awayKey);
    if (homeHistory.length < HISTORICAL_XG_FEATURE_POLICY.minimum_prior_matches ||
      awayHistory.length < HISTORICAL_XG_FEATURE_POLICY.minimum_prior_matches) {
      continue;
    }
    const observations = [
      ...observationsForTeam(entry.fixture, "home", homeHistory),
      ...observationsForTeam(entry.fixture, "away", awayHistory),
    ];
    if (observations.length !== 4) throw new Error(`Expected four Understat observations for '${entry.fixture.id}'.`);
    snapshots.push({ fixture_id: entry.fixture.id, observations });
    fixturesWithFeatures.add(entry.fixture.id);
    const item = coverage.find((row) => row.season === entry.season && row.league === entry.league);
    if (item) item.xg_feature_fixtures += 1;
  }

  const base_dataset: HistoricalBacktestDataset = { fixtures: baseFixtures, odds, results };
  return {
    base_dataset,
    snapshots,
    coverage,
    feature_fixture_count: fixturesWithFeatures.size,
    joined_match_count: joined.length,
  };
}
