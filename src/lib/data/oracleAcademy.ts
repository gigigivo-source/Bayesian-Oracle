/**
 * Oracle Academy: point-in-time baselines from local, completed-match history.
 *
 * No dataset is bundled here. Production reads only the local database history
 * layer; tests inject small JSON fixtures through `dataset_loader`. Rows without
 * a usable completion/availability date are never admitted to a baseline.
 */

import { loadHistoricalMatches } from "./historical";
import type { HistoricalMatch } from "./historical";
import type {
  CanonicalFixtureIdentity,
  CanonicalMetricKey,
  CanonicalMetricObservation,
  CanonicalTeamSubjectIdentity,
} from "./oracleContract";
import type { MockSourceAdapter } from "./oracleOrchestrator";
import type { MatchStatsQuery } from "./types";

export const ORACLE_ACADEMY_SOURCE = "Oracle Academy" as const;

/** Team/competition baselines the local Academy can calculate honestly. */
export const ORACLE_ACADEMY_METRICS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
] as const satisfies readonly CanonicalMetricKey[];

/**
 * Minimal historical row. `available_at` may be an ISO timestamp, or a date-only
 * value when the source has no time precision. Date-only rows from the target
 * kickoff day are excluded because their before/after ordering is unknowable.
 */
export interface OracleAcademyHistoricalMatch {
  competition_slug: string;
  home_team: string;
  away_team: string;
  available_at: string;
  home: {
    goals?: number | null;
    xg?: number | null;
    corners?: number | null;
  };
  away: {
    goals?: number | null;
    xg?: number | null;
    corners?: number | null;
  };
}

export interface OracleAcademyQuery {
  match: MatchStatsQuery;
  fixture: CanonicalFixtureIdentity;
  requested_fields: readonly CanonicalMetricKey[];
  /** Target kickoff cutoff; only evidence available strictly before this is used. */
  as_of_date: string;
}

export interface OracleAcademyDatasetLoader {
  (match: MatchStatsQuery): Promise<readonly OracleAcademyHistoricalMatch[]>;
}

export interface OracleAcademyDatasetOptions {
  /** Keep the historical load isolated from shared cache state. */
  readOnly?: boolean;
}

interface ParsedAvailability {
  epoch_ms: number;
  utc_date: string;
  date_only: boolean;
}

interface MetricAccumulator {
  total: number;
  sample_size: number;
  latest_epoch_ms: number;
  latest_as_of_date: string;
}

