/**
 * Phase 3 bridge from the existing, fail-soft source normalisers into the
 * strict Universal Ask adapter contract. Adapters are fixture-scoped: callers
 * provide the already-resolved legacy query that corresponds to the canonical
 * fixture, and the bridge refuses reuse for a different fixture identity.
 *
 * All registered statistics source handlers are invoked through the same
 * injected SourceContext HTTP boundary. Canonical observations flow through
 * the orchestrator and lifecycle; the optional payload callback lets the
 * compatibility mapper preserve non-canonical TeamStats fields without
 * bypassing adapter scheduling or making a second provider request.
 */

import {
  CANONICAL_METRIC_KEYS,
  type CanonicalFixtureIdentity,
  type CanonicalMetricKey,
  type MeasurementBasis,
  type SourceFailureReason,
} from "./oracleContract";
import {
  MAX_SOURCE_TIMEOUT_MS,
  type MockSourceAdapter,
  type MockSourceAdapterResponse,
  type SourceSpeedTier,
} from "./oracleOrchestrator";
import { SOURCE_HANDLERS, REGISTERED_SOURCES } from "./sources";
import type { SourceContext, SourceHandler } from "./sources/context";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField, StatSourceName } from "./types";

export type OracleProviderSourceName = StatSourceName;

export interface OracleSourcePayloadEvent {
  source_name: string;
  payload: SourcePayload;
  measurement_basis: MeasurementBasis;
}

export interface OracleSourceAdapterFactoryOptions {
  /** Canonical identity this pre-resolved legacy match is allowed to serve. */
  fixture: CanonicalFixtureIdentity;
  /** Existing provider query, resolved from this fixture by the caller. */
  match: MatchStatsQuery;
  /** Build the source's existing injected HTTP/env/log context. */
  context_for_source: (source_name: OracleProviderSourceName) => SourceContext;
  /** Optional historical-first or test-specific source order. */
  priority?: readonly string[];
  /** Preserve legacy-only stats from the same normalized provider response. */
  on_payload?: (event: OracleSourcePayloadEvent) => void;
  /** Injectable clock for deterministic provenance in tests. */
  now?: () => number;
  /** Per-provider request budget; every value is capped at the 15-second ceiling. */
  timeout_ms?: Partial<Record<OracleProviderSourceName, number>>;
}

interface ProviderRegistration {
  source_name: OracleProviderSourceName;
  handler: SourceHandler;
  speed_tier: SourceSpeedTier;
  reliability: number;
}

/**
 * The registry's default order remains the compatibility merge priority.
 * Batches of four keep a fixture's outbound fan-out bounded; the orchestrator
 * still applies its 15-second cap to every adapter and source HTTP call.
 */
const DEFAULT_PROVIDER_PROFILE: Record<OracleProviderSourceName, {
  speed_tier: SourceSpeedTier;
  reliability: number;
}> = {
  FotMob: { speed_tier: "fast", reliability: 0.5 },
  TheSportsDB: { speed_tier: "fast", reliability: 0.82 },
  Bzzoiro: { speed_tier: "fast", reliability: 0.5 },
  SofaScoreExtra: { speed_tier: "fast", reliability: 0.5 },
  SportScore: { speed_tier: "standard", reliability: 0.82 },
  FootballStandings: { speed_tier: "standard", reliability: 0.5 },
  ClubElo: { speed_tier: "standard", reliability: 0.5 },
  "Open-Meteo": { speed_tier: "standard", reliability: 0.5 },
  "ASA Public": { speed_tier: "standard", reliability: 0.5 },
  MoviOdds: { speed_tier: "standard", reliability: 0.5 },
  Oddsmagnet: { speed_tier: "standard", reliability: 0.5 },
  OddsBench: { speed_tier: "slow", reliability: 0.5 },
  livescoreFootball: { speed_tier: "slow", reliability: 0.5 },
  FootballVideos: { speed_tier: "slow", reliability: 0.5 },
  StrikerAPI: { speed_tier: "slow", reliability: 0.5 },
  PitchAPI: { speed_tier: "slow", reliability: 0.5 },
  PlayerElo: { speed_tier: "slow", reliability: 0.5 },
  KickoffAPI: { speed_tier: "slow", reliability: 0.5 },
  FootballLeagues: { speed_tier: "slow", reliability: 0.5 },
  FootyStats: { speed_tier: "slow", reliability: 0.5 },
  Lumify: { speed_tier: "slow", reliability: 0.5 },
  FDB4: { speed_tier: "slow", reliability: 0.5 },
  FootballMashape: { speed_tier: "slow", reliability: 0.5 },
  Transfermarkt: { speed_tier: "slow", reliability: 0.5 },
  "API-Football": { speed_tier: "slow", reliability: 0.82 },
  OpenFootAPI: { speed_tier: "slow", reliability: 0.82 },
  Highlightly: { speed_tier: "slow", reliability: 0.82 },
  Understat: { speed_tier: "slow", reliability: 0.82 },
  FBref: { speed_tier: "slow", reliability: 0.82 },
  OpenLigaDB: { speed_tier: "slow", reliability: 0.82 },
  datafc: { speed_tier: "slow", reliability: 0.82 },
  StatsBomb: { speed_tier: "slow", reliability: 0.82 },
  worldcup2026: { speed_tier: "slow", reliability: 0.82 },
  GitHubDatasets: { speed_tier: "slow", reliability: 0.82 },
};

