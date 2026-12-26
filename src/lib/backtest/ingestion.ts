import type { TeamStats } from "../data/types";
import {
  isSubjectForFixture,
  parseCanonicalMetricObservation,
  type CanonicalMetricObservation,
} from "../data/oracleContract";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";

export const PRE_MATCH_METRIC_KEYS = [
  "team_xg",
  "team_xga",
  "goals_scored",
  "goals_conceded",
  "corners_per_game",
] as const;

export type PreMatchMetricKey = (typeof PRE_MATCH_METRIC_KEYS)[number];
export type HistoricalPreMatchTeamStats = Partial<Record<PreMatchMetricKey, number>>;

export interface HistoricalPreMatchStats {
  as_of: string;
  sample_size: number;
  home: HistoricalPreMatchTeamStats;
  away: HistoricalPreMatchTeamStats;
}

export interface HistoricalFixture {
  id: string;
  league_slug: string;
  league_name: string;
  kickoff_at: string;
  /** The historical instant at which the Oracle is replayed. */
  prediction_at: string;
  /** Whether the source supplied this cutoff or the loader applied a configured lead time. */
  prediction_time_basis?: "source-reported" | "inferred-lead-time";
  home_team: string;
  away_team: string;
  neutral_site: boolean;
  /** Strictly point-in-time team data; actual results are held separately. */
  pre_match_stats?: HistoricalPreMatchStats;
  /** Canonical archived observations (e.g. Phase 6 or Understat snapshots), validated against this fixture. */
  pre_match_observations?: CanonicalMetricObservation[];
}

export type HistoricalOddsPhase = "decision" | "closing";
export type HistoricalOddsTimestampBasis =
  | "source-reported"
  | "inferred-decision-cutoff"
  | "inferred-pre-kickoff-close"
  /** A live provider response timestamped at client receipt, never relabelled
   * as a source-reported quote time. */
  | "client-observed-response";

export interface HistoricalOddsQuote {
  fixture_id: string;
  phase: HistoricalOddsPhase;
  observed_at: string;
  /** Timestamp provenance; inferred timestamps are never presented as source-reported. */
  timestamp_basis?: HistoricalOddsTimestampBasis;
  /** Raw odds column name when mapped from a tabular source. */
  source_column?: string;
  market_label: string;
  selection: string;
  line: number | null;
  decimal_odds: number;
  source: string;
  bookmaker: string | null;
}

export type HistoricalBoxScore = Partial<{
  [K in keyof TeamStats]: TeamStats[K];
}>;

export interface HistoricalGoalEvent {
  team: "home" | "away";
  minute: number;
}

export interface HistoricalMatchResult {
  fixture_id: string;
  home_score: number;
  away_score: number;
  home_stats?: HistoricalBoxScore;
  away_stats?: HistoricalBoxScore;
  goal_events?: HistoricalGoalEvent[];
}

export interface HistoricalBacktestDataset {
  fixtures: HistoricalFixture[];
  odds: HistoricalOddsQuote[];
  results: HistoricalMatchResult[];
}

export interface BacktestJsonFiles {
  fixtures: string;
  odds: string;
  results: string;
}

export class BacktestDatasetError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "BacktestDatasetError";
    this.path = path;
  }
}

const PRE_MATCH_KEYS = new Set<string>(PRE_MATCH_METRIC_KEYS);
const BOX_SCORE_KEYS = new Set<string>([
  "goals",
  "xg",
  "xga",
  "xgPerShot",
  "shots",
  "shotsOnTarget",
  "shotsOffTarget",
  "blockedShots",
  "corners",
  "goalKicks",
  "throwIns",
  "freeKicks",
  "penalties",
  "yellowCards",
  "redCards",
  "fouls",
  "offsides",
  "possession",
  "passes",
  "passAccuracy",
  "saves",
  "goalsConceded",
  "cleanSheet",
  "dribbling",
  "aerialBattlesWon",
  "interceptions",
  "tackles",
  "clearances",
  "avgCornersPerGame",
  "avgCardsPerGame",
]);
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new BacktestDatasetError(path, "expected an object.");
  return value;
}

