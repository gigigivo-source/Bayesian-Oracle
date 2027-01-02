/**
 * Universal Ask scheduler. It coordinates injected adapters; concrete provider
 * integrations live in oracleSourceAdapters.ts and remain independently mockable.
 */

import {
  isSubjectForFixture,
  parseCanonicalMetricObservation,
  resolveFieldLifecycle,
  type CanonicalFixtureFieldStates,
  type CanonicalFixtureIdentity,
  type CanonicalMetricKey,
  type CanonicalMetricSubject,
  type FieldLifecycleState,
  type FieldLifecycleStatus,
  type SourceAttempt,
  type SourceFailureReason,
  type EligibleSourceFailureReason,
} from "./oracleContract";
import { isDiagnosticReadOnly, recordDiagnosticBackgroundObservation, suppressDiagnosticWrite } from "../diagnosticReadOnly";

export const MAX_SOURCE_TIMEOUT_MS = 30_000;
/** Aggregate budget for bounded multi-request pre-match history providers. */
export const MAX_HISTORY_SOURCE_TIMEOUT_MS = 30_000;
export const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 2;

export type SourceSpeedTier = "fast" | "standard" | "slow";
export type MockAdapterFailureReason = SourceFailureReason;

export interface MockSourceAdapterRequest {
  fixture: CanonicalFixtureIdentity;
  /** Only fields supported by this adapter and requested by the caller. */
  fields: readonly CanonicalMetricKey[];
}

export type MockSourceAdapterResponse =
  | {
      kind: "observations";
      observations: readonly unknown[];
      /** Optional per-field error context for partial provider responses. */
      field_failures?: Partial<Record<CanonicalMetricKey, SourceFailureReason>>;
      /** HTTP status retained for provider failure classification and explicit fallback routing. */
      http_status?: number;
    }
  | { kind: "failure"; reason: MockAdapterFailureReason; http_status?: number };

/**
 * Interface only: Phase 2 callers/tests inject mocks. Concrete providers are
 * implemented in oracleSourceAdapters.ts. Standard adapters have a 30-second
 * aggregate ceiling; the explicit `history` class uses the same ceiling for
 * bounded multi-request history adapters. Each external HTTP request remains
 * capped at 30 seconds in the source context.
 */
export interface MockSourceAdapter {
  source_name: string;
  supports: readonly CanonicalMetricKey[];
  speed_tier: SourceSpeedTier;
  /** 0..1. Reliability breaks ties within each speed tier. */
  reliability: number;
  credentials_available: boolean;
  timeout_ms?: number;
  /** Opt-in aggregate budget for a bounded multi-request historical average. */
  timeout_class?: "history";
  /** Run only after ordinary source waves, and only for fields without evidence. */
  fallback_only?: boolean;
  /** For a fallback-only adapter, require an ordinary source to fail with this HTTP status. */
  fallback_on_http_status?: number;
  /** Execution method retained for downstream per-field lineage. */
  fetch_method?: "rest_api" | "python_scraper" | "local_dataset";
  fetch: (
    request: MockSourceAdapterRequest,
    context: { signal: AbortSignal },
  ) => Promise<MockSourceAdapterResponse>;
}

export interface UniversalAskRequest {
  fixture: CanonicalFixtureIdentity;
  requested_fields: readonly CanonicalMetricKey[];
}

export type ProviderCircuitState =
  | { status: "closed"; consecutive_failures: number }
  | { status: "open"; consecutive_failures: number; cooldown_until_ms: number };

export interface ProviderCircuitBreakerOptions {
  cooldown_ms?: number;
  now?: () => number;
}

