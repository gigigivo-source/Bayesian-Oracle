/**
 * Phase 1's canonical, source-agnostic metric and field-state contract.
 *
 * This module intentionally does not fetch data or connect to the existing
 * adapters. It gives later orchestration code a strict boundary so similar
 * metrics, entities, and time bases cannot be silently substituted.
 */

export const CANONICAL_METRIC_KEYS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
  "raw_corner_count",
  "player_xG",
] as const;

export type CanonicalMetricKey = (typeof CANONICAL_METRIC_KEYS)[number];

export const MEASUREMENT_BASES = [
  "match_observation",
  "average",
  "season_average",
  "rolling_average",
  "historical_average",
] as const;

export type MeasurementBasis = (typeof MEASUREMENT_BASES)[number];
export type HomeAwayOrientation = "home" | "away" | "neutral";
export type MetricUnit = "goals" | "corners" | "corners_per_game";

export interface CanonicalTeamSubjectIdentity {
  entity_type: "team";
  canonical_team_id: string;
  canonical_competition_id: string;
  canonical_event_id: string;
  home_away_orientation: HomeAwayOrientation;
}

/** Player xG remains player-scoped and carries the canonical team context. */
export interface CanonicalPlayerSubjectIdentity {
  entity_type: "player";
  canonical_player_id: string;
  canonical_team_id: string;
  canonical_competition_id: string;
  canonical_event_id: string;
  home_away_orientation: HomeAwayOrientation;
}

export type CanonicalMetricSubject =
  | CanonicalTeamSubjectIdentity
  | CanonicalPlayerSubjectIdentity;

/** Canonical fixture identity used to validate team/orientation mappings. */
export interface CanonicalFixtureIdentity {
  canonical_competition_id: string;
  canonical_event_id: string;
  canonical_home_team_id: string;
  canonical_away_team_id: string;
}

export interface MetricProvenance<B extends MeasurementBasis = MeasurementBasis> {
  /** Provider or dataset that supplied this observation. */
  source_name: string;
  /** ISO-8601 timestamp at which this value was retrieved or recorded. */
  timestamp: string;
  /** ISO calendar date through which the observation is valid. */
  as_of_date: string;
  measurement_basis: B;
  /** Null means the source did not report a sample count; it is not inferred. */
  sample_size: number | null;
  /** Execution path for non-standard retrieval methods, when relevant. */
  fetch_method?: "python_scraper" | "local_dataset";
}

type MetricUnitFor<M extends CanonicalMetricKey> =
  M extends "corner_average_per_game" ? "corners_per_game"
    : M extends "raw_corner_count" ? "corners"
      : "goals";

type MeasurementBasisFor<M extends CanonicalMetricKey> =
  M extends "corner_average_per_game" ? "season_average" | "rolling_average" | "historical_average"
    : M extends "raw_corner_count" ? "match_observation"
      : MeasurementBasis;

type SubjectFor<M extends CanonicalMetricKey> =
  M extends "player_xG" ? CanonicalPlayerSubjectIdentity
    : CanonicalTeamSubjectIdentity;

interface MetricObservationBase<
  M extends CanonicalMetricKey,
  S extends CanonicalMetricSubject,
  U extends MetricUnit,
  B extends MeasurementBasis,
> {
  metric: M;
  value: number;
  unit: U;
  measurement_basis: B;
  subject: S;
  provenance: MetricProvenance<B>;
}

export type CanonicalMetricObservationFor<M extends CanonicalMetricKey> =
  MetricObservationBase<
    M,
    SubjectFor<M>,
    MetricUnitFor<M>,
    MeasurementBasisFor<M>
  >;

/** One union member per metric, preserving metric/entity/unit/basis pairings. */
export type CanonicalMetricObservation = {
  [M in CanonicalMetricKey]: CanonicalMetricObservationFor<M>;
}[CanonicalMetricKey];

export type ContractIssueCode =
  | "not-an-object"
  | "unexpected-key"
  | "missing-key"
  | "invalid-metric"
  | "unexpected-metric"
  | "invalid-value"
  | "invalid-unit"
  | "invalid-measurement-basis"
  | "basis-metric-mismatch"
  | "basis-provenance-mismatch"
  | "invalid-subject"
  | "subject-metric-mismatch"
  | "invalid-identity"
  | "invalid-provenance"
  | "invalid-timestamp"
  | "invalid-as-of-date"
  | "invalid-sample-size";

export interface ContractIssue {
  code: ContractIssueCode;
  path: string;
  message: string;
}

