/**
 * Production statistics path: fixture query -> provider adapters -> Universal
 * Ask -> canonical lifecycle -> compatibility TeamStats response. The adapter
 * payload collector preserves fields outside the strict canonical metric set
 * from the same normalized responses; it never makes a second provider call.
 */

import {
  emptyCanonicalMatchStats,
  BOOLEAN_FIELDS,
  STAT_FIELDS,
  nonNullFieldCount,
  type BooleanKey,
  type CanonicalMatchStats,
  type MatchStatsQuery,
  type PartialTeamStats,
  type SourcePayload,
  type StatsFieldMeasurementBases,
  type StatsFieldSampleSizes,
  type StatField,
  type StatKey,
  type StatSourceName,
} from "./types";
import {
  createUniversalAskOrchestrator,
  MAX_SOURCE_TIMEOUT_MS,
  type MockSourceAdapter,
  type OracleVersionedResult,
  type OracleOrchestratorEvent,
} from "./oracleOrchestrator";
import {
  CANONICAL_METRIC_KEYS,
  type CanonicalFixtureFieldStates,
  type CanonicalFixtureIdentity,
  type CanonicalMetricKey,
  type CanonicalMetricObservation,
  type CanonicalMetricSubject,
  type FieldLifecycleState,
  type MeasurementBasis,
  type SourceFailureReason,
} from "./oracleContract";
import {
  createOracleSourceAdapters,
  getOracleSourceNames,
  type OracleProviderSourceName,
  type OracleSourcePayloadEvent,
} from "./oracleSourceAdapters";
import { createOracleAcademyAdapter, ORACLE_ACADEMY_SOURCE } from "./oracleAcademy";
import { createConfiguredPythonBypassAdapters } from "./pythonScraperAdapters";
import { createConfiguredOracleCanonicalStatsAdapters } from "./sources/canonical";
import { SOURCE_HANDLERS, REGISTERED_SOURCES } from "./sources";
import { STRIKER_API_KEY_ENV_ALIASES } from "./sources/strikerApi";
import { fetchWithTimeout, type HttpResult } from "./http";
import type { SourceContext } from "./sources/context";
import { diagnosticCacheMap, isDiagnosticReadOnly, suppressDiagnosticWrite } from "../diagnosticReadOnly";
import type {
  AggregatorDiagnostics,
  SourceAttempt as LegacyStatsAttempt,
  SourceFailureRecord as LegacySourceFailureRecord,
  SourceHealthRecord,
  StatsFieldFetchMethod,
  StatsFieldFetchMethods,
  StatsFieldSources,
  StatsFetchResult,
} from "./aggregator";

export const ORACLE_TEAM_METRIC_FIELDS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
  "raw_corner_count",
] as const satisfies readonly CanonicalMetricKey[];

const CACHE_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_INITIAL_DEADLINE_MS = 3_000;
const MAX_CACHE_ENTRIES = 500;

/** A partial observation is cacheable only after every requested field settles. */
export function hasIncompleteOracleStatsLifecycle(lifecycle: CanonicalFixtureFieldStates): boolean {
  return ORACLE_TEAM_METRIC_FIELDS.some((field) => {
    const state = lifecycle[field];
    if (!state || state.status === "deferred" || state.status === "unresolved") return true;
    return "pending_source_names" in state && state.pending_source_names.length > 0;
  });
}

function hasCanonicalObservations(lifecycle: CanonicalFixtureFieldStates): boolean {
  return ORACLE_TEAM_METRIC_FIELDS.some((field) => {
    const state = lifecycle[field];
    return (state?.status === "observed" || state?.status === "conflicting") &&
      state.observations.length > 0;
  });
}

const METRIC_TO_STAT_FIELD: Partial<Record<CanonicalMetricKey, StatKey>> = {
  team_xG: "xg",
  team_xGA: "xga",
  goals_scored: "goals",
  goals_conceded: "goalsConceded",
  corner_average_per_game: "avgCornersPerGame",
  raw_corner_count: "corners",
};

const LIFECYCLE_STAT_FIELDS = new Set<StatField>(
  Object.values(METRIC_TO_STAT_FIELD).filter((field): field is StatKey => field !== undefined),
);

const SOURCE_CREDENTIAL_GROUPS: Partial<
  Record<StatSourceName, readonly (readonly string[])[]>
> = {
  "API-Football": [["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"]],
  Bzzoiro: [["BZOOIRO_KEY"]],
  "Football-Data.org": [["FOOTBALL_DATA_KEY"]],
  datafc: [["DATAFCC_ENDPOINT"]],
  Highlightly: [["HIGHLIGHTLY_KEY"]],
  StrikerAPI: [STRIKER_API_KEY_ENV_ALIASES],
  PitchAPI: [["PITCH_API_KEY"]],
};

interface CachedResult {
  result: OracleStatsFetchResult;
  expires_at: number;
}

export interface OracleStatsFetchResult extends StatsFetchResult {
  /** Canonical lifecycle for the six team/stat measures requested above. */
  lifecycle: CanonicalFixtureFieldStates;
  requested_fields: readonly CanonicalMetricKey[];
  version: 1 | 2;
  initial_deadline_expired: boolean;
  from_cache: boolean;
}

/**
 * Optional adapter metadata for deterministic offline source meshes. Production
 * adapters are built from the registered provider factory; injected adapters
 * can return legacy-only fields alongside their canonical observations.
 */