/**
 * Each inner group is an OR (API-Football accepts either key); groups are AND.
 * Keep this in step with the source handlers' `available()` gates.
 */
const REQUIRED_CREDENTIAL_GROUPS: Partial<
  Record<OracleProviderSourceName, readonly (readonly string[])[]>
> = {
  "API-Football": [["API_FOOTBALL_KEY", "FOOTBALL_API_KEY"]],
  OpenFootAPI: [["OPENFOOT_API_KEY"]],
  datafc: [["DATAFCC_ENDPOINT"]],
  Highlightly: [["HIGHLIGHTLY_KEY"]],
  Bzzoiro: [["BZOOIRO_KEY"]],
  StrikerAPI: [["STRIKERAPI_KEY"]],
  PitchAPI: [["PITCHAPI_KEY"]],
  PlayerElo: [["PLAYERELO_KEY"]],
  KickoffAPI: [["KICKOFFAPI_KEY"]],
  FootballLeagues: [["FOOTBALLLEAGUES_KEY"]],
  FootballMashape: [["FOOTBALL_DATA_MASHAPE_KEY"]],
  Lumify: [["LUMIFY_KEY"]],
  FDB4: [["FDB4_KEY"]],
  FootyStats: [["FOOTYSTATS_KEY"]],
};

const LEGACY_FIELD_FOR_METRIC: Partial<Record<CanonicalMetricKey, Exclude<keyof PartialTeamStats, "cleanSheet">>> = {
  team_xG: "xg",
  team_xGA: "xga",
  goals_scored: "goals",
  goals_conceded: "goalsConceded",
  corner_average_per_game: "avgCornersPerGame",
  raw_corner_count: "corners",
};

function sameFixture(first: CanonicalFixtureIdentity, second: CanonicalFixtureIdentity): boolean {
  return first.canonical_competition_id === second.canonical_competition_id &&
    first.canonical_event_id === second.canonical_event_id &&
    first.canonical_home_team_id === second.canonical_home_team_id &&
    first.canonical_away_team_id === second.canonical_away_team_id;
}

function credentialsAvailable(sourceName: OracleProviderSourceName, context: SourceContext): boolean {
  const groups = REQUIRED_CREDENTIAL_GROUPS[sourceName] ?? [];
  return groups.every((group) => group.some((name) => context.env(name).trim().length > 0));
}

function availabilityContext(
  sourceName: OracleProviderSourceName,
  context: SourceContext,
): SourceContext {
  const requiredNames = new Set(
    (REQUIRED_CREDENTIAL_GROUPS[sourceName] ?? []).flatMap((group) => group),
  );
  return {
    ...context,
    // A placeholder is used only to ask the handler's no-network coverage gate
    // whether the source applies. It is never passed to `fetch` or the HTTP
    // boundary, and the real credential state is reported separately.
    env: (name) => context.env(name) || (requiredNames.has(name) ? "configured-for-eligibility-check" : ""),
  };
}

function providerSupportsMatch(
  provider: ProviderRegistration,
  match: MatchStatsQuery,
  context: SourceContext,
): boolean {
  try {
    return provider.handler.available(match, availabilityContext(provider.source_name, context));
  } catch {
    return false;
  }
}

function metricSupportsMatch(
  metric: CanonicalMetricKey,
  provider: ProviderRegistration,
  match: MatchStatsQuery,
): boolean {
  const legacyField = LEGACY_FIELD_FOR_METRIC[metric];
  if (!legacyField || !provider.handler.capabilities.includes(legacyField as StatField)) return false;
  if (metric === "raw_corner_count" && match.state === "pre") return false;
  if (metric === "corner_average_per_game" && (match.state === "in" || match.state === "post")) {
    return false;
  }
  return true;
}