export type ContractParseResult<T> =
  | { success: true; data: T }
  | { success: false; issues: readonly ContractIssue[] };

const OBSERVATION_KEYS = [
  "metric",
  "value",
  "unit",
  "measurement_basis",
  "subject",
  "provenance",
] as const;

const PROVENANCE_KEYS = [
  "source_name",
  "timestamp",
  "as_of_date",
  "measurement_basis",
  "sample_size",
] as const;

const OPTIONAL_PROVENANCE_KEYS = ["fetch_method"] as const;

const TEAM_SUBJECT_KEYS = [
  "entity_type",
  "canonical_team_id",
  "canonical_competition_id",
  "canonical_event_id",
  "home_away_orientation",
] as const;

const PLAYER_SUBJECT_KEYS = [
  ...TEAM_SUBJECT_KEYS,
  "canonical_player_id",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function exactKeyIssues(
  record: Record<string, unknown>,
  expectedKeys: readonly string[],
  path: string,
  optionalKeys: readonly string[] = [],
): ContractIssue[] {
  const issues: ContractIssue[] = [];
  const allowed = new Set([...expectedKeys, ...optionalKeys]);

  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.push({
        code: "unexpected-key",
        path: path ? `${path}.${key}` : key,
        message: `Unexpected key '${key}'.`,
      });
    }
  }

  for (const key of expectedKeys) {
    if (!hasOwn(record, key)) {
      issues.push({
        code: "missing-key",
        path: path ? `${path}.${key}` : key,
        message: `Required key '${key}' is missing.`,
      });
    }
  }

  return issues;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isMetricKey(value: unknown): value is CanonicalMetricKey {
  return typeof value === "string" &&
    (CANONICAL_METRIC_KEYS as readonly string[]).includes(value);
}

function isMeasurementBasis(value: unknown): value is MeasurementBasis {
  return typeof value === "string" &&
    (MEASUREMENT_BASES as readonly string[]).includes(value);
}

function isHomeAwayOrientation(value: unknown): value is HomeAwayOrientation {
  return value === "home" || value === "away" || value === "neutral";
}

function expectedUnit(metric: CanonicalMetricKey): MetricUnit {
  if (metric === "corner_average_per_game") return "corners_per_game";
  if (metric === "raw_corner_count") return "corners";
  return "goals";
}

function isBasisAllowed(
  metric: CanonicalMetricKey,
  basis: MeasurementBasis,
): boolean {
  if (metric === "corner_average_per_game") {
    return basis === "season_average" || basis === "rolling_average" || basis === "historical_average";
  }
  if (metric === "raw_corner_count") return basis === "match_observation";
  return true;
}

function isISODate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isISODateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const hasTimezone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  return hasTimezone && !Number.isNaN(Date.parse(value));
}

function parseSubject(
  value: unknown,
  metric: CanonicalMetricKey,
): { subject?: CanonicalMetricSubject; issues: ContractIssue[] } {
  const issues: ContractIssue[] = [];
  if (!isRecord(value)) {
    return {
      issues: [{ code: "invalid-subject", path: "subject", message: "Subject must be an object." }],
    };
  }

  const expectedEntityType = metric === "player_xG" ? "player" : "team";
  const entityType = value.entity_type;
  if (entityType !== expectedEntityType) {
    issues.push({
      code: "subject-metric-mismatch",
      path: "subject.entity_type",
      message: `Metric '${metric}' requires a ${expectedEntityType}-scoped subject.`,
    });
  }

  issues.push(...exactKeyIssues(
    value,
    expectedEntityType === "player" ? PLAYER_SUBJECT_KEYS : TEAM_SUBJECT_KEYS,
    "subject",
  ));

  for (const key of ["canonical_team_id", "canonical_competition_id", "canonical_event_id"] as const) {
    if (!isNonEmptyString(value[key])) {
      issues.push({
        code: "invalid-identity",
        path: `subject.${key}`,
        message: `${key} must be a non-empty canonical identifier.`,
      });
    }
  }

  if (!isHomeAwayOrientation(value.home_away_orientation)) {
    issues.push({
      code: "invalid-identity",
      path: "subject.home_away_orientation",
      message: "Orientation must be 'home', 'away', or 'neutral'.",
    });
  }

  if (expectedEntityType === "player" && !isNonEmptyString(value.canonical_player_id)) {
    issues.push({
      code: "invalid-identity",
      path: "subject.canonical_player_id",
      message: "Player-scoped metrics require a canonical_player_id.",
    });
  }

  if (issues.length > 0) return { issues };

  const commonIdentity = {
    canonical_team_id: value.canonical_team_id as string,
    canonical_competition_id: value.canonical_competition_id as string,
    canonical_event_id: value.canonical_event_id as string,
    home_away_orientation: value.home_away_orientation as HomeAwayOrientation,
  };

  if (expectedEntityType === "player") {
    return {
      subject: {
        entity_type: "player",
        canonical_player_id: value.canonical_player_id as string,
        ...commonIdentity,
      },
      issues,
    };
  }

  return { subject: { entity_type: "team", ...commonIdentity }, issues };
}