/** A provider-scoped, two-strike circuit breaker shared by one orchestrator. */
export class ProviderCircuitBreakers {
  private readonly states = new Map<string, ProviderCircuitState>();
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: ProviderCircuitBreakerOptions = {}) {
    this.cooldownMs = options.cooldown_ms ?? 30_000;
    this.now = options.now ?? Date.now;
    if (!Number.isFinite(this.cooldownMs) || this.cooldownMs <= 0) {
      throw new Error("Circuit-breaker cooldown_ms must be a positive finite number.");
    }
  }

  getState(sourceName: string): ProviderCircuitState {
    // A diagnostic must execute the real provider walk rather than inherit a
    // process-local failure from earlier requests. The open state remains
    // untouched and is still visible to normal requests after this scope ends.
    if (isDiagnosticReadOnly()) {
      return { status: "closed", consecutive_failures: 0 };
    }
    const state = this.states.get(sourceName);
    if (state?.status === "open" && this.now() >= state.cooldown_until_ms) {
      const closed: ProviderCircuitState = { status: "closed", consecutive_failures: 0 };
      this.states.set(sourceName, closed);
      return closed;
    }
    return state ?? { status: "closed", consecutive_failures: 0 };
  }

  canAttempt(sourceName: string): boolean {
    return this.getState(sourceName).status === "closed";
  }

  recordFailure(sourceName: string): ProviderCircuitState {
    const previous = this.getState(sourceName);
    const consecutiveFailures = previous.consecutive_failures + 1;
    const next: ProviderCircuitState = consecutiveFailures >= CIRCUIT_BREAKER_FAILURE_THRESHOLD
      ? {
          status: "open",
          consecutive_failures: consecutiveFailures,
          cooldown_until_ms: this.now() + this.cooldownMs,
        }
      : { status: "closed", consecutive_failures: consecutiveFailures };
    if (isDiagnosticReadOnly()) suppressDiagnosticWrite("cache", `circuit.recordFailure(${sourceName})`);
    else this.states.set(sourceName, next);
    return next;
  }

  recordSuccess(sourceName: string): void {
    if (isDiagnosticReadOnly()) suppressDiagnosticWrite("cache", `circuit.recordSuccess(${sourceName})`);
    else this.states.set(sourceName, { status: "closed", consecutive_failures: 0 });
  }

  /** Clear process-local state for isolated test runs and administrative reset. */
  reset(): void {
    if (isDiagnosticReadOnly()) {
      suppressDiagnosticWrite("cache", "circuit.reset");
      return;
    }
    this.states.clear();
  }
}

export interface OracleVersionedResult {
  version: 1 | 2;
  fixture: CanonicalFixtureIdentity;
  requested_fields: readonly CanonicalMetricKey[];
  fields: CanonicalFixtureFieldStates;
  /** True when the initial-response budget expired before the first wave ended. */
  initial_deadline_expired: boolean;
  circuit_breakers: Readonly<Record<string, ProviderCircuitState>>;
  produced_at_ms: number;
}

export interface OracleAskOptions {
  /** Initial-response budget in milliseconds; background enrichment continues. */
  global_deadline_ms: number;
  on_event?: (event: OracleOrchestratorEvent) => void;
  on_version?: (result: OracleVersionedResult) => void;
}

export interface OracleAskHandle {
  /** Resolves at the end of the first wave or the global initial-response budget. */
  initial: Promise<OracleVersionedResult>;
  /** Resolves after all eligible waves finish; it may be the v1 object or v2. */
  completion: Promise<OracleVersionedResult>;
}

export type OracleOrchestratorEvent =
  | {
      type: "source-skipped";
      source_name: string;
      fields: readonly CanonicalMetricKey[];
      reason: "credential-unavailable" | "circuit-open";
      cooldown_until_ms?: number;
    }
  | {
      type: "wave-started";
      wave_number: number;
      sources: readonly { source_name: string; fields: readonly CanonicalMetricKey[] }[];
      /** True for the conditional local/history fallback wave. */
      fallback?: boolean;
    }
  | {
      type: "source-started";
      source_name: string;
      wave_number: number;
      fields: readonly CanonicalMetricKey[];
    }
  | {
      type: "field-failed";
      source_name: string;
      field: CanonicalMetricKey;
      reason: SourceFailureReason;
    }
  | {
      type: "source-failed";
      source_name: string;
      fields: readonly CanonicalMetricKey[];
      reason: SourceFailureReason;
      circuit_state: ProviderCircuitState;
      http_status?: number;
    }
  | {
      type: "fallback-triggered";
      fallback_source_name: string;
      http_status: number;
      fields: readonly CanonicalMetricKey[];
      trigger_sources: readonly string[];
    }
  | {
      type: "source-succeeded";
      source_name: string;
      fields: readonly CanonicalMetricKey[];
    }
  | {
      type: "circuit-opened";
      source_name: string;
      consecutive_failures: number;
      cooldown_until_ms: number;
    }
  | {
      type: "initial-result";
      version: 1;
      deadline_expired: boolean;
      field_statuses: Readonly<Record<string, FieldLifecycleStatus>>;
    }
  | {
      type: "version-published";
      version: 2;
      field_statuses: Readonly<Record<string, FieldLifecycleStatus>>;
    };

