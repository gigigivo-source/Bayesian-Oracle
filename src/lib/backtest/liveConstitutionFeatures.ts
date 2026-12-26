// Live-provider counterpart to the frozen archived feature extractor.
//
// The archive path in constitutionGuardedFeatures.ts is intentionally frozen:
// it only accepts the original Understat/Oracle Academy provenance and decision
// odds. Live V8 can consume real provider averages without relabelling them,
// but only through the explicit source/metric/basis policies below. This is a
// live input adapter, not a change to the v8-no-cheat-1 training protocol.

import {
  isSubjectForFixture,
  type CanonicalFixtureIdentity,
  type CanonicalMetricObservation,
  type MeasurementBasis,
} from "../data/oracleContract";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import type { HistoricalFixture, HistoricalOddsQuote } from "./ingestion";
import { isRealBookmakerName } from "../market-odds";
import {
  archivedDecisionMarkets,
  bestArchivedDecisionMarket,
} from "./v6Archive";
import type {
  ConstitutionFeatureSet,
  ConstitutionMetric,
  ConstitutionObservationAudit,
  ConstitutionSide,
} from "./constitutionGuardedFeatures";

const ALL_LIVE_METRICS: readonly ConstitutionMetric[] = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
];

interface LiveSourcePolicy {
  metrics: ReadonlySet<ConstitutionMetric>;
  bases: ReadonlySet<MeasurementBasis>;
  /** Native REST adapters have no fetch_method; Python/local adapters do. */
  fetchMethod?: "python_scraper" | "local_dataset";
}

function sourcePolicy(
  metrics: readonly ConstitutionMetric[],
  bases: readonly MeasurementBasis[],
  fetchMethod?: "python_scraper" | "local_dataset",
): LiveSourcePolicy {
  return {
    metrics: new Set(metrics),
    bases: new Set(bases),
    ...(fetchMethod ? { fetchMethod } : {}),
  };
}

/**
 * These are the only live mappings accepted by the adapter. In particular,
 * ESPN does not supply xG/corners here and BZOOIRO does not supply goals or
 * corners. PitchAPI retains its real season_average basis; it is not relabelled
 * as Understat rolling data. Other sources still require their own verified
 * policy before they can be used by V8.
 */
const LIVE_SOURCE_POLICIES: Readonly<Record<string, LiveSourcePolicy>> = {
  Bzzoiro: sourcePolicy(["team_xG", "team_xGA"], ["rolling_average"]),
  // ESPN's native last-five handler reports rolling_average. The live extractor
  // also accepts an already-canonical season_average goals observation when the
  // upstream contract explicitly supplies that tag; neither basis is rewritten.
  ESPN: sourcePolicy(["goals_scored", "goals_conceded"], ["rolling_average", "season_average"]),
  PitchAPI: sourcePolicy(ALL_LIVE_METRICS, ["season_average"]),
  Understat: sourcePolicy(["team_xG", "team_xGA"], ["rolling_average"], "python_scraper"),
  "Oracle Academy": sourcePolicy(
    ["goals_scored", "goals_conceded", "corner_average_per_game"],
    ["historical_average"],
    "local_dataset",
  ),
};

// Keep the registry's relative preference where policies overlap. The selected
// source remains in observationAudit; it is never rewritten to a legacy source.
const LIVE_SOURCE_PRIORITY = [
  "Bzzoiro",
  "ESPN",
  "Understat",
  "PitchAPI",
  "Oracle Academy",
] as const;
const SOURCE_PRIORITY = new Map<string, number>(
  LIVE_SOURCE_PRIORITY.map((source, index) => [source, index]),
);

interface LiveObservationRule {
  metric: ConstitutionMetric;
  unit: "goals" | "corners_per_game";
  minimumSampleSize: number;
}