function classifyHttpResult(result: Awaited<ReturnType<SourceContext["http"]>>): SourceFailureReason | undefined {
  switch (result.status) {
    case "ok":
      return undefined;
    case "timeout":
      return "timeout";
    case "not-found":
    case "empty":
      return "provider-no-data";
    case "rate-limited":
    case "server-error":
    case "http-error":
    case "network-error":
    case "invalid-json":
      // The provider answered or the network failed, so this is an attempted
      // source failure—not missing credentials and never a reason to evade a
      // 403/429. The orchestrator's circuit breaker bounds repeat attempts.
      return "environment-unreachable";
  }
}

function defaultMeasurementBasis(
  providerName: OracleProviderSourceName,
  match: MatchStatsQuery,
): MeasurementBasis {
  if (match.state === "pre") {
    return providerName === "TheSportsDB" ? "rolling_average" : "season_average";
  }
  return "match_observation";
}

function unitFor(metric: CanonicalMetricKey): "goals" | "corners" | "corners_per_game" {
  if (metric === "corner_average_per_game") return "corners_per_game";
  if (metric === "raw_corner_count") return "corners";
  return "goals";
}

function isBasisAllowed(metric: CanonicalMetricKey, basis: MeasurementBasis): boolean {
  if (metric === "corner_average_per_game") {
    return basis === "season_average" || basis === "rolling_average";
  }
  if (metric === "raw_corner_count") return basis === "match_observation";
  return true;
}

function providerOrder(priority?: readonly string[]): OracleProviderSourceName[] {
  const registered = REGISTERED_SOURCES;
  if (!priority?.length) return [...registered];
  const requested = priority.filter((name): name is OracleProviderSourceName =>
    registered.includes(name as OracleProviderSourceName),
  );
  return [...new Set([...requested, ...registered.filter((name) => !requested.includes(name))])];
}

function providerRegistrations(priority?: readonly string[]): ProviderRegistration[] {
  const ordered = providerOrder(priority);
  return ordered.flatMap((source_name, index) => {
    const handler = SOURCE_HANDLERS[source_name];
    if (!handler) return [];
    const profile = DEFAULT_PROVIDER_PROFILE[source_name];
    // Priority affects the compatibility merge order. Speed tiers also keep
    // the provider batches bounded while preserving the requested first wave.
    const speed_tier: SourceSpeedTier = index < 4 ? "fast" : index < 8 ? "standard" : "slow";
    return [{
      source_name,
      handler,
      speed_tier,
      reliability: profile.reliability,
    }];
  });
}