export interface UniversalAskOrchestratorOptions extends ProviderCircuitBreakerOptions {}

export interface UniversalAskOrchestrator {
  readonly circuit_breakers: ProviderCircuitBreakers;
  ask(
    request: UniversalAskRequest,
    sources: readonly MockSourceAdapter[],
    options: OracleAskOptions,
  ): OracleAskHandle;
}

interface ScheduledSource {
  adapter: MockSourceAdapter;
  fields: readonly CanonicalMetricKey[];
}

interface SourceWave {
  sources: readonly ScheduledSource[];
}

const SPEED_RANK: Record<SourceSpeedTier, number> = {
  fast: 0,
  standard: 1,
  slow: 2,
};

function isCanonicalMetric(value: unknown): value is CanonicalMetricKey {
  return value === "team_xG" || value === "team_xGA" || value === "goals_scored" ||
    value === "goals_conceded" || value === "corner_average_per_game" ||
    value === "raw_corner_count" || value === "player_xG";
}

function reliabilityBand(reliability: number): number {
  if (reliability >= 0.9) return 0;
  if (reliability >= 0.7) return 1;
  return 2;
}

/** Speed is the primary wave order; reliability selects an earlier sub-wave. */
function sourceWaveRank(source: MockSourceAdapter): number {
  return SPEED_RANK[source.speed_tier] * 3 + reliabilityBand(source.reliability);
}

function validateAsk(
  request: UniversalAskRequest,
  sources: readonly MockSourceAdapter[],
  options: OracleAskOptions,
): CanonicalMetricKey[] {
  if (!Number.isFinite(options.global_deadline_ms) || options.global_deadline_ms <= 0) {
    throw new Error("global_deadline_ms must be a positive finite number.");
  }
  if (request.requested_fields.length === 0 ||
    request.requested_fields.some((field) => !isCanonicalMetric(field))) {
    throw new Error("Universal Ask requires at least one canonical requested field.");
  }

  const fields = [...new Set(request.requested_fields)];
  const sourceNames = new Set<string>();
  for (const source of sources) {
    if (!source.source_name.trim() || sourceNames.has(source.source_name)) {
      throw new Error("Mock source names must be non-empty and unique per ask.");
    }
    sourceNames.add(source.source_name);
    if (!Number.isFinite(source.reliability) || source.reliability < 0 || source.reliability > 1) {
      throw new Error(`Source '${source.source_name}' reliability must be between 0 and 1.`);
    }
    if (!Number.isFinite(source.timeout_ms ?? MAX_SOURCE_TIMEOUT_MS) ||
      (source.timeout_ms ?? MAX_SOURCE_TIMEOUT_MS) <= 0) {
      throw new Error(`Source '${source.source_name}' timeout_ms must be positive and finite.`);
    }
    if (typeof source.fetch !== "function") {
      throw new Error(`Source '${source.source_name}' must provide a mocked fetch function.`);
    }
    if (source.fallback_on_http_status !== undefined &&
      (!source.fallback_only || !Number.isInteger(source.fallback_on_http_status) ||
        source.fallback_on_http_status < 100 || source.fallback_on_http_status > 599)) {
      throw new Error(`Source '${source.source_name}' fallback_on_http_status requires a fallback-only adapter and a valid HTTP status.`);
    }
  }
  return fields;
}

function safeEmit(
  options: OracleAskOptions,
  event: OracleOrchestratorEvent,
): void {
  try {
    options.on_event?.(event);
  } catch {
    // Optional observability callbacks must not interrupt field resolution.
  }
}

function safePublish(
  options: OracleAskOptions,
  result: OracleVersionedResult,
): void {
  try {
    options.on_version?.(result);
  } catch {
    // Optional result callbacks must not interrupt enrichment.
  }
}

function addAttempt<M extends CanonicalMetricKey>(
  attemptsByField: Map<CanonicalMetricKey, SourceAttempt<CanonicalMetricKey>[]>,
  field: M,
  attempt: SourceAttempt<M>,
): void {
  const attempts = attemptsByField.get(field);
  if (attempts) attempts.push(attempt as SourceAttempt<CanonicalMetricKey>);
}