const RULES: Readonly<Record<ConstitutionMetric, LiveObservationRule>> = {
  team_xG: { metric: "team_xG", unit: "goals", minimumSampleSize: 3 },
  team_xGA: { metric: "team_xGA", unit: "goals", minimumSampleSize: 3 },
  goals_scored: { metric: "goals_scored", unit: "goals", minimumSampleSize: 1 },
  goals_conceded: { metric: "goals_conceded", unit: "goals", minimumSampleSize: 1 },
  corner_average_per_game: {
    metric: "corner_average_per_game",
    unit: "corners_per_game",
    minimumSampleSize: 1,
  },
};

interface ReadResult {
  value: number;
  audit: ConstitutionObservationAudit;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_DATETIME.test(value) && Number.isFinite(Date.parse(value));
}

function validAsOfDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Select one causally valid observation for a side/metric.
 *
 * Relevant rows are counted before temporal/sample/value checks. A source with
 * duplicate or malformed relevant rows is skipped rather than silently choosing
 * a convenient copy. If several providers have a valid row, the explicit live
 * priority chooses one and retains its original source in the audit.
 */
function readLiveObservation(
  side: ConstitutionSide,
  rule: LiveObservationRule,
  observations: readonly CanonicalMetricObservation[],
  identity: CanonicalFixtureIdentity,
  cutoffMs: number,
  kickoffMs: number,
  predictionDate: string,
  onIssue?: (issue: string) => void,
): ReadResult | null {
  const relevantBySource = new Map<string, CanonicalMetricObservation[]>();
  for (const observation of observations) {
    const provenance = observation.provenance;
    const source = provenance?.source_name;
    if (!source || !LIVE_SOURCE_POLICIES[source] ||
        observation.metric !== rule.metric || observation.unit !== rule.unit ||
        observation.subject?.entity_type !== "team" ||
        observation.subject?.home_away_orientation !== side ||
        !observation.subject || !isSubjectForFixture(observation.subject, identity)) continue;
    const rows = relevantBySource.get(source) ?? [];
    rows.push(observation);
    relevantBySource.set(source, rows);
  }

  const candidates: Array<{ observation: CanonicalMetricObservation; priority: number }> = [];
  for (const [source, rows] of relevantBySource) {
    if (rows.length !== 1) continue;
    const observation = rows[0]!;
    const provenance = observation.provenance;
    const policy = LIVE_SOURCE_POLICIES[source];
    if (!provenance || !policy ||
        !policy.metrics.has(rule.metric) ||
        !policy.bases.has(observation.measurement_basis) ||
        provenance.measurement_basis !== observation.measurement_basis ||
        (policy.fetchMethod
          ? provenance.fetch_method !== policy.fetchMethod
          : provenance.fetch_method !== undefined)) continue;

    const timestampMs = Date.parse(provenance.timestamp);
    if (!Number.isInteger(provenance.sample_size) ||
        (provenance.sample_size ?? 0) < rule.minimumSampleSize ||
        !validTimestamp(provenance.timestamp) ||
        !validAsOfDate(provenance.as_of_date) ||
        provenance.as_of_date > predictionDate ||
        !finiteNonNegative(observation.value)) continue;

    // Preserve the original Understat strict-cutoff rule. Other explicitly
    // mapped live providers may be retrieved at the cutoff itself; all source
    // rows must still precede kickoff and the provider handlers enforce their
    // own historical-event cutoff.
    const afterCutoff = source === "Understat"
      ? !Number.isFinite(timestampMs) || timestampMs >= cutoffMs
      : !Number.isFinite(timestampMs) || timestampMs > cutoffMs;
    if (afterCutoff || !Number.isFinite(timestampMs) || timestampMs >= kickoffMs) continue;
    candidates.push({ observation, priority: SOURCE_PRIORITY.get(source) ?? Number.MAX_SAFE_INTEGER });
  }

  candidates.sort((left, right) => left.priority - right.priority);
  const selected = candidates[0]?.observation;
  if (!selected) {
    const observed = observations
      .filter((observation) => observation.metric === rule.metric &&
        observation.subject?.home_away_orientation === side)
      .map((observation) =>
        `${observation.provenance?.source_name ?? "unknown"}:${observation.measurement_basis}`);
    const detail = observed.length > 0 ? ` [${[...new Set(observed)].join(", ")}]` : "";
    onIssue?.(`no_valid_${side}_${rule.metric}${detail}`);
    return null;
  }
  return {
    value: selected.value,
    audit: {
      side,
      metric: rule.metric,
      source: selected.provenance.source_name,
      timestamp: selected.provenance.timestamp,
      asOfDate: selected.provenance.as_of_date,
    },
  };
}