function arrayAt(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new BacktestDatasetError(path, "expected an array.");
  return value;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const accepted = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!accepted.has(key)) {
      throw new BacktestDatasetError(`${path}.${key}`, "unexpected field.");
    }
  }
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BacktestDatasetError(path, "expected a non-empty string.");
  }
  return value.trim();
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, path);
}

function timestamp(value: unknown, path: string): { value: string; epoch_ms: number } {
  const raw = requiredString(value, path);
  const match = raw.match(ISO_DATETIME);
  const epochMs = Date.parse(raw);
  if (!match || !Number.isFinite(epochMs)) {
    throw new BacktestDatasetError(path, "expected an ISO-8601 date-time with a timezone.");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (year < 1 || calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 || calendarDate.getUTCDate() !== day) {
    throw new BacktestDatasetError(path, "contains an invalid calendar date.");
  }
  return { value: raw, epoch_ms: epochMs };
}

function finiteNumber(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    throw new BacktestDatasetError(path, `expected a finite number greater than or equal to ${minimum}.`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, path: string): number {
  const parsed = finiteNumber(value, path);
  if (!Number.isInteger(parsed)) {
    throw new BacktestDatasetError(path, "expected a non-negative integer.");
  }
  return parsed;
}

function positiveInteger(value: unknown, path: string): number {
  const parsed = finiteNumber(value, path, 1);
  if (!Number.isInteger(parsed)) {
    throw new BacktestDatasetError(path, "expected a positive integer.");
  }
  return parsed;
}

function parsePreMatchTeam(
  value: unknown,
  path: string,
): HistoricalPreMatchTeamStats {
  const input = recordAt(value, path);
  exactKeys(input, PRE_MATCH_METRIC_KEYS, path);
  const stats: HistoricalPreMatchTeamStats = {};
  for (const key of PRE_MATCH_METRIC_KEYS) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;
    stats[key] = finiteNumber(raw, `${path}.${key}`);
  }
  return stats;
}

function parsePreMatchStats(value: unknown, path: string): HistoricalPreMatchStats {
  const input = recordAt(value, path);
  exactKeys(input, ["as_of", "sample_size", "home", "away"], path);
  const asOf = timestamp(input.as_of, `${path}.as_of`);
  return {
    as_of: asOf.value,
    sample_size: positiveInteger(input.sample_size, `${path}.sample_size`),
    home: parsePreMatchTeam(input.home, `${path}.home`),
    away: parsePreMatchTeam(input.away, `${path}.away`),
  };
}

function parseBoxScore(value: unknown, path: string): HistoricalBoxScore {
  const input = recordAt(value, path);
  exactKeys(input, [...BOX_SCORE_KEYS], path);
  const output: HistoricalBoxScore = {};
  for (const [key, raw] of Object.entries(input)) {
    if (raw === null) {
      (output as Record<string, unknown>)[key] = null;
      continue;
    }
    if (key === "cleanSheet") {
      if (typeof raw !== "boolean") {
        throw new BacktestDatasetError(`${path}.${key}`, "expected a boolean or null.");
      }
      (output as Record<string, unknown>)[key] = raw;
      continue;
    }
    const valueNumber = finiteNumber(raw, `${path}.${key}`);
    if (key === "possession" || key === "passAccuracy") {
      if (valueNumber > 100) {
        throw new BacktestDatasetError(`${path}.${key}`, "percentage values must not exceed 100.");
      }
    }
    (output as Record<string, unknown>)[key] = valueNumber;
  }
  return output;
}

function parsePreMatchObservations(
  value: unknown,
  path: string,
  match: Pick<HistoricalFixture, "id" | "league_slug" | "kickoff_at" | "prediction_at" | "home_team" | "away_team">,
): CanonicalMetricObservation[] {
  const predictionAt = Date.parse(match.prediction_at);
  const predictionDate = new Date(predictionAt).toISOString().slice(0, 10);
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: match.league_slug,
    eventId: match.id,
    homeTeam: match.home_team,
    awayTeam: match.away_team,
    date: match.kickoff_at,
    state: "pre",
  });

  return arrayAt(value, path).map((raw, index) => {
    const observationPath = `${path}[${index}]`;
    const parsed = parseCanonicalMetricObservation(raw);
    if (!parsed.success) {
      throw new BacktestDatasetError(
        observationPath,
        parsed.issues[0]?.message ?? "invalid canonical observation.",
      );
    }
    if (!isSubjectForFixture(parsed.data.subject, identity)) {
      throw new BacktestDatasetError(observationPath, "subject identity does not match this fixture.");
    }
    if (![
      "team_xG", "team_xGA", "goals_scored", "goals_conceded", "corner_average_per_game",
    ].includes(parsed.data.metric)) {
      throw new BacktestDatasetError(observationPath, "metric is not supported as a pre-match team observation.");
    }
    const sourceName = parsed.data.provenance.source_name;
    const fetchMethod = parsed.data.provenance.fetch_method;
    const recognizedSource = sourceName === "Oracle Academy" && fetchMethod === "local_dataset" ||
      ["soccerdata", "qiuxiaoce", "Understat"].includes(sourceName) && fetchMethod === "python_scraper";
    if (!recognizedSource) {
      throw new BacktestDatasetError(observationPath, "source provenance is not recognized for Phase 8 historical inputs.");
    }
    if (Date.parse(parsed.data.provenance.timestamp) > predictionAt ||
      parsed.data.provenance.as_of_date > predictionDate) {
      throw new BacktestDatasetError(observationPath, "observation provenance must not be later than prediction_at.");
    }
    return parsed.data as CanonicalMetricObservation;
  });
}