/**
 * Strictly parse one canonical observation. When expectedMetric is supplied,
 * metric aliases and near-matches are rejected rather than coerced.
 */
export function parseCanonicalMetricObservation<
  M extends CanonicalMetricKey = CanonicalMetricKey,
>(
  input: unknown,
  expectedMetric?: M,
): ContractParseResult<CanonicalMetricObservationFor<M>> {
  if (!isRecord(input)) {
    return {
      success: false,
      issues: [{ code: "not-an-object", path: "", message: "Observation must be an object." }],
    };
  }

  const issues: ContractIssue[] = exactKeyIssues(input, OBSERVATION_KEYS, "");
  const metricValue = input.metric;
  const metricIsValid = isMetricKey(metricValue);

  if (!metricIsValid) {
    issues.push({
      code: "invalid-metric",
      path: "metric",
      message: "Metric must use a registered canonical key; aliases are not accepted.",
    });
  } else if (expectedMetric !== undefined && metricValue !== expectedMetric) {
    issues.push({
      code: "unexpected-metric",
      path: "metric",
      message: `Expected '${expectedMetric}', received '${metricValue}'.`,
    });
  }

  if (typeof input.value !== "number" || !Number.isFinite(input.value) || input.value < 0) {
    issues.push({
      code: "invalid-value",
      path: "value",
      message: "Metric values must be finite, non-negative numbers.",
    });
  }

  const basisValue = input.measurement_basis;
  if (!isMeasurementBasis(basisValue)) {
    issues.push({
      code: "invalid-measurement-basis",
      path: "measurement_basis",
      message: "Measurement basis must be explicitly declared.",
    });
  }

  if (metricIsValid && isMeasurementBasis(basisValue) && !isBasisAllowed(metricValue, basisValue)) {
    issues.push({
      code: "basis-metric-mismatch",
      path: "measurement_basis",
      message: `Basis '${basisValue}' is not valid for metric '${metricValue}'.`,
    });
  }

  if (metricIsValid && input.unit !== expectedUnit(metricValue)) {
    issues.push({
      code: "invalid-unit",
      path: "unit",
      message: `Metric '${metricValue}' requires unit '${expectedUnit(metricValue)}'.`,
    });
  }

  const parsedSubject = metricIsValid
    ? parseSubject(input.subject, metricValue)
    : { issues: [] as ContractIssue[] };
  issues.push(...parsedSubject.issues);

  let provenance: MetricProvenance | undefined;
  if (!isRecord(input.provenance)) {
    issues.push({
      code: "invalid-provenance",
      path: "provenance",
      message: "Provenance must be an object.",
    });
  } else {
    const sourceIssues = exactKeyIssues(
      input.provenance,
      PROVENANCE_KEYS,
      "provenance",
      OPTIONAL_PROVENANCE_KEYS,
    );
    issues.push(...sourceIssues);

    if (hasOwn(input.provenance, "fetch_method") &&
      input.provenance.fetch_method !== "python_scraper" &&
      input.provenance.fetch_method !== "local_dataset") {
      issues.push({
        code: "invalid-provenance",
        path: "provenance.fetch_method",
        message: "fetch_method, when present, must be 'python_scraper' or 'local_dataset'.",
      });
    }

    if (!isNonEmptyString(input.provenance.source_name)) {
      issues.push({
        code: "invalid-provenance",
        path: "provenance.source_name",
        message: "source_name must be a non-empty source identifier.",
      });
    }
    if (!isISODateTime(input.provenance.timestamp)) {
      issues.push({
        code: "invalid-timestamp",
        path: "provenance.timestamp",
        message: "timestamp must be an ISO-8601 date-time with a timezone.",
      });
    }
    if (!isISODate(input.provenance.as_of_date)) {
      issues.push({
        code: "invalid-as-of-date",
        path: "provenance.as_of_date",
        message: "as_of_date must be a valid ISO calendar date.",
      });
    }
    const sampleSize = input.provenance.sample_size;
    if (sampleSize !== null &&
      (typeof sampleSize !== "number" || !Number.isInteger(sampleSize) || sampleSize < 1)) {
      issues.push({
        code: "invalid-sample-size",
        path: "provenance.sample_size",
        message: "sample_size must be a positive integer or explicit null when unknown.",
      });
    }

    if (!isMeasurementBasis(input.provenance.measurement_basis)) {
      issues.push({
        code: "invalid-measurement-basis",
        path: "provenance.measurement_basis",
        message: "Provenance measurement_basis must be explicitly declared.",
      });
    } else if (isMeasurementBasis(basisValue) &&
      input.provenance.measurement_basis !== basisValue) {
      issues.push({
        code: "basis-provenance-mismatch",
        path: "provenance.measurement_basis",
        message: "Provenance and observation measurement_basis must agree.",
      });
    }

    if (issues.length === 0) {
      provenance = {
        source_name: input.provenance.source_name as string,
        timestamp: input.provenance.timestamp as string,
        as_of_date: input.provenance.as_of_date as string,
        measurement_basis: input.provenance.measurement_basis as MeasurementBasis,
        sample_size: input.provenance.sample_size as number | null,
        ...(hasOwn(input.provenance, "fetch_method")
          ? { fetch_method: input.provenance.fetch_method as "python_scraper" | "local_dataset" }
          : {}),
      };
    }
  }

  if (issues.length > 0 || !metricIsValid || !isMeasurementBasis(basisValue) ||
    !parsedSubject.subject || !provenance) {
    return { success: false, issues };
  }

  return {
    success: true,
    data: {
      metric: metricValue,
      value: input.value as number,
      unit: input.unit as MetricUnit,
      measurement_basis: basisValue,
      subject: parsedSubject.subject,
      provenance: provenance as MetricProvenance<MeasurementBasisFor<M>>,
    } as CanonicalMetricObservationFor<M>,
  };
}