function addFailureAttempt(
  attemptsByField: Map<CanonicalMetricKey, SourceAttempt<CanonicalMetricKey>[]>,
  field: CanonicalMetricKey,
  sourceName: string,
  reason: EligibleSourceFailureReason,
): void {
  if (reason === "timeout") {
    addAttempt(attemptsByField, field, {
      source_name: sourceName,
      outcome: "failed",
      reason,
      timeout_scope: "source",
    });
    return;
  }
  addAttempt(attemptsByField, field, { source_name: sourceName, outcome: "failed", reason });
}

function addAdapterFailureAttempt(
  attemptsByField: Map<CanonicalMetricKey, SourceAttempt<CanonicalMetricKey>[]>,
  field: CanonicalMetricKey,
  sourceName: string,
  reason: SourceFailureReason,
): void {
  if (reason === "credential-unavailable") {
    addAttempt(attemptsByField, field, {
      source_name: sourceName,
      outcome: "ineligible",
      reason,
    });
    return;
  }
  addFailureAttempt(attemptsByField, field, sourceName, reason);
}

function setFieldState<M extends CanonicalMetricKey>(
  fields: CanonicalFixtureFieldStates,
  metric: M,
  state: FieldLifecycleState<M>,
): void {
  const widenedFields = fields as Partial<Record<CanonicalMetricKey, FieldLifecycleState>>;
  widenedFields[metric] = state;
}

function fieldStatusMap(
  fields: CanonicalFixtureFieldStates,
  requestedFields: readonly CanonicalMetricKey[],
): Readonly<Record<string, FieldLifecycleStatus>> {
  const statuses: Record<string, FieldLifecycleStatus> = {};
  for (const field of requestedFields) {
    const state = fields[field];
    if (state) statuses[field] = state.status;
  }
  return statuses;
}