export interface OracleStatsProviderAdapter extends MockSourceAdapter {
  legacy_payload?: SourcePayload;
  measurement_basis?: MeasurementBasis;
  fetch_method?: StatsFieldFetchMethod;
}

export interface OracleStatsFetchOptions {
  /** Existing callers may provide a historical-first source order. */
  priority?: readonly string[];
  /** Bypass the result cache for explicit refresh operations. */
  force?: boolean;
  /** Retry a cached result when it contains no canonical observations. */
  refreshIfEmpty?: boolean;
  /** Deadline for the v1 snapshot; source timeouts are bounded independently. */
  global_deadline_ms?: number;
  /** Offline/test source mesh; when present, no registered provider or Academy adapter is constructed. */
  provider_adapters?: readonly OracleStatsProviderAdapter[];
  /** Disable production result/in-flight caches and non-persistent source fallbacks. */
  readOnly?: boolean;
}

export interface OracleSourceReadiness {
  source: string;
  priority: number;
  registered: boolean;
  requiresEnv: string[];
  keyPresent: boolean | null;
  coolingDown: boolean;
  applicable: boolean | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessFields: number | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  lastFailureShort: string | null;
  lastFailureHttpStatus: number | null;
  lastReachableAt: string | null;
}

interface SourceHealthState {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessFields: number | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  lastFailureShort: string | null;
  lastFailureHttpStatus: number | null;
  lastReachableAt: string | null;
}

interface OracleHttpCall {
  url: string;
  status: HttpResult["status"];
  httpStatus: number | null;
  ms: number;
}

interface SourceRuntimeTrace {
  http: OracleHttpCall[];
  rateLimited: boolean;
  explicitFailure?: SourceFailureReason;
  explicitFailureDetail?: string;
  measurementBasis?: OracleSourcePayloadEvent["measurement_basis"];
}

interface SourceEventTrace {
  started: boolean;
  succeeded: boolean;
  failureReasons: SourceFailureReason[];
  skipped?: "credential-unavailable" | "circuit-open";
  cooldownUntil?: number;
}

const resultCache = diagnosticCacheMap<string, CachedResult>();
const inFlight = diagnosticCacheMap<string, Promise<OracleStatsFetchResult>>();
const sourceHealth = diagnosticCacheMap<string, SourceHealthState>();
const optionalProviderCredentialWarnings = new Set<string>();

