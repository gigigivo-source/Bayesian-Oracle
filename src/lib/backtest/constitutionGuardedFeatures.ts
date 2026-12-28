// Point-in-time features for the experimental Constitution-Guarded ML arm.
//
// This module deliberately does not read a result. It reads only the archived
// fixture metadata, canonical pre-match observations, and exact-fixture 1X2
// quotes. A missing or ambiguous input invalidates the row; it is never filled
// with a current-match statistic, a closing price, or a fuzzy team match.

import { isSubjectForFixture } from "../data/oracleContract";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import type { HistoricalFixture, HistoricalOddsQuote } from "./ingestion";
import { archivedPreMatchXg } from "./v5Archive";
import {
  archivedDecisionMarkets,
  bestArchivedDecisionMarket,
  type ArchivedDecisionMarket,
} from "./v6Archive";

export const CONSTITUTION_FEATURE_NAMES = [
  "home_rolling_xg",
  "home_rolling_xga",
  "home_goals_scored",
  "home_goals_conceded",
  "home_corners_per_game",
  "away_rolling_xg",
  "away_rolling_xga",
  "away_goals_scored",
  "away_goals_conceded",
  "away_corners_per_game",
  "market_log_home_probability",
  "market_log_draw_probability",
  "market_log_away_probability",
] as const;

export type ConstitutionSide = "home" | "away";
export type ConstitutionMetric =
  | "team_xG"
  | "team_xGA"
  | "goals_scored"
  | "goals_conceded"
  | "corner_average_per_game";

export interface ConstitutionObservationAudit {
  side: ConstitutionSide;
  metric: ConstitutionMetric;
  source: string;
  timestamp: string;
  asOfDate: string;
}

export interface ConstitutionFeatureSet {
  /** Raw values in CONSTITUTION_FEATURE_NAMES order. */
  values: number[];
  homeXg: number;
  awayXg: number;
  market: ArchivedDecisionMarket;
  observationAudit: ConstitutionObservationAudit[];
}

interface ObservationRule {
  metric: ConstitutionMetric;
  source: "Understat" | "Oracle Academy";
  fetchMethod: "python_scraper" | "local_dataset";
  measurementBasis: "rolling_average" | "historical_average";
  unit: "goals" | "corners_per_game";
  minimumSampleSize: number;
}

const RULES: readonly ObservationRule[] = [
  {
    metric: "team_xG",
    source: "Understat",
    fetchMethod: "python_scraper",
    measurementBasis: "rolling_average",
    unit: "goals",
    minimumSampleSize: 3,
  },
  {
    metric: "team_xGA",
    source: "Understat",
    fetchMethod: "python_scraper",
    measurementBasis: "rolling_average",
    unit: "goals",
    minimumSampleSize: 3,
  },
  {
    metric: "goals_scored",
    source: "Oracle Academy",
    fetchMethod: "local_dataset",
    measurementBasis: "historical_average",
    unit: "goals",
    minimumSampleSize: 1,
  },
  {
    metric: "goals_conceded",
    source: "Oracle Academy",
    fetchMethod: "local_dataset",
    measurementBasis: "historical_average",
    unit: "goals",
    minimumSampleSize: 1,
  },
  {
    metric: "corner_average_per_game",
    source: "Oracle Academy",
    fetchMethod: "local_dataset",
    measurementBasis: "historical_average",
    unit: "corners_per_game",
    minimumSampleSize: 1,
  },
];

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Extract the ten team observations and the same decision-time market used by
 * V6. All timestamps are checked against the fixture's own prediction cutoff.
 * Understat rolling snapshots must be strictly before it. Academy historical
 * averages may be timestamped exactly at the cutoff, matching the archive's
 * validated point-in-time semantics; neither source may be later than it.
 */