interface SideAccumulators {
  home: Map<typeof ORACLE_ACADEMY_METRICS[number], MetricAccumulator>;
  away: Map<typeof ORACLE_ACADEMY_METRICS[number], MetricAccumulator>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_LOCAL_HISTORY_MATCHES = 6_000;

function normalizeIdentityPart(value: string): string {
  return value.trim().toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function validCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAcademyHistoricalMatch(value: unknown): value is OracleAcademyHistoricalMatch {
  if (!isRecord(value) || !isRecord(value.home) || !isRecord(value.away)) return false;
  return typeof value.competition_slug === "string" &&
    typeof value.home_team === "string" &&
    typeof value.away_team === "string" &&
    typeof value.available_at === "string";
}

function parseAvailability(value: string): ParsedAvailability | null {
  if (ISO_DATE.test(value)) {
    if (!validCalendarDate(value)) return null;
    return {
      epoch_ms: Date.parse(`${value}T00:00:00.000Z`),
      utc_date: value,
      date_only: true,
    };
  }
  if (!ISO_DATE_TIME.test(value) || !validCalendarDate(value.slice(0, 10))) return null;
  const epochMs = Date.parse(value);
  if (!Number.isFinite(epochMs)) return null;
  return {
    epoch_ms: epochMs,
    utc_date: new Date(epochMs).toISOString().slice(0, 10),
    date_only: false,
  };
}

function parseAsOfCutoff(value: string): ParsedAvailability | null {
  return parseAvailability(value);
}

function availableBefore(
  availableAt: ParsedAvailability,
  cutoff: ParsedAvailability,
): boolean {
  if (availableAt.date_only) {
    // A date-only result has no reliable completion time: require a prior day.
    return availableAt.utc_date < cutoff.utc_date;
  }
  return availableAt.epoch_ms < cutoff.epoch_ms;
}

function validMetricValue(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function addValue(
  accumulator: MetricAccumulator,
  value: unknown,
  availableAt: ParsedAvailability,
): void {
  if (!validMetricValue(value)) return;
  accumulator.total += value;
  accumulator.sample_size += 1;
  if (availableAt.epoch_ms >= accumulator.latest_epoch_ms) {
    accumulator.latest_epoch_ms = availableAt.epoch_ms;
    accumulator.latest_as_of_date = availableAt.utc_date;
  }
}

function accumulatorsFor(requestedFields: readonly CanonicalMetricKey[]): SideAccumulators {
  const makeSide = () => new Map(
    ORACLE_ACADEMY_METRICS
      .filter((metric) => requestedFields.includes(metric))
      .map((metric) => [metric, {
        total: 0,
        sample_size: 0,
        latest_epoch_ms: Number.NEGATIVE_INFINITY,
        latest_as_of_date: "",
      } satisfies MetricAccumulator]),
  ) as SideAccumulators["home"];
  return { home: makeSide(), away: makeSide() };
}

function historicalValue(
  metric: typeof ORACLE_ACADEMY_METRICS[number],
  own: OracleAcademyHistoricalMatch["home"],
  opponent: OracleAcademyHistoricalMatch["away"],
): unknown {
  switch (metric) {
    case "team_xG": return own.xg;
    case "team_xGA": return opponent.xg;
    case "goals_scored": return own.goals;
    case "goals_conceded": return opponent.goals;
    case "corner_average_per_game": return own.corners;
  }
}

function accumulateTeamMatch(
  accumulators: Map<typeof ORACLE_ACADEMY_METRICS[number], MetricAccumulator>,
  own: OracleAcademyHistoricalMatch["home"],
  opponent: OracleAcademyHistoricalMatch["away"],
  availableAt: ParsedAvailability,
): void {
  for (const [metric, accumulator] of accumulators) {
    addValue(accumulator, historicalValue(metric, own, opponent), availableAt);
  }
}

function roundedAverage(accumulator: MetricAccumulator): number {
  return Math.round((accumulator.total / accumulator.sample_size + Number.EPSILON) * 100) / 100;
}

function subjectFor(
  side: "home" | "away",
  fixture: CanonicalFixtureIdentity,
): CanonicalTeamSubjectIdentity {
  return {
    entity_type: "team",
    canonical_team_id: side === "home"
      ? fixture.canonical_home_team_id
      : fixture.canonical_away_team_id,
    canonical_competition_id: fixture.canonical_competition_id,
    canonical_event_id: fixture.canonical_event_id,
    home_away_orientation: side,
  };
}

function unitFor(metric: typeof ORACLE_ACADEMY_METRICS[number]): "goals" | "corners_per_game" {
  return metric === "corner_average_per_game" ? "corners_per_game" : "goals";
}

function createObservation(
  metric: typeof ORACLE_ACADEMY_METRICS[number],
  value: number,
  side: "home" | "away",
  fixture: CanonicalFixtureIdentity,
  accumulator: MetricAccumulator,
  timestamp: string,
): CanonicalMetricObservation {
  return {
    metric,
    value,
    unit: unitFor(metric),
    measurement_basis: "historical_average",
    subject: subjectFor(side, fixture),
    provenance: {
      source_name: ORACLE_ACADEMY_SOURCE,
      timestamp,
      as_of_date: accumulator.latest_as_of_date,
      measurement_basis: "historical_average",
      sample_size: accumulator.sample_size,
      fetch_method: "local_dataset",
    },
  } as CanonicalMetricObservation;
}

/**
 * Select and average only records whose result was available before the target
 * kickoff. Same-day date-only rows are excluded; timestamped rows must be
 * strictly earlier than the exact cutoff. No missing value is replaced by 0.
 */
export function queryOracleAcademy(
  query: OracleAcademyQuery,
  dataset: readonly OracleAcademyHistoricalMatch[],
  now: () => number = Date.now,
): { observations: CanonicalMetricObservation[]; sample_sizes: Record<string, number> } {
  const cutoff = parseAsOfCutoff(query.as_of_date);
  if (!cutoff) return { observations: [], sample_sizes: {} };

  const competitionKey = normalizeIdentityPart(query.match.leagueSlug);
  const targetTeamKeys = {
    home: normalizeIdentityPart(query.match.homeTeam),
    away: normalizeIdentityPart(query.match.awayTeam),
  };
  if (!competitionKey || !targetTeamKeys.home || !targetTeamKeys.away ||
    !query.match.leagueSlug.trim() || !query.match.homeTeam.trim() || !query.match.awayTeam.trim() ||
    targetTeamKeys.home === targetTeamKeys.away) {
    return { observations: [], sample_sizes: {} };
  }
  const eventKey = normalizeIdentityPart(query.match.eventId);
  if (!eventKey ||
    query.fixture.canonical_competition_id !== `competition:${competitionKey}` ||
    query.fixture.canonical_event_id !== `event:${competitionKey}:${eventKey}` ||
    query.fixture.canonical_home_team_id !== `team:${competitionKey}:${targetTeamKeys.home}` ||
    query.fixture.canonical_away_team_id !== `team:${competitionKey}:${targetTeamKeys.away}`) {
    return { observations: [], sample_sizes: {} };
  }

  const accumulators = accumulatorsFor(query.requested_fields);
  for (const candidate of dataset) {
    if (!isAcademyHistoricalMatch(candidate)) continue;
    const record = candidate;
    const availability = parseAvailability(record.available_at);
    if (!availability || !availableBefore(availability, cutoff)) continue;
    if (normalizeIdentityPart(record.competition_slug) !== competitionKey) continue;

    const homeKey = normalizeIdentityPart(record.home_team);
    const awayKey = normalizeIdentityPart(record.away_team);
    if (!homeKey || !awayKey || homeKey === awayKey) continue;

    if (homeKey === targetTeamKeys.home) {
      accumulateTeamMatch(accumulators.home, record.home, record.away, availability);
    } else if (awayKey === targetTeamKeys.home) {
      accumulateTeamMatch(accumulators.home, record.away, record.home, availability);
    }

    if (homeKey === targetTeamKeys.away) {
      accumulateTeamMatch(accumulators.away, record.home, record.away, availability);
    } else if (awayKey === targetTeamKeys.away) {
      accumulateTeamMatch(accumulators.away, record.away, record.home, availability);
    }
  }

  const timestamp = new Date(now()).toISOString();
  const observations: CanonicalMetricObservation[] = [];
  const sampleSizes: Record<string, number> = {};
  for (const side of ["home", "away"] as const) {
    for (const [metric, accumulator] of accumulators[side]) {
      if (accumulator.sample_size === 0) continue;
      observations.push(createObservation(
        metric,
        roundedAverage(accumulator),
        side,
        query.fixture,
        accumulator,
        timestamp,
      ));
      sampleSizes[`${side}.${metric}`] = accumulator.sample_size;
    }
  }
  return { observations, sample_sizes: sampleSizes };
}

/**
 * Load the existing database-backed historical results only. Other historical
 * layers (GitHub, OpenFootball, ESPN) are intentionally disabled here: Academy
 * is a local fallback, not another live-provider walk. Date-only match records
 * retain date precision so the query excludes same-day rows conservatively.
 */
export async function loadOracleAcademyDataset(
  match: MatchStatsQuery,
  options: OracleAcademyDatasetOptions = {},
): Promise<readonly OracleAcademyHistoricalMatch[]> {
  const cutoff = parseAsOfCutoff(match.date);
  if (!cutoff) return [];

  const historical = await loadHistoricalMatches({
    leagueSlug: match.leagueSlug,
    seasons: 50,
    minMatches: 1,
    maxMatches: MAX_LOCAL_HISTORY_MATCHES,
    layers: ["database"],
    ...(options.readOnly === true ? { readOnly: true } : {}),
  });
  return historical.matches
    .map((row: HistoricalMatch) => ({
      competition_slug: row.leagueSlug,
      home_team: row.homeTeam,
      away_team: row.awayTeam,
      available_at: row.matchDate.slice(0, 10),
      home: { goals: row.homeGoals },
      away: { goals: row.awayGoals },
    }))
    .filter((row) => {
      const availability = parseAvailability(row.available_at);
      return availability !== null && availableBefore(availability, cutoff);
    });
}

export interface OracleAcademyAdapterOptions {
  match: MatchStatsQuery;
  dataset_loader?: OracleAcademyDatasetLoader;
  now?: () => number;
  /** Prevent the default historical loader from populating shared caches. */
  readOnly?: boolean;
}

/** Build the conditional, final-fallback adapter consumed by Universal Ask. */
export function createOracleAcademyAdapter(
  options: OracleAcademyAdapterOptions,
): MockSourceAdapter {
  const datasetLoader = options.dataset_loader ?? ((match: MatchStatsQuery) =>
    loadOracleAcademyDataset(match, options.readOnly === true ? { readOnly: true } : {}));
  return {
    source_name: ORACLE_ACADEMY_SOURCE,
    supports: [
      "team_xG",
      "team_xGA",
      "goals_scored",
      "goals_conceded",
      "corner_average_per_game",
      // A raw match corner count is not a historical average, so this field is
      // eligible for an explicit exhausted state but is never synthesized.
      "raw_corner_count",
    ],
    speed_tier: "slow",
    reliability: 0.99,
    credentials_available: true,
    timeout_ms: 2_500,
    fallback_only: true,
    fetch: async (request, { signal }) => {
      if (signal.aborted) return { kind: "failure", reason: "timeout" };
      const dataset = await datasetLoader(options.match);
      if (signal.aborted) return { kind: "failure", reason: "timeout" };
      const result = queryOracleAcademy({
        match: options.match,
        fixture: request.fixture,
        requested_fields: request.fields,
        as_of_date: options.match.date,
      }, dataset, options.now);
      return { kind: "observations", observations: result.observations };
    },
  };
}