export const oracleOrchestrator = createUniversalAskOrchestrator({
  cooldown_ms: 30_000,
});

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeIdentityPart(value: string): string {
  return value.trim().toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

/**
 * Fixture-local canonical IDs are stable across all callers that have the same
 * competition/event/team labels. Provider-specific IDs stay in `eventId`; they
 * are not incorrectly promoted to globally canonical team IDs.
 */
export function canonicalIdentityForStatsQuery(match: MatchStatsQuery): CanonicalFixtureIdentity {
  const competition = normalizeIdentityPart(match.leagueSlug);
  const home = normalizeIdentityPart(match.homeTeam);
  const away = normalizeIdentityPart(match.awayTeam);
  return {
    canonical_competition_id: `competition:${competition}`,
    canonical_event_id: `event:${competition}:${normalizeIdentityPart(match.eventId)}`,
    canonical_home_team_id: `team:${competition}:${home}`,
    canonical_away_team_id: `team:${competition}:${away}`,
  };
}

function resolvedPriority(priority?: readonly string[]): StatSourceName[] {
  if (!priority?.length) return [...REGISTERED_SOURCES];
  const requested = priority.filter((source): source is StatSourceName =>
    REGISTERED_SOURCES.includes(source as StatSourceName),
  );
  // Historical overrides predate some feeds. Append every
  // registered source omitted by the override so an override changes ordering,
  // never exhaustive eligible-source coverage.
  return [...new Set([...requested, ...REGISTERED_SOURCES.filter((source) => !requested.includes(source))])];
}

export function oracleStatsCacheKey(
  match: MatchStatsQuery,
  options: Pick<OracleStatsFetchOptions, "priority" | "provider_adapters"> = {},
): string {
  const state = match.state ? `:${match.state}` : "";
  const identity = canonicalIdentityForStatsQuery(match);
  const asOfDate = encodeURIComponent(match.date);
  const base = `stats:${match.leagueSlug}:${match.eventId}${state}:asof:${asOfDate}:` +
    `${identity.canonical_home_team_id}:${identity.canonical_away_team_id}`;
  if (options.provider_adapters !== undefined) {
    const adapterNames = options.provider_adapters.map((adapter) => adapter.source_name);
    return `${base}:adapters:${encodeURIComponent(adapterNames.join(","))}`;
  }
  const priority = resolvedPriority(options.priority);
  const defaultOrder = REGISTERED_SOURCES.join(",");
  return priority.join(",") === defaultOrder
    ? base
    : `${base}:priority:${priority.join(",")}`;
}

function cloneFieldSources(fieldSources: StatsFieldSources): StatsFieldSources {
  return { home: { ...fieldSources.home }, away: { ...fieldSources.away } };
}

function cloneFieldMeasurementBases(
  fieldMeasurementBasis: StatsFieldMeasurementBases,
): StatsFieldMeasurementBases {
  return { home: { ...fieldMeasurementBasis.home }, away: { ...fieldMeasurementBasis.away } };
}

function cloneFieldSampleSizes(fieldSampleSizes: StatsFieldSampleSizes): StatsFieldSampleSizes {
  return { home: { ...fieldSampleSizes.home }, away: { ...fieldSampleSizes.away } };
}

function cloneFieldFetchMethods(fieldFetchMethods: StatsFieldFetchMethods): StatsFieldFetchMethods {
  return { home: { ...fieldFetchMethods.home }, away: { ...fieldFetchMethods.away } };
}

function fieldFetchMethodsFor(
  adapters: readonly MockSourceAdapter[],
  fieldSources: StatsFieldSources,
): StatsFieldFetchMethods | undefined {
  const methodBySource = new Map(
    adapters.flatMap((adapter) => adapter.fetch_method
      ? [[adapter.source_name, adapter.fetch_method] as const]
      : []),
  );
  const methods: StatsFieldFetchMethods = { home: {}, away: {} };
  for (const side of ["home", "away"] as const) {
    for (const [field, source] of Object.entries(fieldSources[side])) {
      const method = source ? methodBySource.get(source) : undefined;
      if (method) methods[side][field as StatField] = method;
    }
  }
  return Object.keys(methods.home).length > 0 || Object.keys(methods.away).length > 0
    ? methods
    : undefined;
}

function cloneResult(result: OracleStatsFetchResult, fromCache = result.from_cache): OracleStatsFetchResult {
  return {
    ...result,
    stats: result.stats
      ? {
          home: { ...result.stats.home },
          away: { ...result.stats.away },
          metadata: {
            ...result.stats.metadata,
            ...(result.stats.metadata.sources ? { sources: [...result.stats.metadata.sources] } : {}),
            ...(result.stats.metadata.fieldSources
              ? { fieldSources: cloneFieldSources(result.stats.metadata.fieldSources) }
              : {}),
            ...(result.stats.metadata.fieldMeasurementBasis
              ? { fieldMeasurementBasis: cloneFieldMeasurementBases(result.stats.metadata.fieldMeasurementBasis) }
              : {}),
            ...(result.stats.metadata.fieldSampleSizes
              ? { fieldSampleSizes: cloneFieldSampleSizes(result.stats.metadata.fieldSampleSizes) }
              : {}),
          },
        }
      : null,
    attempts: result.attempts.map((attempt) => ({
      ...attempt,
      ...(attempt.http ? { http: attempt.http.map((call) => ({ ...call })) } : {}),
    })),
    fieldSources: cloneFieldSources(result.fieldSources),
    ...(result.fieldFetchMethods
      ? { fieldFetchMethods: cloneFieldFetchMethods(result.fieldFetchMethods) }
      : {}),
    lifecycle: structuredClone(result.lifecycle),
    requested_fields: [...result.requested_fields],
    from_cache: fromCache,
  };
}

function credentialGroupsFor(source: StatSourceName): readonly (readonly string[])[] {
  return SOURCE_CREDENTIAL_GROUPS[source] ?? [];
}

function requiredEnvFor(source: StatSourceName): string[] {
  return [...new Set(credentialGroupsFor(source).flatMap((group) => group))];
}

function sourceKeyPresent(source: StatSourceName): boolean | null {
  const groups = credentialGroupsFor(source);
  if (groups.length === 0) return null;
  return groups.every((group) => group.some((name) => (process.env[name] ?? "").trim().length > 0));
}

function sourceEnv(name: string): string {
  return (process.env[name] ?? "").trim();
}

function sanitizedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/(\/json\/)[^/]+/i, "$1[redacted]");
    return `${parsed.host}${path}`;
  } catch {
    return "[redacted-url]";
  }
}

function createSourceContext(
  sourceName: OracleProviderSourceName,
  runtime: SourceRuntimeTrace,
): SourceContext {
  return {
    http: async (url, options) => {
      const started = Date.now();
      const timeoutMs = Math.min(options?.timeoutMs ?? MAX_SOURCE_TIMEOUT_MS, MAX_SOURCE_TIMEOUT_MS);
      const result = await fetchWithTimeout(url, { ...options, timeoutMs });
      runtime.http.push({
        url: sanitizedUrl(url),
        status: result.status,
        httpStatus: "httpStatus" in result ? result.httpStatus : null,
        ms: Date.now() - started,
      });
      if (result.status === "rate-limited") runtime.rateLimited = true;
      return result;
    },
    env: sourceEnv,
    timeoutMs: MAX_SOURCE_TIMEOUT_MS,
    now: Date.now,
    log: (message) => console.log(`[oracle:${sourceName}] ${message}`),
    reportRateLimit: () => { runtime.rateLimited = true; },
    reportFailure: (reason, detail) => {
      runtime.explicitFailure = reason;
      runtime.explicitFailureDetail = detail;
    },
    reportMeasurementBasis: (basis) => { runtime.measurementBasis = basis; },
  };
}

function sourceEventState(events: readonly OracleOrchestratorEvent[]): Map<string, SourceEventTrace> {
  const bySource = new Map<string, SourceEventTrace>();
  const stateFor = (source: string): SourceEventTrace => {
    let state = bySource.get(source);
    if (!state) {
      state = { started: false, succeeded: false, failureReasons: [] };
      bySource.set(source, state);
    }
    return state;
  };
  for (const event of events) {
    if (event.type === "source-started") stateFor(event.source_name).started = true;
    else if (event.type === "source-succeeded") stateFor(event.source_name).succeeded = true;
    else if (event.type === "source-failed") stateFor(event.source_name).failureReasons.push(event.reason);
    else if (event.type === "source-skipped") {
      const state = stateFor(event.source_name);
      state.skipped = event.reason;
      state.cooldownUntil = event.cooldown_until_ms;
    } else if (event.type === "field-failed") {
      stateFor(event.source_name).failureReasons.push(event.reason);
    }
  }
  return bySource;
}