export function extractConstitutionFeatures(
  fixture: HistoricalFixture,
  quotes: readonly HistoricalOddsQuote[],
  onIssue?: (issue: string) => void,
): ConstitutionFeatureSet | null {
  const reject = (issue: string): null => {
    onIssue?.(issue);
    return null;
  };
  const cutoffMs = Date.parse(fixture.prediction_at);
  const kickoffMs = Date.parse(fixture.kickoff_at);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(kickoffMs) || cutoffMs >= kickoffMs) {
    return reject("invalid_fixture_cutoff");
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

  const market = bestArchivedDecisionMarket(archivedDecisionMarkets(fixture, quotes));
  if (!market) return reject("no_complete_same_book_decision_line");
  const xg = archivedPreMatchXg(fixture, fixture.prediction_at, identity, onIssue);
  if (!xg) return null;

  const observations = fixture.pre_match_observations ?? [];
  const read = (
    side: ConstitutionSide,
    rule: ObservationRule,
  ): { value: number; audit: ConstitutionObservationAudit } | null => {
    const candidates = observations.filter((observation) => {
      const provenance = observation.provenance;
      return observation.metric === rule.metric &&
        observation.unit === rule.unit &&
        observation.measurement_basis === rule.measurementBasis &&
        observation.subject?.home_away_orientation === side &&
        isSubjectForFixture(observation.subject, identity) &&
        provenance?.source_name === rule.source &&
        provenance?.fetch_method === rule.fetchMethod &&
        provenance?.measurement_basis === rule.measurementBasis;
    });
    // Count the relevant source rows before applying temporal/sample/value
    // checks. Otherwise a valid row plus a late duplicate could be filtered
    // down to one and silently accepted. Unrelated metrics/fixtures remain
    // irrelevant; repeated or conflicting relevant rows are ambiguous.
    if (candidates.length !== 1) {
      onIssue?.(candidates.length === 0 ? `no_valid_${side}_${rule.metric}` : `ambiguous_${side}_${rule.metric}`);
      return null;
    }
    const observation = candidates[0];
    if (!observation) return reject(`no_valid_${side}_${rule.metric}`);
    const provenance = observation.provenance;
    if (!provenance ||
        typeof provenance.sample_size !== "number" ||
        !Number.isInteger(provenance.sample_size) ||
        provenance.sample_size < rule.minimumSampleSize ||
        !validTimestamp(provenance.timestamp) ||
        (rule.source === "Understat"
          ? Date.parse(provenance.timestamp) >= cutoffMs
          : Date.parse(provenance.timestamp) > cutoffMs) ||
        Date.parse(provenance.timestamp) >= kickoffMs ||
        typeof provenance.as_of_date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(provenance.as_of_date) ||
        provenance.as_of_date > predictionDate ||
        !finiteNonNegative(observation.value)) return reject(`invalid_${side}_${rule.metric}`);
    return {
      value: observation.value,
      audit: {
        side,
        metric: rule.metric,
        source: rule.source,
        timestamp: observation.provenance.timestamp,
        asOfDate: observation.provenance.as_of_date,
      },
    };
  };

  const home: Record<ConstitutionMetric, { value: number; audit: ConstitutionObservationAudit } | null> = {
    team_xG: read("home", RULES[0]!),
    team_xGA: read("home", RULES[1]!),
    goals_scored: read("home", RULES[2]!),
    goals_conceded: read("home", RULES[3]!),
    corner_average_per_game: read("home", RULES[4]!),
  };
  const away: Record<ConstitutionMetric, { value: number; audit: ConstitutionObservationAudit } | null> = {
    team_xG: read("away", RULES[0]!),
    team_xGA: read("away", RULES[1]!),
    goals_scored: read("away", RULES[2]!),
    goals_conceded: read("away", RULES[3]!),
    corner_average_per_game: read("away", RULES[4]!),
  };
  const entries = [...Object.values(home), ...Object.values(away)];
  if (entries.some((entry) => entry === null)) return null;
  const resolved = entries as Array<{ value: number; audit: ConstitutionObservationAudit }>;

  // Use the V5/V6 xG adapter's values for the first two features. The explicit
  // read above still requires both Understat observations to be present and
  // valid; this guards against accidentally training on a different xG join.
  if (resolved[0]?.value !== xg[0] || resolved[5]?.value !== xg[1]) {
    return reject("xg_observation_mismatch");
  }
  const marketProbabilities = market.probabilities;
  if (marketProbabilities.some((probability) => !Number.isFinite(probability) || probability <= 0)) {
    return reject("invalid_market_probabilities");
  }
  const values = [
    xg[0],
    home.team_xGA!.value,
    home.goals_scored!.value,
    home.goals_conceded!.value,
    home.corner_average_per_game!.value,
    xg[1],
    away.team_xGA!.value,
    away.goals_scored!.value,
    away.goals_conceded!.value,
    away.corner_average_per_game!.value,
    ...marketProbabilities.map((probability) => Math.log(Math.max(probability, 1e-12))),
  ];
  if (values.length !== CONSTITUTION_FEATURE_NAMES.length || values.some((value) => !Number.isFinite(value))) {
    return reject("invalid_feature_vector");
  }
  return {
    values,
    homeXg: xg[0],
    awayXg: xg[1],
    market,
    observationAudit: resolved.map((entry) => entry.audit),
  };
}

/** Verify the causal invariants again at the replay boundary. */
export function constitutionCausalViolations(
  fixture: HistoricalFixture,
  features: ConstitutionFeatureSet,
): string[] {
  const violations: string[] = [];
  const cutoffMs = Date.parse(fixture.prediction_at);
  const kickoffMs = Date.parse(fixture.kickoff_at);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(kickoffMs) || cutoffMs >= kickoffMs) {
    violations.push("invalid_fixture_cutoff");
  }
  for (const observation of features.observationAudit) {
    const timestampMs = Date.parse(observation.timestamp);
    const afterCutoff = observation.source === "Understat"
      ? !Number.isFinite(timestampMs) || timestampMs >= cutoffMs
      : !Number.isFinite(timestampMs) || timestampMs > cutoffMs;
    if (afterCutoff || timestampMs >= kickoffMs) {
      violations.push(`observation_after_cutoff:${observation.side}:${observation.metric}`);
    }
  }
  const marketMs = Date.parse(features.market.observedAt);
  if (!Number.isFinite(marketMs) || marketMs > cutoffMs || marketMs >= kickoffMs) {
    violations.push("market_after_cutoff");
  }
  return violations;
}