function parseFixture(value: unknown, index: number): HistoricalFixture {
  const path = `fixtures[${index}]`;
  const input = recordAt(value, path);
  exactKeys(input, [
    "id", "league_slug", "league_name", "kickoff_at", "prediction_at",
    "prediction_time_basis", "home_team", "away_team", "neutral_site",
    "pre_match_stats", "pre_match_observations",
  ], path);

  const kickoff = timestamp(input.kickoff_at, `${path}.kickoff_at`);
  const predictionAt = timestamp(input.prediction_at, `${path}.prediction_at`);
  if (predictionAt.epoch_ms >= kickoff.epoch_ms) {
    throw new BacktestDatasetError(`${path}.prediction_at`, "must be strictly before kickoff.");
  }
  if (input.prediction_time_basis !== undefined &&
    input.prediction_time_basis !== "source-reported" &&
    input.prediction_time_basis !== "inferred-lead-time") {
    throw new BacktestDatasetError(`${path}.prediction_time_basis`, "unsupported prediction-time basis.");
  }

  const id = requiredString(input.id, `${path}.id`);
  const leagueSlug = requiredString(input.league_slug, `${path}.league_slug`);
  const leagueName = requiredString(input.league_name, `${path}.league_name`);
  const homeTeam = requiredString(input.home_team, `${path}.home_team`);
  const awayTeam = requiredString(input.away_team, `${path}.away_team`);
  if (homeTeam.localeCompare(awayTeam, undefined, { sensitivity: "accent" }) === 0) {
    throw new BacktestDatasetError(path, "home_team and away_team must be different.");
  }
  if (input.neutral_site !== undefined && typeof input.neutral_site !== "boolean") {
    throw new BacktestDatasetError(`${path}.neutral_site`, "expected a boolean.");
  }

  const match = {
    id,
    league_slug: leagueSlug,
    league_name: leagueName,
    kickoff_at: kickoff.value,
    prediction_at: predictionAt.value,
    home_team: homeTeam,
    away_team: awayTeam,
  };
  let preMatchStats: HistoricalPreMatchStats | undefined;
  if (input.pre_match_stats !== undefined && input.pre_match_stats !== null) {
    preMatchStats = parsePreMatchStats(input.pre_match_stats, `${path}.pre_match_stats`);
    if (Date.parse(preMatchStats.as_of) > predictionAt.epoch_ms) {
      throw new BacktestDatasetError(`${path}.pre_match_stats.as_of`, "must not be later than prediction_at.");
    }
  }
  const preMatchObservations = input.pre_match_observations === undefined || input.pre_match_observations === null
    ? undefined
    : parsePreMatchObservations(input.pre_match_observations, `${path}.pre_match_observations`, match);

  return {
    ...match,
    ...(input.prediction_time_basis ? { prediction_time_basis: input.prediction_time_basis } : {}),
    neutral_site: input.neutral_site as boolean | undefined ?? false,
    ...(preMatchStats ? { pre_match_stats: preMatchStats } : {}),
    ...(preMatchObservations ? { pre_match_observations: preMatchObservations } : {}),
  };
}