function payloadFieldCount(payload: SourcePayload | undefined): number {
  if (!payload) return 0;
  let count = 0;
  for (const side of [payload.home, payload.away]) {
    for (const value of Object.values(side)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) count++;
      else if (typeof value === "boolean") count++;
    }
  }
  return count;
}

function mergeLegacyPayloads(
  match: MatchStatsQuery,
  identity: CanonicalFixtureIdentity,
  payloads: ReadonlyMap<string, OracleSourcePayloadEvent>,
  lifecycle: CanonicalFixtureFieldStates,
  priority: readonly string[],
): {
  stats: CanonicalMatchStats | null;
  fieldSources: StatsFieldSources;
  selectedSourceFields: Map<string, number>;
} {
  const stats = emptyCanonicalMatchStats(match);
  const fieldSources: StatsFieldSources = { home: {}, away: {} };
  const fieldMeasurementBasis: StatsFieldMeasurementBases = { home: {}, away: {} };
  const fieldSampleSizes: StatsFieldSampleSizes = { home: {}, away: {} };
  const selectedSourceFields = new Map<string, number>();
  const addSelected = (source: string) => selectedSourceFields.set(source, (selectedSourceFields.get(source) ?? 0) + 1);

  // Preserve the old first-wins policy for fields that are not represented by
  // the strict canonical metric contract. Canonical fields below are instead
  // selected from validated lifecycle observations.
  for (const source of priority) {
    const event = payloads.get(source);
    if (!event) continue;
    for (const side of ["home", "away"] as const) {
      const destination = stats[side] as Record<StatKey | BooleanKey, number | boolean | null>;
      const payload = event.payload[side] as Record<string, unknown>;
      for (const field of [...STAT_FIELDS, ...BOOLEAN_FIELDS]) {
        if (LIFECYCLE_STAT_FIELDS.has(field)) continue;
        if (destination[field] !== null) continue;
        const value = payload[field];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          destination[field] = value;
          fieldSources[side][field] = source;
          addSelected(source);
        } else if (typeof value === "boolean") {
          destination[field] = value;
          fieldSources[side][field] = source;
          addSelected(source);
        }
      }
    }
  }

  const sourceOrder = [...priority, ORACLE_ACADEMY_SOURCE];
  const priorityIndex = new Map<string, number>(sourceOrder.map((source, index) => [source, index]));
  for (const [metric, field] of Object.entries(METRIC_TO_STAT_FIELD) as Array<[CanonicalMetricKey, StatKey]>) {
    const state = lifecycle[metric] as FieldLifecycleState<CanonicalMetricKey> | undefined;
    if (!state || (state.status !== "observed" && state.status !== "conflicting")) continue;

    const observations = [...state.observations].sort((first, second) =>
      (priorityIndex.get(first.provenance.source_name) ?? Number.MAX_SAFE_INTEGER) -
      (priorityIndex.get(second.provenance.source_name) ?? Number.MAX_SAFE_INTEGER),
    );
    for (const observation of observations) {
      const side = observationSide(observation, identity);
      if (!side) continue;
      const destination = stats[side] as Record<StatKey, number | null>;
      if (destination[field] !== null) continue;
      destination[field] = observation.value;
      fieldSources[side][field] = observation.provenance.source_name;
      fieldMeasurementBasis[side][field] = observation.measurement_basis;
      if (observation.provenance.sample_size !== null) {
        fieldSampleSizes[side][field] = observation.provenance.sample_size;
      }
      addSelected(observation.provenance.source_name);
    }
  }

  if (nonNullFieldCount(stats) === 0) {
    return { stats: null, fieldSources, selectedSourceFields };
  }

  const sources = sourceOrder.filter((source) => (selectedSourceFields.get(source) ?? 0) > 0);
  const primarySource = sources.reduce<string | null>((best, source) => {
    if (!best) return source;
    return (selectedSourceFields.get(source) ?? 0) > (selectedSourceFields.get(best) ?? 0)
      ? source
      : best;
  }, null);
  stats.metadata.source = primarySource ?? "unknown";
  stats.metadata.sources = sources;
  stats.metadata.fieldSources = cloneFieldSources(fieldSources);
  if (Object.keys(fieldMeasurementBasis.home).length > 0 || Object.keys(fieldMeasurementBasis.away).length > 0) {
    stats.metadata.fieldMeasurementBasis = cloneFieldMeasurementBases(fieldMeasurementBasis);
  }
  if (Object.keys(fieldSampleSizes.home).length > 0 || Object.keys(fieldSampleSizes.away).length > 0) {
    stats.metadata.fieldSampleSizes = cloneFieldSampleSizes(fieldSampleSizes);
  }
  stats.metadata.fetchedAt = nowIso();
  stats.metadata.matchDate = match.date.slice(0, 10);
  stats.metadata.leagueSlug = match.leagueSlug;
  return { stats, fieldSources, selectedSourceFields };
}