/** Returns false when IDs, competition, event, or team side do not align. */
export function isSubjectForFixture(
  subject: CanonicalMetricSubject,
  fixture: CanonicalFixtureIdentity,
): boolean {
  if (subject.canonical_event_id !== fixture.canonical_event_id ||
    subject.canonical_competition_id !== fixture.canonical_competition_id) {
    return false;
  }

  if (subject.home_away_orientation === "home") {
    return subject.canonical_team_id === fixture.canonical_home_team_id;
  }
  if (subject.home_away_orientation === "away") {
    return subject.canonical_team_id === fixture.canonical_away_team_id;
  }
  return subject.canonical_team_id === fixture.canonical_home_team_id ||
    subject.canonical_team_id === fixture.canonical_away_team_id;
}

export const FIELD_LIFECYCLE_STATES = [
  "unresolved",
  "observed",
  "conflicting",
  "exhausted",
  "deferred",
] as const;

export type FieldLifecycleStatus = (typeof FIELD_LIFECYCLE_STATES)[number];

export const SOURCE_FAILURE_REASONS = [
  "timeout",
  "provider-no-data",
  "credential-unavailable",
  "provider-access-denied", // Provider returned HTTP 401/402 for this source turn.
  "environment-unreachable",
  "identity-mismatch",
] as const;

export type SourceFailureReason = (typeof SOURCE_FAILURE_REASONS)[number];
export type EligibleSourceFailureReason = Exclude<
  SourceFailureReason,
  "credential-unavailable"
>;

export interface SourceFailureRecord {
  source_name: string;
  reason: SourceFailureReason;
  /** Distinguishes a bounded source timeout from the global deadline. */
  timeout_scope?: "source" | "global";
}

export type SourceAttempt<M extends CanonicalMetricKey = CanonicalMetricKey> =
  | {
      source_name: string;
      outcome: "observed";
      observation: CanonicalMetricObservationFor<M>;
    }
  | {
      source_name: string;
      outcome: "failed";
      reason: "timeout";
      timeout_scope: "source" | "global";
    }
  | {
      source_name: string;
      outcome: "failed";
      reason: Exclude<EligibleSourceFailureReason, "timeout">;
    }
  | {
      source_name: string;
      outcome: "ineligible";
      reason: "credential-unavailable";
    };

export interface FailureProgress {
  /** True only after every currently eligible source turn has concluded. */
  all_eligible_sources_resolved: boolean;
  /** True when the orchestration-wide deadline has expired. */
  global_deadline_expired: boolean;
}