function parseOddsQuote(
  value: unknown,
  index: number,
  fixturesById: ReadonlyMap<string, HistoricalFixture>,
): HistoricalOddsQuote {
  const path = `odds[${index}]`;
  const input = recordAt(value, path);
  exactKeys(input, [
    "fixture_id", "phase", "observed_at", "timestamp_basis", "source_column",
    "market_label", "selection", "line", "decimal_odds", "source", "bookmaker",
  ], path);

  const fixtureId = requiredString(input.fixture_id, `${path}.fixture_id`);
  const fixture = fixturesById.get(fixtureId);
  if (!fixture) throw new BacktestDatasetError(`${path}.fixture_id`, "does not reference a known fixture.");
  if (input.phase !== "decision" && input.phase !== "closing") {
    throw new BacktestDatasetError(`${path}.phase`, "must be 'decision' or 'closing'.");
  }
  const observedAt = timestamp(input.observed_at, `${path}.observed_at`);
  const timestampBasis = input.timestamp_basis;
  if (timestampBasis !== undefined && timestampBasis !== "source-reported" &&
      timestampBasis !== "inferred-decision-cutoff" && timestampBasis !== "inferred-pre-kickoff-close" &&
      timestampBasis !== "client-observed-response") {
    throw new BacktestDatasetError(`${path}.timestamp_basis`, "unsupported odds timestamp basis.");
  }
  if ((timestampBasis === "inferred-decision-cutoff" && input.phase !== "decision") ||
    (timestampBasis === "inferred-pre-kickoff-close" && input.phase !== "closing")) {
    throw new BacktestDatasetError(`${path}.timestamp_basis`, "inferred odds timestamp basis does not match phase.");
  }
  const sourceColumn = optionalString(input.source_column, `${path}.source_column`);
  const predictionMs = Date.parse(fixture.prediction_at);
  const kickoffMs = Date.parse(fixture.kickoff_at);
  if (input.phase === "decision" && observedAt.epoch_ms > predictionMs) {
    throw new BacktestDatasetError(`${path}.observed_at`, "decision odds must be available by prediction_at.");
  }
  if (input.phase === "closing" &&
    (observedAt.epoch_ms < predictionMs || observedAt.epoch_ms >= kickoffMs)) {
    throw new BacktestDatasetError(`${path}.observed_at`, "closing odds must be at or after prediction_at and strictly before kickoff.");
  }

  let line: number | null = null;
  if (input.line !== undefined && input.line !== null) {
    if (typeof input.line !== "number" || !Number.isFinite(input.line)) {
      throw new BacktestDatasetError(`${path}.line`, "expected a finite number or null.");
    }
    line = input.line;
  }
  if (input.bookmaker !== undefined && input.bookmaker !== null &&
    (typeof input.bookmaker !== "string" || input.bookmaker.trim().length === 0)) {
    throw new BacktestDatasetError(`${path}.bookmaker`, "expected a non-empty string or null.");
  }

  return {
    fixture_id: fixtureId,
    phase: input.phase,
    observed_at: observedAt.value,
    ...(timestampBasis ? { timestamp_basis: timestampBasis } : {}),
    ...(sourceColumn ? { source_column: sourceColumn } : {}),
    market_label: requiredString(input.market_label, `${path}.market_label`),
    selection: requiredString(input.selection, `${path}.selection`),
    line,
    decimal_odds: finiteNumber(input.decimal_odds, `${path}.decimal_odds`, Number.MIN_VALUE) > 1
      ? input.decimal_odds as number
      : (() => { throw new BacktestDatasetError(`${path}.decimal_odds`, "decimal odds must be greater than 1."); })(),
    source: requiredString(input.source, `${path}.source`),
    bookmaker: input.bookmaker == null ? null : (input.bookmaker as string).trim(),
  };
}