function observationSide(
  observation: { subject: CanonicalMetricSubject },
  identity: CanonicalFixtureIdentity,
): "home" | "away" | null {
  const subject = observation.subject;
  if (subject.canonical_competition_id !== identity.canonical_competition_id ||
    subject.canonical_event_id !== identity.canonical_event_id) return null;
  if (subject.home_away_orientation === "home" &&
    subject.canonical_team_id === identity.canonical_home_team_id) return "home";
  if (subject.home_away_orientation === "away" &&
    subject.canonical_team_id === identity.canonical_away_team_id) return "away";
  if (subject.home_away_orientation === "neutral") {
    if (subject.canonical_team_id === identity.canonical_home_team_id) return "home";
    if (subject.canonical_team_id === identity.canonical_away_team_id) return "away";
  }
  return null;
}

function reasonShort(reason: string): string {
  switch (reason) {
    case "credential-unavailable": return "no key";
    case "circuit-open":
    case "cooldown": return "cooldown";
    case "not-applicable": return "not covered";
    case "timeout": return "timeout";
    case "provider-no-data": return "no data";
    case "provider-access-denied": return "provider access denied";
    case "no-historical-baseline": return "no historical baseline";
    case "identity-mismatch": return "identity mismatch";
    case "environment-unreachable": return "network error";
    default: return reason;
  }
}

function legacyAttemptReason(
  event: SourceEventTrace | undefined,
  runtime: SourceRuntimeTrace,
  sourceName?: string,
): string | undefined {
  if (event?.skipped === "credential-unavailable") return "key-missing";
  if (event?.skipped === "circuit-open") return "cooldown";
  const reason = event?.failureReasons[event.failureReasons.length - 1] ?? runtime.explicitFailure;
  if (reason === "timeout") return "timeout";
  if (reason === "provider-no-data") {
    return sourceName === ORACLE_ACADEMY_SOURCE ? "no-historical-baseline" : "empty-payload";
  }
  if (reason === "provider-access-denied") return "provider-access-denied";
  if (reason === "identity-mismatch") return "identity-mismatch";
  if (reason === "environment-unreachable") return runtime.rateLimited ? "rate-limited" : "network-error";
  return undefined;
}

function statusForAttempt(
  event: SourceEventTrace | undefined,
  hasPayload: boolean,
  isApplicable: boolean,
  reason: string | undefined,
): LegacyStatsAttempt["status"] {
  if (event?.skipped === "credential-unavailable") return "unavailable";
  if (event?.skipped === "circuit-open") return "cooldown";
  if (!isApplicable) return "unavailable";
  if (event?.succeeded) return "ok";
  if (reason === "key-missing") return "unavailable";
  if (reason === "cooldown") return "cooldown";
  // A partial normalized payload must not mask a failure when no field was
  // accepted into the canonical/compatibility merge (for example, a history
  // request timed out before it produced a usable canonical observation).
  if (reason === "network-error" || reason === "timeout" || reason === "identity-mismatch" ||
    reason === "provider-access-denied") return "error";
  if (hasPayload) return "ok";
  return "empty";
}

function buildAttempts(
  priority: readonly string[],
  adapters: readonly MockSourceAdapter[],
  events: readonly OracleOrchestratorEvent[],
  runtimeBySource: ReadonlyMap<string, SourceRuntimeTrace>,
  payloads: ReadonlyMap<string, OracleSourcePayloadEvent>,
  selectedSourceFields: ReadonlyMap<string, number>,
): LegacyStatsAttempt[] {
  const eventBySource = sourceEventState(events);
  const adapterBySource = new Map(adapters.map((adapter) => [adapter.source_name, adapter]));
  return priority.map((source) => {
    const adapter = adapterBySource.get(source);
    const event = eventBySource.get(source);
    const runtime = runtimeBySource.get(source) ?? { http: [], rateLimited: false };
    const hasPayload = payloadFieldCount(payloads.get(source)?.payload) > 0;
    const applicable = Boolean(adapter?.supports.length);
    const reason = legacyAttemptReason(event, runtime, source) ?? (applicable && !hasPayload && !event?.succeeded
      ? source === ORACLE_ACADEMY_SOURCE ? "no-historical-baseline" : "empty-payload"
      : !applicable ? "not-applicable" : undefined);
    const fields = selectedSourceFields.get(source) ?? 0;
    const status = statusForAttempt(event, hasPayload, applicable, reason);
    const failures = event?.failureReasons ?? [];
    const failureReason = failures[failures.length - 1] ?? runtime.explicitFailure ?? "provider-no-data";
    const failureDetail = runtime.explicitFailureDetail &&
      (failureReason === runtime.explicitFailure || reason === runtime.explicitFailure)
      ? runtime.explicitFailureDetail
      : undefined;
    const detail = event?.skipped === "credential-unavailable"
      ? "source skipped: required credentials are not configured"
      : event?.skipped === "circuit-open"
        ? "source skipped: circuit breaker is open"
        : !applicable
          ? "source is not eligible for the requested canonical metrics in this fixture state/competition"
          : fields > 0
            ? `contributed ${fields} field(s) after canonical validation and priority merge`
            : hasPayload
              ? "provider returned normalized fields, but none won the compatibility merge"
              : reason ? source === ORACLE_ACADEMY_SOURCE
                ? reasonShort(reason)
                : failureDetail ?? reasonShort(failureReason)
                : "no usable canonical metric was returned";
    return {
      source,
      status,
      fields,
      ...(detail ? { detail } : {}),
      ...(reason ? { reason } : {}),
      http: runtime.http.map((call) => ({ ...call })),
    };
  });
}