function createProviderAdapter(
  provider: ProviderRegistration,
  options: OracleSourceAdapterFactoryOptions,
): MockSourceAdapter {
  const context = options.context_for_source(provider.source_name);
  const hasCredentials = credentialsAvailable(provider.source_name, context);
  const appliesToMatch = providerSupportsMatch(provider, options.match, context);
  const supports = appliesToMatch
    ? CANONICAL_METRIC_KEYS.filter((metric) => metricSupportsMatch(metric, provider, options.match))
    : [];
  const timeoutMs = Math.min(
    options.timeout_ms?.[provider.source_name] ?? MAX_SOURCE_TIMEOUT_MS,
    MAX_SOURCE_TIMEOUT_MS,
  );

  return {
    source_name: provider.source_name,
    supports,
    speed_tier: provider.speed_tier,
    reliability: provider.reliability,
    credentials_available: hasCredentials,
    timeout_ms: timeoutMs,
    fetch: async ({ fixture, fields }, { signal }): Promise<MockSourceAdapterResponse> => {
      if (!sameFixture(fixture, options.fixture)) {
        return { kind: "failure", reason: "identity-mismatch" };
      }

      let httpFailure: SourceFailureReason | undefined;
      let explicitFailure: SourceFailureReason | undefined;
      let measurementBasis: MeasurementBasis | undefined;
      let lastHttpStatus: number | undefined;
      const noteHttpFailure = (reason: SourceFailureReason) => {
        const priority: Record<SourceFailureReason, number> = {
          "credential-unavailable": 0,
          "provider-no-data": 1,
          "identity-mismatch": 2,
          "environment-unreachable": 3,
          timeout: 4,
        };
        if (httpFailure === undefined || priority[reason] > priority[httpFailure]) {
          httpFailure = reason;
        }
      };
      const sourceContext: SourceContext = {
        http: async (url, requestOptions) => {
          const perRequestTimeout = Math.min(requestOptions?.timeoutMs ?? timeoutMs, timeoutMs);
          if (signal.aborted) {
            noteHttpFailure("timeout");
            return { status: "timeout", httpStatus: null };
          }
          try {
            const result = await context.http(url, {
              ...requestOptions,
              timeoutMs: perRequestTimeout,
              signal,
            });
            if (result.status !== "ok" && typeof result.httpStatus === "number" && Number.isInteger(result.httpStatus)) {
              lastHttpStatus = result.httpStatus;
            }
            const failure = classifyHttpResult(result);
            if (failure) noteHttpFailure(failure);
            return result;
          } catch {
            noteHttpFailure(signal.aborted ? "timeout" : "environment-unreachable");
            throw new Error("Provider HTTP boundary failed.");
          }
        },
        env: context.env,
        timeoutMs,
        now: context.now,
        log: context.log,
        reportRateLimit: (reason) => {
          noteHttpFailure("environment-unreachable");
          context.reportRateLimit?.(reason);
        },
        reportFailure: (reason) => {
          explicitFailure = reason;
          context.reportFailure?.(reason);
        },
        reportMeasurementBasis: (basis) => {
          measurementBasis = basis;
          context.reportMeasurementBasis?.(basis);
        },
      };
      const getFailure = (): SourceFailureReason | undefined => explicitFailure ?? httpFailure;

      let payload: Awaited<ReturnType<SourceHandler["fetch"]>>;
      try {
        payload = await provider.handler.fetch(options.match, sourceContext);
      } catch {
        return {
          kind: "failure",
          reason: getFailure() ?? "environment-unreachable",
          ...(lastHttpStatus !== undefined ? { http_status: lastHttpStatus } : {}),
        };
      }

      if (!payload) {
        return {
          kind: "failure",
          reason: getFailure() ?? "provider-no-data",
          ...(lastHttpStatus !== undefined ? { http_status: lastHttpStatus } : {}),
        };
      }

      const basis = measurementBasis ?? defaultMeasurementBasis(provider.source_name, options.match);
      try {
        options.on_payload?.({
          source_name: provider.source_name,
          payload: { home: { ...payload.home }, away: { ...payload.away } },
          measurement_basis: basis,
        });
      } catch {
        // Compatibility collectors are observational only; they may not turn
        // a successfully normalized provider result into an adapter failure.
      }

      const timestamp = new Date(options.now?.() ?? context.now()).toISOString();
      const asOfDate = timestamp.slice(0, 10);
      const observations: unknown[] = [];
      const fieldFailures: Partial<Record<CanonicalMetricKey, SourceFailureReason>> = {};

      for (const metric of fields) {
        if (!supports.includes(metric)) continue;
        const legacyField = LEGACY_FIELD_FOR_METRIC[metric];
        if (!legacyField || !isBasisAllowed(metric, basis)) continue;

        const beforeCount = observations.length;
        const orientedTeams = [
          { orientation: "home" as const, id: fixture.canonical_home_team_id, stats: payload.home },
          { orientation: "away" as const, id: fixture.canonical_away_team_id, stats: payload.away },
        ];
        for (const team of orientedTeams) {
          const value = team.stats[legacyField];
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
          observations.push({
            metric,
            value,
            unit: unitFor(metric),
            measurement_basis: basis,
            subject: {
              entity_type: "team",
              canonical_team_id: team.id,
              canonical_competition_id: fixture.canonical_competition_id,
              canonical_event_id: fixture.canonical_event_id,
              home_away_orientation: team.orientation,
            },
            provenance: {
              source_name: provider.source_name,
              timestamp,
              as_of_date: asOfDate,
              measurement_basis: basis,
              sample_size: null,
            },
          });
        }
        if (observations.length === beforeCount && getFailure()) {
          fieldFailures[metric] = getFailure();
        }
      }

      return {
        kind: "observations",
        observations,
        ...(Object.keys(fieldFailures).length > 0 ? { field_failures: fieldFailures } : {}),
      };
    },
  };
}

/** Build adapters for all registered providers for one canonical fixture. */
export function createOracleSourceAdapters(
  options: OracleSourceAdapterFactoryOptions,
): MockSourceAdapter[] {
  return providerRegistrations(options.priority).map((provider) =>
    createProviderAdapter(provider, options),
  );
}

/** Small helper for callers/tests that need to inspect the provider mappings. */
export function getOracleSourceMetrics(sourceName: OracleProviderSourceName): readonly CanonicalMetricKey[] {
  const handler = SOURCE_HANDLERS[sourceName];
  return handler
    ? CANONICAL_METRIC_KEYS.filter((metric) =>
        Boolean(LEGACY_FIELD_FOR_METRIC[metric]) &&
        handler.capabilities.includes(LEGACY_FIELD_FOR_METRIC[metric] as StatField),
      )
    : [];
}

export function getOracleSourceNames(): readonly OracleProviderSourceName[] {
  return REGISTERED_SOURCES;
}