/**
 * Extract the live V8 feature vector from explicitly mapped provider canonical
 * observations. The market remains a complete, same-book decision-time line;
 * closing and aggregate/consensus markets are not admitted by this function.
 */
export function extractLiveConstitutionFeatures(
  fixture: HistoricalFixture,
  quotes: readonly HistoricalOddsQuote[],
  observations: readonly CanonicalMetricObservation[],
  onIssue?: (issue: string) => void,
): ConstitutionFeatureSet | null {
  const cutoffMs = Date.parse(fixture.prediction_at);
  const kickoffMs = Date.parse(fixture.kickoff_at);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(kickoffMs) || cutoffMs >= kickoffMs) {
    onIssue?.("invalid_fixture_cutoff");
    return null;
  }
  const predictionDate = new Date(cutoffMs).toISOString().slice(0, 10);
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  });

  // Filter ineligible feed/consensus labels before choosing the best line. A
  // bad aggregate row must not hide a valid named-book decision line.
  const markets = archivedDecisionMarkets(fixture, quotes)
    .filter((market) => isRealBookmakerName(market.bookmaker));
  const market = bestArchivedDecisionMarket(markets);
  if (!market) {
    onIssue?.("no_complete_named_book_decision_line");
    return null;
  }

  const read = (side: ConstitutionSide, metric: ConstitutionMetric): ReadResult | null =>
    readLiveObservation(
      side,
      RULES[metric],
      observations,
      identity,
      cutoffMs,
      kickoffMs,
      predictionDate,
      onIssue,
    );

  const home: Record<ConstitutionMetric, ReadResult | null> = {
    team_xG: read("home", "team_xG"),
    team_xGA: read("home", "team_xGA"),
    goals_scored: read("home", "goals_scored"),
    goals_conceded: read("home", "goals_conceded"),
    corner_average_per_game: read("home", "corner_average_per_game"),
  };
  const away: Record<ConstitutionMetric, ReadResult | null> = {
    team_xG: read("away", "team_xG"),
    team_xGA: read("away", "team_xGA"),
    goals_scored: read("away", "goals_scored"),
    goals_conceded: read("away", "goals_conceded"),
    corner_average_per_game: read("away", "corner_average_per_game"),
  };
  const entries = [...Object.values(home), ...Object.values(away)];
  if (entries.some((entry) => entry === null)) return null;
  const resolved = entries as ReadResult[];

  const marketProbabilities = market.probabilities;
  if (marketProbabilities.some((probability) =>
    !Number.isFinite(probability) || probability <= 0)) return null;
  const values = [
    home.team_xG!.value,
    home.team_xGA!.value,
    home.goals_scored!.value,
    home.goals_conceded!.value,
    home.corner_average_per_game!.value,
    away.team_xG!.value,
    away.team_xGA!.value,
    away.goals_scored!.value,
    away.goals_conceded!.value,
    away.corner_average_per_game!.value,
    ...marketProbabilities.map((probability) => Math.log(Math.max(probability, 1e-12))),
  ];
  if (values.length !== 13 || values.some((value) => !Number.isFinite(value))) {
    onIssue?.("invalid_live_feature_vector");
    return null;
  }

  return {
    values,
    homeXg: home.team_xG!.value,
    awayXg: away.team_xG!.value,
    market,
    observationAudit: resolved.map((entry) => entry.audit),
  };
}