function updateHealth(
  priority: readonly string[],
  attempts: readonly LegacyStatsAttempt[],
): void {
  if (isDiagnosticReadOnly()) return;
  const at = nowIso();
  for (const source of priority) {
    const attempt = attempts.find((candidate) => candidate.source === source);
    if (!attempt || attempt.reason === "not-applicable") continue;
    const existing = sourceHealth.get(source) ?? {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastSuccessFields: null,
      lastFailureAt: null,
      lastFailureReason: null,
      lastFailureShort: null,
      lastFailureHttpStatus: null,
      lastReachableAt: null,
    };
    existing.lastAttemptAt = at;
    if (attempt.http?.some((call) => call.httpStatus !== null)) existing.lastReachableAt = at;
    if (attempt.fields > 0) {
      existing.lastSuccessAt = at;
      existing.lastSuccessFields = attempt.fields;
    } else {
      existing.lastFailureAt = at;
      existing.lastFailureReason = attempt.reason ?? attempt.status;
      existing.lastFailureShort = reasonShort(attempt.reason ?? attempt.status);
      existing.lastFailureHttpStatus = attempt.http?.find((call) => call.httpStatus !== null)?.httpStatus ?? null;
    }
    sourceHealth.set(source, existing);
  }
}

function buildFailureRecords(attempts: readonly LegacyStatsAttempt[]): LegacySourceFailureRecord[] {
  const at = nowIso();
  return attempts.filter((attempt) => attempt.fields === 0 && attempt.reason !== "not-applicable")
    .map((attempt) => ({
      source: attempt.source,
      reason: attempt.reason ?? attempt.status,
      short: reasonShort(attempt.reason ?? attempt.status),
      detail: attempt.detail ?? "",
      httpStatus: attempt.http?.find((call) => call.httpStatus !== null)?.httpStatus ?? null,
      at,
    }));
}

let lastWalk: AggregatorDiagnostics | null = null;

function recordDiagnostics(
  cacheKey: string,
  stats: CanonicalMatchStats | null,
  attempts: readonly LegacyStatsAttempt[],
): void {
  if (isDiagnosticReadOnly()) return;
  const failures = buildFailureRecords(attempts);
  const fieldCount = stats ? nonNullFieldCount(stats) : 0;
  lastWalk = {
    lastWalkAt: nowIso(),
    lastCacheKey: cacheKey,
    lastOutcome: stats ? "real-data" : "synthetic",
    lastPrimarySource: stats?.metadata.source ?? null,
    lastFieldCount: fieldCount,
    perSourceFailures: failures,
    sources: [],
  };
}

function resolveSourceReadiness(
  match?: MatchStatsQuery,
  priorityOverride?: readonly string[],
): OracleSourceReadiness[] {
  const cooldowns = oracleOrchestrator.circuit_breakers;
  return resolvedPriority(priorityOverride).map((source, priority) => {
    const handler = SOURCE_HANDLERS[source];
    const groups = credentialGroupsFor(source);
    const context = createSourceContext(source, { http: [], rateLimited: false });
    let applicable: boolean | null = null;
    if (handler && match) {
      try {
        const probeContext: SourceContext = {
          ...context,
          env: (name) => context.env(name) ||
            (groups.some((group) => group.includes(name)) ? "configured-for-eligibility-check" : ""),
        };
        applicable = handler.available(match, probeContext);
      } catch {
        applicable = false;
      }
    }
    const circuit = cooldowns.getState(source);
    const health = sourceHealth.get(source);
    return {
      source,
      priority,
      registered: Boolean(handler),
      requiresEnv: requiredEnvFor(source),
      keyPresent: sourceKeyPresent(source),
      coolingDown: circuit.status === "open",
      applicable,
      lastAttemptAt: health?.lastAttemptAt ?? null,
      lastSuccessAt: health?.lastSuccessAt ?? null,
      lastSuccessFields: health?.lastSuccessFields ?? null,
      lastFailureAt: health?.lastFailureAt ?? null,
      lastFailureReason: health?.lastFailureReason ?? null,
      lastFailureShort: health?.lastFailureShort ?? null,
      lastFailureHttpStatus: health?.lastFailureHttpStatus ?? null,
      lastReachableAt: health?.lastReachableAt ?? null,
    };
  });
}

/** Return the strict provider priority used by production orchestration. */
export function oracleSourcePriority(priority?: readonly string[]): StatSourceName[] {
  return resolvedPriority(priority);
}

export function oracleSourceCooldownSnapshot(): Record<string, number> {
  const cooldowns: Record<string, number> = {};
  for (const source of getOracleSourceNames()) {
    const state = oracleOrchestrator.circuit_breakers.getState(source);
    if (state.status === "open") cooldowns[source] = state.cooldown_until_ms;
  }
  return cooldowns;
}

export function oracleSourceReadiness(
  match?: MatchStatsQuery,
  priority?: readonly string[],
): OracleSourceReadiness[] {
  return resolveSourceReadiness(match, priority);
}