function parseGoalEvents(value: unknown, path: string): HistoricalGoalEvent[] {
  return arrayAt(value, path).map((event, index) => {
    const eventPath = `${path}[${index}]`;
    const input = recordAt(event, eventPath);
    exactKeys(input, ["team", "minute"], eventPath);
    if (input.team !== "home" && input.team !== "away") {
      throw new BacktestDatasetError(`${eventPath}.team`, "must be 'home' or 'away'.");
    }
    const minute = nonNegativeInteger(input.minute, `${eventPath}.minute`);
    if (minute > 130) throw new BacktestDatasetError(`${eventPath}.minute`, "must be 130 or lower.");
    return { team: input.team, minute };
  });
}

function parseResult(value: unknown, index: number): HistoricalMatchResult {
  const path = `results[${index}]`;
  const input = recordAt(value, path);
  exactKeys(input, [
    "fixture_id", "home_score", "away_score", "home_stats", "away_stats", "goal_events",
  ], path);
  return {
    fixture_id: requiredString(input.fixture_id, `${path}.fixture_id`),
    home_score: nonNegativeInteger(input.home_score, `${path}.home_score`),
    away_score: nonNegativeInteger(input.away_score, `${path}.away_score`),
    ...(input.home_stats !== undefined && input.home_stats !== null
      ? { home_stats: parseBoxScore(input.home_stats, `${path}.home_stats`) }
      : {}),
    ...(input.away_stats !== undefined && input.away_stats !== null
      ? { away_stats: parseBoxScore(input.away_stats, `${path}.away_stats`) }
      : {}),
    ...(input.goal_events !== undefined && input.goal_events !== null
      ? { goal_events: parseGoalEvents(input.goal_events, `${path}.goal_events`) }
      : {}),
  };
}

/**
 * Parse and validate local JSON-shaped historical fixtures, odds, and results.
 * Separate collections prevent result/closing-price data from entering the
 * pre-match prediction context. No network or provider access occurs here.
 */
export function ingestHistoricalDataset(input: unknown): HistoricalBacktestDataset {
  const dataset = recordAt(input, "dataset");
  exactKeys(dataset, ["fixtures", "odds", "results"], "dataset");

  const fixtures = arrayAt(dataset.fixtures, "fixtures").map(parseFixture);
  const fixturesById = new Map<string, HistoricalFixture>();
  for (const fixture of fixtures) {
    if (fixturesById.has(fixture.id)) {
      throw new BacktestDatasetError("fixtures", `duplicate fixture id '${fixture.id}'.`);
    }
    fixturesById.set(fixture.id, fixture);
  }

  const odds = arrayAt(dataset.odds, "odds").map((quote, index) =>
    parseOddsQuote(quote, index, fixturesById),
  );
  const results = arrayAt(dataset.results, "results").map(parseResult);
  const resultIds = new Set<string>();
  results.forEach((result, index) => {
    if (!fixturesById.has(result.fixture_id)) {
      throw new BacktestDatasetError(`results[${index}].fixture_id`, "does not reference a known fixture.");
    }
    if (resultIds.has(result.fixture_id)) {
      throw new BacktestDatasetError("results", `duplicate result for fixture '${result.fixture_id}'.`);
    }
    resultIds.add(result.fixture_id);
  });

  return { fixtures, odds, results };
}

/** Accept the common three-file JSON layout without adding a filesystem dependency. */
export function ingestHistoricalJsonFiles(files: BacktestJsonFiles): HistoricalBacktestDataset {
  const parse = (content: string, path: string): unknown => {
    try {
      return JSON.parse(content) as unknown;
    } catch {
      throw new BacktestDatasetError(path, "contains invalid JSON.");
    }
  };
  return ingestHistoricalDataset({
    fixtures: parse(files.fixtures, "fixtures.json"),
    odds: parse(files.odds, "odds.json"),
    results: parse(files.results, "results.json"),
  });
}