/**
 * A per-source failure does not by itself make a field N/A. It is exhausted
 * only when eligible work is complete; a deadline with work outstanding is
 * deferred. Otherwise the state remains unresolved while fallback can continue.
 */
export function mapFailureReasonToLifecycleStatus(
  _reason: SourceFailureReason,
  progress: FailureProgress,
): Exclude<FieldLifecycleStatus, "observed" | "conflicting"> {
  if (progress.all_eligible_sources_resolved) return "exhausted";
  if (progress.global_deadline_expired) return "deferred";
  return "unresolved";
}

export type NonEmptyArray<T> = readonly [T, ...T[]];

export type NoDataReason =
  | SourceFailureReason
  | "no-eligible-sources"
  | "multiple-source-failures"
  | "all-eligible-sources-exhausted";

export type FieldLifecycleState<M extends CanonicalMetricKey = CanonicalMetricKey> =
  | {
      status: "unresolved";
      metric: M;
      pending_source_names: readonly string[];
      failures: readonly SourceFailureRecord[];
    }
  | {
      status: "observed";
      metric: M;
      observations: NonEmptyArray<CanonicalMetricObservationFor<M>>;
      failures: readonly SourceFailureRecord[];
      /** Other eligible sources may still be pending or deadline-deferred. */
      pending_source_names: readonly string[];
    }
  | {
      status: "conflicting";
      metric: M;
      observations: NonEmptyArray<CanonicalMetricObservationFor<M>>;
      failures: readonly SourceFailureRecord[];
      conflict_reason: "different_value_or_point_in_time";
      pending_source_names: readonly string[];
    }
  | {
      status: "exhausted";
      metric: M;
      n_a_reason: NoDataReason;
      failures: readonly SourceFailureRecord[];
    }
  | {
      status: "deferred";
      metric: M;
      reason: "global-deadline-expired";
      pending_source_names: readonly string[];
      failures: readonly SourceFailureRecord[];
    };

export interface FieldLifecycleInput<M extends CanonicalMetricKey> {
  metric: M;
  /** Optional target identity used to turn mismatched observations into failures. */
  fixture_identity?: CanonicalFixtureIdentity;
  /** Sources eligible for this field and request, after access/coverage checks. */
  eligible_source_names: readonly string[];
  source_attempts: readonly SourceAttempt<M>[];
  global_deadline_expired: boolean;
}

function failureRecordFromAttempt<M extends CanonicalMetricKey>(
  attempt: SourceAttempt<M>,
): SourceFailureRecord | null {
  if (attempt.outcome === "observed") return null;
  if (attempt.outcome === "ineligible") {
    return { source_name: attempt.source_name, reason: attempt.reason };
  }
  return attempt.reason === "timeout"
    ? {
        source_name: attempt.source_name,
        reason: attempt.reason,
        timeout_scope: attempt.timeout_scope,
      }
    : { source_name: attempt.source_name, reason: attempt.reason };
}

function isAttemptComplete<M extends CanonicalMetricKey>(
  attempt: SourceAttempt<M>,
): boolean {
  if (attempt.outcome === "ineligible" || attempt.outcome === "observed") return true;
  if (attempt.reason === "timeout") return attempt.timeout_scope === "source";
  return true;
}

function observationSubjectSignature<M extends CanonicalMetricKey>(
  observation: CanonicalMetricObservationFor<M>,
): string {
  const subject = observation.subject;
  const playerId = subject.entity_type === "player" ? subject.canonical_player_id : null;
  return JSON.stringify([
    subject.entity_type,
    subject.canonical_team_id,
    subject.canonical_competition_id,
    subject.canonical_event_id,
    subject.home_away_orientation,
    playerId,
  ]);
}

function observationEvidenceSignature<M extends CanonicalMetricKey>(
  observation: CanonicalMetricObservationFor<M>,
): string {
  return JSON.stringify([
    observation.metric,
    observation.value,
    observation.unit,
    observation.measurement_basis,
    observation.provenance.as_of_date,
  ]);
}

function asNonEmptyArray<T>(values: T[]): NonEmptyArray<T> {
  if (values.length === 0) throw new Error("Expected at least one observation.");
  return [values[0], ...values.slice(1)];
}