export function oracleStatsDiagnostics(): AggregatorDiagnostics {
  const readiness = resolveSourceReadiness();
  return {
    ...(lastWalk ?? {
      lastWalkAt: null,
      lastCacheKey: null,
      lastOutcome: null,
      lastPrimarySource: null,
      lastFieldCount: null,
      perSourceFailures: [],
      sources: [],
    }),
    sources: readiness.map((row) => ({
      source: row.source,
      priority: row.priority,
      registered: row.registered,
      requiresEnv: row.requiresEnv,
      keyPresent: row.keyPresent,
      coolingDown: row.coolingDown,
      lastAttemptAt: row.lastAttemptAt,
      lastSuccessAt: row.lastSuccessAt,
      lastSuccessFields: row.lastSuccessFields,
      lastFailureAt: row.lastFailureAt,
      lastFailureReason: row.lastFailureReason,
      lastFailureShort: row.lastFailureShort,
      lastFailureHttpStatus: row.lastFailureHttpStatus,
      lastReachableAt: row.lastReachableAt,
    })),
  };
}

export function hasAvailableOracleSourceForField(field: StatField, match: MatchStatsQuery): boolean {
  // The Academy's production loader reads completed scores from the local
  // database only; do not claim goal baselines when that repository is absent.
  if ((field === "goals" || field === "goalsConceded") &&
    (process.env.DATABASE_URL ?? "").trim().length > 0) {
    return true;
  }

  return REGISTERED_SOURCES.some((source) => {
    const handler = SOURCE_HANDLERS[source];
    if (!handler || !handler.capabilities.includes(field)) return false;
    if (oracleOrchestrator.circuit_breakers.getState(source).status === "open") return false;
    if (sourceKeyPresent(source) === false) return false;
    try {
      return handler.available(match, createSourceContext(source, { http: [], rateLimited: false }));
    } catch {
      return false;
    }
  });
}

export function peekOracleStats(
  match: MatchStatsQuery,
  options: Pick<OracleStatsFetchOptions, "priority"> = {},
): OracleStatsFetchResult | null {
  const cacheKey = oracleStatsCacheKey(match, options);
  const entry = resultCache.get(cacheKey);
  if (!entry || Date.now() >= entry.expires_at) {
    if (entry) resultCache.delete(cacheKey);
    return null;
  }
  return cloneResult(entry.result, true);
}

export async function fetchOracleStats(
  match: MatchStatsQuery,
  options: OracleStatsFetchOptions = {},
): Promise<OracleStatsFetchResult> {
  const cacheKey = oracleStatsCacheKey(match, options);
  const readOnly = options.readOnly === true || isDiagnosticReadOnly();
  const effectiveOptions = readOnly && options.readOnly !== true
    ? { ...options, readOnly: true }
    : options;
  // Never join or populate the production result/in-flight caches during a
  // diagnostic run. The source walk still executes with its real adapters.
  const cacheEnabled = options.provider_adapters === undefined && !readOnly;
  if (cacheEnabled && !options.force) {
    const cached = peekOracleStats(match, options);
    if (cached && (!options.refreshIfEmpty || hasCanonicalObservations(cached.lifecycle))) {
      return cached;
    }
  }
  // A forced request skips completed results above, but still joins active
  // provider work for this fixture. That work is already a live source lookup;
  // starting another copy would duplicate fan-out and quota usage.
  const existing = cacheEnabled ? inFlight.get(cacheKey) : undefined;
  if (existing) return cloneResult(await existing, false);

  const pending = runOracleStatsAsk(match, cacheKey, effectiveOptions).finally(() => {
    if (inFlight.get(cacheKey) === pending) inFlight.delete(cacheKey);
  });
  if (cacheEnabled) inFlight.set(cacheKey, pending);
  return cloneResult(await pending, false);
}