function statesDiffer(first: OracleVersionedResult, second: OracleVersionedResult): boolean {
  return JSON.stringify([
    first.fields,
    first.circuit_breakers,
    first.initial_deadline_expired,
  ]) !== JSON.stringify([
    second.fields,
    second.circuit_breakers,
    second.initial_deadline_expired,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSourceFailureReason(value: unknown): value is SourceFailureReason {
  return value === "timeout" || value === "provider-no-data" ||
    value === "credential-unavailable" || value === "provider-access-denied" ||
    value === "environment-unreachable" || value === "identity-mismatch";
}

/** Only source-level health failures should disable a provider for later fixtures. */
function isCircuitHealthFailure(reason: SourceFailureReason): boolean {
  return reason === "timeout" || reason === "environment-unreachable" ||
    reason === "provider-access-denied";
}

function isAccessDeniedHttpStatus(status: unknown): status is 401 | 402 {
  return status === 401 || status === 402;
}

function isProviderFallbackHttpStatus(status: unknown): status is 401 | 402 | 403 {
  return isAccessDeniedHttpStatus(status) || status === 403;
}

function timeoutFor(source: MockSourceAdapter): number {
  const maximum = source.timeout_class === "history"
    ? MAX_HISTORY_SOURCE_TIMEOUT_MS
    : MAX_SOURCE_TIMEOUT_MS;
  return Math.min(source.timeout_ms ?? MAX_SOURCE_TIMEOUT_MS, maximum);
}

function sameCanonicalSubject(
  first: CanonicalMetricSubject,
  second: CanonicalMetricSubject,
): boolean {
  if (first.entity_type !== second.entity_type ||
    first.canonical_team_id !== second.canonical_team_id ||
    first.canonical_competition_id !== second.canonical_competition_id ||
    first.canonical_event_id !== second.canonical_event_id ||
    first.home_away_orientation !== second.home_away_orientation) {
    return false;
  }
  if (first.entity_type === "player" || second.entity_type === "player") {
    return first.entity_type === "player" && second.entity_type === "player" &&
      first.canonical_player_id === second.canonical_player_id;
  }
  return true;
}

function subjectMatchesFixtureSide(
  subject: CanonicalMetricSubject,
  fixture: CanonicalFixtureIdentity,
  side: "home" | "away",
): boolean {
  const teamId = side === "home"
    ? fixture.canonical_home_team_id
    : fixture.canonical_away_team_id;
  return subject.canonical_team_id === teamId &&
    (subject.home_away_orientation === side || subject.home_away_orientation === "neutral");
}

/** Create an orchestrator whose provider circuit state persists across asks. */
export function createUniversalAskOrchestrator(
  options: UniversalAskOrchestratorOptions = {},
): UniversalAskOrchestrator {
  const now = options.now ?? Date.now;
  const circuitBreakers = new ProviderCircuitBreakers({
    cooldown_ms: options.cooldown_ms,
    now,
  });

  return {
    circuit_breakers: circuitBreakers,
    ask(request, sources, askOptions) {
      const requestedFields = validateAsk(request, sources, askOptions);
      const attemptsByField = new Map<CanonicalMetricKey, SourceAttempt<CanonicalMetricKey>[]>();
      const eligibleByField = new Map<CanonicalMetricKey, string[]>();
      const httpStatusTriggers = new Map<CanonicalMetricKey, Map<number, Set<string>>>();
      const recordHttpTrigger = (
        field: CanonicalMetricKey,
        status: number,
        sourceName: string,
      ): void => {
        const byStatus = httpStatusTriggers.get(field) ?? new Map<number, Set<string>>();
        const sources = byStatus.get(status) ?? new Set<string>();
        sources.add(sourceName);
        byStatus.set(status, sources);
        httpStatusTriggers.set(field, byStatus);
      };
      for (const field of requestedFields) {
        attemptsByField.set(field, []);
        eligibleByField.set(field, []);
      }

      const relevantSources = sources
        .map((adapter) => ({
          adapter,
          fields: requestedFields.filter((field) => adapter.supports.includes(field)),
        }))
        .filter(({ fields }) => fields.length > 0);
      const scheduledSources: ScheduledSource[] = [];
      const fallbackSources: ScheduledSource[] = [];

      for (const { adapter, fields } of relevantSources) {
        if (adapter.fallback_only) {
          // Eligibility and invocation are deferred until ordinary waves finish:
          // fallback evidence is requested only for fields still lacking data.
          fallbackSources.push({ adapter, fields });
          continue;
        }

        if (!adapter.credentials_available) {
          for (const field of fields) {
            addAttempt(attemptsByField, field, {
              source_name: adapter.source_name,
              outcome: "ineligible",
              reason: "credential-unavailable",
            });
          }
          safeEmit(askOptions, {
            type: "source-skipped",
            source_name: adapter.source_name,
            fields,
            reason: "credential-unavailable",
          });
          continue;
        }

        const circuit = circuitBreakers.getState(adapter.source_name);
        if (circuit.status === "open") {
          safeEmit(askOptions, {
            type: "source-skipped",
            source_name: adapter.source_name,
            fields,
            reason: "circuit-open",
            cooldown_until_ms: circuit.cooldown_until_ms,
          });
          continue;
        }

        for (const field of fields) eligibleByField.get(field)?.push(adapter.source_name);
        scheduledSources.push({ adapter, fields });
      }

      const groupedWaves = new Map<number, ScheduledSource[]>();
      for (const scheduled of scheduledSources) {
        const rank = sourceWaveRank(scheduled.adapter);
        const wave = groupedWaves.get(rank) ?? [];
        wave.push(scheduled);
        groupedWaves.set(rank, wave);
      }
      const waves: SourceWave[] = [...groupedWaves.entries()]
        .sort(([firstRank], [secondRank]) => firstRank - secondRank)
        .map(([, wave]) => ({
          sources: [...wave].sort((first, second) =>
            second.adapter.reliability - first.adapter.reliability ||
            first.adapter.source_name.localeCompare(second.adapter.source_name)),
        }));

      let resolveInitial!: (result: OracleVersionedResult) => void;
      let resolveCompletion!: (result: OracleVersionedResult) => void;
      const initial = new Promise<OracleVersionedResult>((resolve) => {
        resolveInitial = resolve;
      });
      const completion = new Promise<OracleVersionedResult>((resolve) => {
        resolveCompletion = resolve;
      });

      const buildSnapshot = (
        version: 1 | 2,
        initialDeadlineExpired: boolean,
      ): OracleVersionedResult => {
        const fields: CanonicalFixtureFieldStates = {};
        for (const field of requestedFields) {
          const state = resolveFieldLifecycle({
            metric: field,
            fixture_identity: request.fixture,
            eligible_source_names: eligibleByField.get(field) ?? [],
            source_attempts: (attemptsByField.get(field) ?? []) as SourceAttempt<typeof field>[],
            global_deadline_expired: initialDeadlineExpired,
          });
          setFieldState(fields, field, state);
        }

        const circuitStates: Record<string, ProviderCircuitState> = {};
        for (const { adapter } of relevantSources) {
          circuitStates[adapter.source_name] = circuitBreakers.getState(adapter.source_name);
        }
        return {
          version,
          fixture: request.fixture,
          requested_fields: requestedFields,
          fields,
          initial_deadline_expired: initialDeadlineExpired,
          circuit_breakers: circuitStates,
          produced_at_ms: now(),
        };
      };

      const runSource = async (
        scheduled: ScheduledSource,
        waveNumber: number,
      ): Promise<void> => {
        const { adapter, fields } = scheduled;
        safeEmit(askOptions, {
          type: "source-started",
          source_name: adapter.source_name,
          wave_number: waveNumber,
          fields,
        });

        const controller = new AbortController();
        let timeoutExpired = false;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            timeoutExpired = true;
            controller.abort();
            reject(new Error("source-timeout"));
          }, timeoutFor(adapter));
        });

        const adapterOperation = Promise.resolve().then(() => adapter.fetch({
          fixture: request.fixture,
          fields,
        }, {
          signal: controller.signal,
        }));
        try {
          const response = await Promise.race([adapterOperation, timeout]);

          if (response.kind === "failure") {
            const failureReason = isAccessDeniedHttpStatus(response.http_status)
              ? "provider-access-denied"
              : response.reason;
            if (isProviderFallbackHttpStatus(response.http_status) && !adapter.fallback_only) {
              for (const field of fields) {
                recordHttpTrigger(field, response.http_status, adapter.source_name);
              }
            }
            for (const field of fields) {
              addAdapterFailureAttempt(attemptsByField, field, adapter.source_name, failureReason);
              safeEmit(askOptions, {
                type: "field-failed",
                source_name: adapter.source_name,
                field,
                reason: failureReason,
              });
            }
            const circuitState = adapter.fallback_only || !isCircuitHealthFailure(failureReason)
              ? circuitBreakers.getState(adapter.source_name)
              : circuitBreakers.recordFailure(adapter.source_name);
            safeEmit(askOptions, {
              type: "source-failed",
              source_name: adapter.source_name,
              fields,
              reason: failureReason,
              circuit_state: circuitState,
              ...(response.http_status !== undefined ? { http_status: response.http_status } : {}),
            });
            if (circuitState.status === "open") {
              safeEmit(askOptions, {
                type: "circuit-opened",
                source_name: adapter.source_name,
                consecutive_failures: circuitState.consecutive_failures,
                cooldown_until_ms: circuitState.cooldown_until_ms,
              });
            }
            return;
          }

          const observations = isRecord(response) && Array.isArray(response.observations)
            ? response.observations
            : [];
          const declaredFieldFailures = isRecord(response) && isRecord(response.field_failures)
            ? response.field_failures
            : {};
          const responseHttpStatus = isRecord(response) && Number.isInteger(response.http_status)
            ? response.http_status as number
            : undefined;
          const accessDenied = isAccessDeniedHttpStatus(responseHttpStatus);
          if (isProviderFallbackHttpStatus(responseHttpStatus) && !adapter.fallback_only) {
            for (const field of fields) {
              recordHttpTrigger(field, responseHttpStatus, adapter.source_name);
            }
          }
          const validFields: CanonicalMetricKey[] = [];
          const fieldFailureReasons = new Map<CanonicalMetricKey, SourceFailureReason>();

          for (const field of fields) {
            const matching = observations.filter((candidate) =>
              isRecord(candidate) && candidate.metric === field,
            );
            const declaredFailure = isSourceFailureReason(declaredFieldFailures[field])
              ? declaredFieldFailures[field]
              : undefined;
            const failureForMissingField = accessDenied
              ? "provider-access-denied"
              : declaredFailure;
            if (matching.length === 0) {
              fieldFailureReasons.set(field, failureForMissingField ?? "provider-no-data");
              continue;
            }

            let validCount = 0;
            const validTeamIds = new Set<string>();
            let identityMismatch = false;
            for (const candidate of matching) {
              const parsed = parseCanonicalMetricObservation(candidate, field);
              if (!parsed.success) continue;
              if (parsed.data.provenance.source_name !== adapter.source_name ||
                !isSubjectForFixture(parsed.data.subject, request.fixture)) {
                identityMismatch = true;
                continue;
              }
              if (adapter.fallback_only &&
                (attemptsByField.get(field) ?? []).some((attempt) =>
                  attempt.outcome === "observed" &&
                  sameCanonicalSubject(attempt.observation.subject, parsed.data.subject),
                )) {
                // Keep the live value for an already-observed team side while
                // allowing Academy to fill only the missing counterpart.
                continue;
              }
              addAttempt(attemptsByField, field, {
                source_name: adapter.source_name,
                outcome: "observed",
                observation: parsed.data,
              });
              validCount += 1;
              validTeamIds.add(parsed.data.subject.canonical_team_id);
            }

            if (validCount > 0) {
              validFields.push(field);
              if (identityMismatch) fieldFailureReasons.set(field, "identity-mismatch");
              else if (accessDenied && validTeamIds.size < 2) {
                fieldFailureReasons.set(field, "provider-access-denied");
              } else if (declaredFailure) fieldFailureReasons.set(field, declaredFailure);
            } else {
              fieldFailureReasons.set(field, identityMismatch
                ? "identity-mismatch"
                : failureForMissingField ?? "provider-no-data");
            }
          }

          for (const [field, reason] of fieldFailureReasons) {
            addAdapterFailureAttempt(attemptsByField, field, adapter.source_name, reason);
            safeEmit(askOptions, {
              type: "field-failed",
              source_name: adapter.source_name,
              field,
              reason,
            });
          }

          if (validFields.length > 0) {
            circuitBreakers.recordSuccess(adapter.source_name);
            safeEmit(askOptions, {
              type: "source-succeeded",
              source_name: adapter.source_name,
              fields: validFields,
            });
          } else {
            const uniqueReasons = [...new Set(fieldFailureReasons.values())];
            const reason = uniqueReasons.length === 1 ? uniqueReasons[0] : "provider-no-data";
            const circuitState = adapter.fallback_only ||
              !uniqueReasons.some(isCircuitHealthFailure)
              ? circuitBreakers.getState(adapter.source_name)
              : circuitBreakers.recordFailure(adapter.source_name);
            safeEmit(askOptions, {
              type: "source-failed",
              source_name: adapter.source_name,
              fields,
              reason,
              circuit_state: circuitState,
              ...(responseHttpStatus !== undefined ? { http_status: responseHttpStatus } : {}),
            });
            if (circuitState.status === "open") {
              safeEmit(askOptions, {
                type: "circuit-opened",
                source_name: adapter.source_name,
                consecutive_failures: circuitState.consecutive_failures,
                cooldown_until_ms: circuitState.cooldown_until_ms,
              });
            }
          }
        } catch {
          if (timeoutExpired && isDiagnosticReadOnly()) {
            recordDiagnosticBackgroundObservation({
              label: "oracle-source",
              source: adapter.source_name,
              reason: "timeout",
              timeoutMs: timeoutFor(adapter),
            }, adapterOperation);
          }
          const reason: EligibleSourceFailureReason = timeoutExpired
            ? "timeout"
            : "environment-unreachable";
          for (const field of fields) {
            addFailureAttempt(attemptsByField, field, adapter.source_name, reason);
            safeEmit(askOptions, {
              type: "field-failed",
              source_name: adapter.source_name,
              field,
              reason,
            });
          }
          const circuitState = adapter.fallback_only
            ? circuitBreakers.getState(adapter.source_name)
            : circuitBreakers.recordFailure(adapter.source_name);
          safeEmit(askOptions, {
            type: "source-failed",
            source_name: adapter.source_name,
            fields,
            reason,
            circuit_state: circuitState,
          });
          if (circuitState.status === "open") {
            safeEmit(askOptions, {
              type: "circuit-opened",
              source_name: adapter.source_name,
              consecutive_failures: circuitState.consecutive_failures,
              cooldown_until_ms: circuitState.cooldown_until_ms,
            });
          }
        } finally {
          if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        }
      };

      const runWave = async (
        wave: SourceWave,
        waveNumber: number,
        fallback = false,
      ): Promise<void> => {
        safeEmit(askOptions, {
          type: "wave-started",
          wave_number: waveNumber,
          sources: wave.sources.map(({ adapter, fields }) => ({
            source_name: adapter.source_name,
            fields,
          })),
          ...(fallback ? { fallback: true } : {}),
        });
        await Promise.all(wave.sources.map((scheduled) => runSource(scheduled, waveNumber)));
      };

      const runFallback = async (
        candidate: ScheduledSource,
        waveNumber: number,
      ): Promise<void> => {
        const fields = candidate.fields.filter((field) => {
          const observed = (attemptsByField.get(field) ?? [])
            .filter((attempt) => attempt.outcome === "observed")
            .map((attempt) => attempt.observation.subject);
          const homeObserved = observed.some((subject) =>
            subjectMatchesFixtureSide(subject, request.fixture, "home"),
          );
          const awayObserved = observed.some((subject) =>
            subjectMatchesFixtureSide(subject, request.fixture, "away"),
          );
          const evidenceMissing = !homeObserved || !awayObserved;
          const requiredStatus = candidate.adapter.fallback_on_http_status;
          return evidenceMissing && (requiredStatus === undefined ||
            Boolean(httpStatusTriggers.get(field)?.get(requiredStatus)?.size));
        });
        if (fields.length === 0) return;

        const { adapter } = candidate;
        if (!adapter.credentials_available) {
          for (const field of fields) {
            addAttempt(attemptsByField, field, {
              source_name: adapter.source_name,
              outcome: "ineligible",
              reason: "credential-unavailable",
            });
          }
          safeEmit(askOptions, {
            type: "source-skipped",
            source_name: adapter.source_name,
            fields,
            reason: "credential-unavailable",
          });
          return;
        }

        const circuit = circuitBreakers.getState(adapter.source_name);
        if (circuit.status === "open") {
          safeEmit(askOptions, {
            type: "source-skipped",
            source_name: adapter.source_name,
            fields,
            reason: "circuit-open",
            cooldown_until_ms: circuit.cooldown_until_ms,
          });
          return;
        }

        for (const field of fields) {
          const eligible = eligibleByField.get(field);
          if (eligible && !eligible.includes(adapter.source_name)) eligible.push(adapter.source_name);
        }
        const fallbackHttpStatus = adapter.fallback_on_http_status;
        if (fallbackHttpStatus !== undefined) {
          const triggerSources = [...new Set(fields.flatMap((field) =>
            [...(httpStatusTriggers.get(field)?.get(fallbackHttpStatus) ?? [])],
          ))];
          safeEmit(askOptions, {
            type: "fallback-triggered",
            fallback_source_name: adapter.source_name,
            http_status: fallbackHttpStatus,
            fields,
            trigger_sources: triggerSources,
          });
        }
        await runWave({ sources: [{ adapter, fields }] }, waveNumber, true);
      };

      const execute = async (): Promise<void> => {
        let deadlineExpired = false;
        let firstWavePromise: Promise<void> = Promise.resolve();

        if (waves.length > 0) {
          firstWavePromise = runWave(waves[0], 1);
          let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<"deadline">((resolve) => {
            deadlineHandle = setTimeout(() => resolve("deadline"), askOptions.global_deadline_ms);
          });
          const firstWaveFinished = firstWavePromise.then(() => "wave-finished" as const);
          const winner = await Promise.race([firstWaveFinished, deadline]);
          deadlineExpired = winner === "deadline";
          if (deadlineHandle !== undefined) clearTimeout(deadlineHandle);
        }

        const initialResult = buildSnapshot(1, deadlineExpired);
        safeEmit(askOptions, {
          type: "initial-result",
          version: 1,
          deadline_expired: deadlineExpired,
          field_statuses: fieldStatusMap(initialResult.fields, requestedFields),
        });
        safePublish(askOptions, initialResult);
        resolveInitial(initialResult);

        // A deadline only gates the initial response. Timed/circuit-bounded
        // background waves continue so usable evidence can produce v2.
        await firstWavePromise;
        for (let index = 1; index < waves.length; index += 1) {
          await runWave(waves[index], index + 1);
        }
        for (let index = 0; index < fallbackSources.length; index += 1) {
          await runFallback(fallbackSources[index], waves.length + index + 1);
        }

        const finalState = buildSnapshot(2, deadlineExpired);
        if (!statesDiffer(initialResult, finalState)) {
          resolveCompletion(initialResult);
          return;
        }

        safeEmit(askOptions, {
          type: "version-published",
          version: 2,
          field_statuses: fieldStatusMap(finalState.fields, requestedFields),
        });
        safePublish(askOptions, finalState);
        resolveCompletion(finalState);
      };

      void execute().catch(() => {
        // Adapter failures are handled per-source. This is a final guard against
        // an unexpected internal rejection so neither public promise hangs.
        const fallback = buildSnapshot(1, false);
        resolveInitial(fallback);
        resolveCompletion(fallback);
      });

      return { initial, completion };
    },
  };
}