function chooseNoDataReason(
  failures: readonly SourceFailureRecord[],
  eligibleSourceCount: number,
): NoDataReason {
  const uniqueReasons = [...new Set(failures.map(({ reason }) => reason))];
  if (uniqueReasons.length === 1) return uniqueReasons[0];
  if (uniqueReasons.length > 1) return "multiple-source-failures";
  if (eligibleSourceCount === 0) return "no-eligible-sources";
  return "all-eligible-sources-exhausted";
}

/**
 * Resolve lifecycle from mocked or real attempt records. Observed evidence is
 * retained even if more sources are pending; absent evidence becomes N/A only
 * after all eligible turns conclude, and becomes Deferred when the global
 * deadline leaves eligible work outstanding.
 */
export function resolveFieldLifecycle<M extends CanonicalMetricKey>(
  input: FieldLifecycleInput<M>,
): FieldLifecycleState<M> {
  const eligibleSourceNames = [...new Set(input.eligible_source_names)];
  const eligibleSourceSet = new Set(eligibleSourceNames);
  const attemptsBySource = new Map<string, SourceAttempt<M>[]>();

  for (const attempt of input.source_attempts) {
    const existing = attemptsBySource.get(attempt.source_name) ?? [];
    existing.push(attempt);
    attemptsBySource.set(attempt.source_name, existing);
  }

  const observations: CanonicalMetricObservationFor<M>[] = [];
  const failures: SourceFailureRecord[] = [];
  let globalDeadlineExpired = input.global_deadline_expired;

  for (const attempt of input.source_attempts) {
    const failure = failureRecordFromAttempt(attempt);
    if (failure) failures.push(failure);

    if (attempt.outcome === "observed") {
      if (eligibleSourceSet.has(attempt.source_name)) {
        if (input.fixture_identity &&
          !isSubjectForFixture(attempt.observation.subject, input.fixture_identity)) {
          failures.push({ source_name: attempt.source_name, reason: "identity-mismatch" });
        } else {
          observations.push(attempt.observation);
        }
      }
      continue;
    }

    if (attempt.outcome === "failed" && attempt.reason === "timeout" &&
      attempt.timeout_scope === "global") {
      globalDeadlineExpired = true;
    }
  }

  const pendingSourceNames = eligibleSourceNames.filter((sourceName) => {
    const sourceAttempts = attemptsBySource.get(sourceName) ?? [];
    return !sourceAttempts.some(isAttemptComplete);
  });

  if (observations.length > 0) {
    const signaturesBySubject = new Map<string, Set<string>>();
    for (const observation of observations) {
      const subjectSignature = observationSubjectSignature(observation);
      const evidence = signaturesBySubject.get(subjectSignature) ?? new Set<string>();
      evidence.add(observationEvidenceSignature(observation));
      signaturesBySubject.set(subjectSignature, evidence);
    }
    const nonEmptyObservations = asNonEmptyArray(observations);
    if ([...signaturesBySubject.values()].some((signatures) => signatures.size > 1)) {
      return {
        status: "conflicting",
        metric: input.metric,
        observations: nonEmptyObservations,
        failures,
        conflict_reason: "different_value_or_point_in_time",
        pending_source_names: pendingSourceNames,
      };
    }

    return {
      status: "observed",
      metric: input.metric,
      observations: nonEmptyObservations,
      failures,
      pending_source_names: pendingSourceNames,
    };
  }

  if (pendingSourceNames.length === 0) {
    return {
      status: "exhausted",
      metric: input.metric,
      n_a_reason: chooseNoDataReason(failures, eligibleSourceNames.length),
      failures,
    };
  }

  const lastFailure = failures[failures.length - 1];
  const interimStatus = lastFailure
    ? mapFailureReasonToLifecycleStatus(lastFailure.reason, {
        all_eligible_sources_resolved: pendingSourceNames.length === 0,
        global_deadline_expired: globalDeadlineExpired,
      })
    : globalDeadlineExpired ? "deferred" : "unresolved";

  if (interimStatus === "deferred") {
    return {
      status: "deferred",
      metric: input.metric,
      reason: "global-deadline-expired",
      pending_source_names: pendingSourceNames,
      failures,
    };
  }

  return {
    status: "unresolved",
    metric: input.metric,
    pending_source_names: pendingSourceNames,
    failures,
  };
}

/** Per-metric lifecycle states grouped under one canonical fixture. */
export type CanonicalFixtureFieldStates = {
  [M in CanonicalMetricKey]?: FieldLifecycleState<M>;
};

export interface CanonicalFixtureContract {
  fixture: CanonicalFixtureIdentity;
  fields: CanonicalFixtureFieldStates;
}