async function runOracleStatsAsk(
  match: MatchStatsQuery,
  cacheKey: string,
  options: OracleStatsFetchOptions,
): Promise<OracleStatsFetchResult> {
  const injectedAdapters = options.provider_adapters;
  const pythonBypassAdapters = injectedAdapters === undefined
    ? createConfiguredPythonBypassAdapters(match)
    : [];
  const configuredCatalogStatsAdapters = injectedAdapters === undefined
    ? createConfiguredOracleCanonicalStatsAdapters(match)
    : [];
  const priority: string[] = injectedAdapters
    ? injectedAdapters.map((adapter) => adapter.source_name)
    : [
        ...resolvedPriority(options.priority),
        ...pythonBypassAdapters.map((adapter) => adapter.source_name),
        ...configuredCatalogStatsAdapters.map((adapter) => adapter.source_name),
      ];
  const identity = canonicalIdentityForStatsQuery(match);
  const runtimeBySource = new Map<string, SourceRuntimeTrace>();
  const payloads = new Map<string, OracleSourcePayloadEvent>();
  const events: OracleOrchestratorEvent[] = [];
  const runtimeFor = (source: string): SourceRuntimeTrace => {
    let runtime = runtimeBySource.get(source);
    if (!runtime) {
      runtime = { http: [], rateLimited: false };
      runtimeBySource.set(source, runtime);
    }
    return runtime;
  };

  const providerAdapters: MockSourceAdapter[] = injectedAdapters
    ? injectedAdapters.map((adapter) => ({
        ...adapter,
        fetch: async (request, context) => {
          const response = await adapter.fetch(request, context);
          if (response.kind === "observations" && response.observations.length > 0 && adapter.legacy_payload) {
            payloads.set(adapter.source_name, {
              source_name: adapter.source_name,
              payload: structuredClone(adapter.legacy_payload),
              measurement_basis: adapter.measurement_basis ?? "season_average",
            });
          }
          return response;
        },
      }))
    : [
        ...createOracleSourceAdapters({
          fixture: identity,
          match,
          priority,
          now: Date.now,
          context_for_source: (source) => createSourceContext(source, runtimeFor(source)),
          on_payload: (event) => payloads.set(event.source_name, event),
        }),
        ...pythonBypassAdapters,
        ...configuredCatalogStatsAdapters,
      ];
  const readOnly = options.readOnly === true || isDiagnosticReadOnly();
  const academyAdapter = injectedAdapters ? null : createOracleAcademyAdapter({
    match,
    ...(readOnly ? { readOnly: true } : {}),
  });
  const adapters: MockSourceAdapter[] = [
    ...providerAdapters,
    ...(academyAdapter ? [academyAdapter] : []),
  ];

  let versioned: OracleVersionedResult;
  try {
    const handle = oracleOrchestrator.ask(
      { fixture: identity, requested_fields: ORACLE_TEAM_METRIC_FIELDS },
      adapters,
      {
        global_deadline_ms: Math.max(1, options.global_deadline_ms ?? DEFAULT_INITIAL_DEADLINE_MS),
        on_event: (event) => {
          events.push(event);
          if (
            event.type === "source-skipped" &&
            event.reason === "credential-unavailable" &&
            (event.source_name === "StrikerAPI" || event.source_name === "PitchAPI") &&
            !optionalProviderCredentialWarnings.has(event.source_name)
          ) {
            if (isDiagnosticReadOnly()) suppressDiagnosticWrite("cache", "optionalProviderCredentialWarnings.add");
            else optionalProviderCredentialWarnings.add(event.source_name);
            const requiredKey = event.source_name === "StrikerAPI"
              ? "STRIKER_API_KEY (or STRIKERAPI_API_KEY, STRIKERAPI_KEY, STRIKER_API_TOKEN)"
              : "PITCH_API_KEY";
            console.warn(
              `[oracle] ${event.source_name} skipped: configure ${requiredKey} in the server environment to enable it.`,
            );
          }
          if (event.type === "fallback-triggered") {
            console.info(
              `[oracle][bypass] HTTP ${event.http_status} from ${event.trigger_sources.join(", ") || "primary REST source"}; ` +
              `invoking ${event.fallback_source_name} for ${event.fields.join(", ")}.`,
            );
          }
        },
      },
    );
    // Wait for every eligible bounded wave so the public/UI response never
    // confuses an interim Deferred state with exhausted/N/A. `initial` remains
    // available for future streaming endpoints that can publish v1 immediately.
    versioned = await handle.completion;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const emptyFields: CanonicalFixtureFieldStates = {};
    const attempts: LegacyStatsAttempt[] = [{
      source: "Oracle orchestrator",
      status: "error",
      fields: 0,
      detail,
      reason: "orchestrator-failed",
      http: [],
    }];
    updateHealth(priority, attempts);
    recordDiagnostics(cacheKey, null, attempts);
    return {
      stats: null,
      cacheKey,
      attempts,
      fieldSources: { home: {}, away: {} },
      lifecycle: emptyFields,
      requested_fields: ORACLE_TEAM_METRIC_FIELDS,
      version: 2,
      initial_deadline_expired: false,
      from_cache: false,
    };
  }

  const merged = mergeLegacyPayloads(match, identity, payloads, versioned.fields, priority);
  const academyWasConsidered = events.some((event) =>
    (event.type === "source-started" || event.type === "source-skipped") &&
    event.source_name === ORACLE_ACADEMY_SOURCE,
  );
  const attemptOrder = academyWasConsidered ? [...priority, ORACLE_ACADEMY_SOURCE] : priority;
  const attempts = buildAttempts(
    attemptOrder,
    adapters,
    events,
    runtimeBySource,
    payloads,
    merged.selectedSourceFields,
  );
  updateHealth(priority, attempts);
  recordDiagnostics(cacheKey, merged.stats, attempts);

  const fieldFetchMethods = fieldFetchMethodsFor(providerAdapters, merged.fieldSources);
  const result: OracleStatsFetchResult = {
    stats: merged.stats,
    cacheKey,
    attempts,
    fieldSources: merged.fieldSources,
    ...(fieldFetchMethods ? { fieldFetchMethods } : {}),
    lifecycle: versioned.fields,
    requested_fields: versioned.requested_fields,
    version: versioned.version,
    initial_deadline_expired: versioned.initial_deadline_expired,
    from_cache: false,
  };

  if (
    result.stats &&
    injectedAdapters === undefined &&
    !isDiagnosticReadOnly() &&
    !hasIncompleteOracleStatsLifecycle(result.lifecycle)
  ) {
    resultCache.set(cacheKey, {
      result: cloneResult(result, false),
      expires_at: Date.now() + CACHE_TTL_MS,
    });
    pruneCache();
  }
  return result;
}

function pruneCache(): void {
  // Suppressed deletions must never leave a full cache stuck in a pruning loop.
  if (isDiagnosticReadOnly() || resultCache.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of resultCache) {
    if (entry.expires_at <= now) resultCache.delete(key);
  }
  while (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = resultCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    resultCache.delete(oldestKey);
  }
}

/** Test-only reset; production call paths use the shared orchestrator. */
export function resetOracleStatsServiceForTests(): void {
  resultCache.clear();
  inFlight.clear();
  sourceHealth.clear();
  optionalProviderCredentialWarnings.clear();
  lastWalk = null;
  oracleOrchestrator.circuit_breakers.reset();
}
