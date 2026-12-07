/**
 * Phase 3 bridge from the existing, fail-soft source normalisers into the
 * strict Universal Ask adapter contract. Adapters are fixture-scoped: callers
 * provide the already-resolved legacy query that corresponds to the canonical
 * fixture, and the bridge refuses reuse for a different fixture identity.
 *
 * All provider I/O still goes through the injected SourceContext.http boundary;
 * no adapter performs a direct fetch or bypasses provider access controls.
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
import { apiFootballSource } from "./sources/apiFootball";
import type { SourceContext, SourceHandler } from "./sources/context";
import { thesportsdbSource } from "./sources/thesportsdb";
import { understatSource } from "./sources/understat";
import type { MatchStatsQuery, PartialTeamStats, StatField } from "./types";

export type OracleProviderSourceName = "API-Football" | "Understat" | "TheSportsDB";

export interface OracleSourceAdapterFactoryOptions {
  /** Canonical identity this pre-resolved legacy match is allowed to serve. */
  fixture: CanonicalFixtureIdentity;
  /** Existing provider query, resolved from this fixture by the caller. */
  match: MatchStatsQuery;
  /** Build the source's existing injected HTTP/env/log context. */
  context_for_source: (source_name: OracleProviderSourceName) => SourceContext;
  /** Injectable clock for deterministic provenance in tests. */
  now?: () => number;
  /** Per-provider request budget; every value is capped at the 3000 ms ceiling. */
  timeout_ms?: Partial<Record<OracleProviderSourceName, number>>;
}

interface ProviderRegistration {
  source_name: OracleProviderSourceName;
  handler: SourceHandler;
  speed_tier: SourceSpeedTier;
  reliability: number;
}

const PROVIDERS: readonly ProviderRegistration[] = [
  { source_name: "API-Football", handler: apiFootballSource, speed_tier: "fast", reliability: 0.9 },
  { source_name: "Understat", handler: understatSource, speed_tier: "standard", reliability: 0.78 },
  { source_name: "TheSportsDB", handler: thesportsdbSource, speed_tier: "slow", reliability: 0.62 },
];

type LegacyNumericField = Exclude<keyof PartialTeamStats, "cleanSheet">;

const LEGACY_FIELD_FOR_METRIC: Partial<Record<CanonicalMetricKey, LegacyNumericField>> = {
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

function isApiFootballCredentialAvailable(context: SourceContext): boolean {
  return Boolean(context.env("API_FOOTBALL_KEY") || context.env("FOOTBALL_API_KEY"));
}

function providerSupportsMatch(
  provider: ProviderRegistration,
  match: MatchStatsQuery,
  context: SourceContext,
): boolean {
  if (provider.source_name === "Understat") return provider.handler.available(match, context);
  // API-Football's only availability gate is credentials; leave its fields in
  // `supports` so the orchestrator can report credential-unavailable ineligible
  // attempts without issuing a request. TheSportsDB has its documented free key.
  return true;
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
      // 403/429. The exact HTTP outcome remains available through the source log.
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

function createProviderAdapter(
  provider: ProviderRegistration,
  options: OracleSourceAdapterFactoryOptions,
): MockSourceAdapter {
  const context = options.context_for_source(provider.source_name);
  const apiCredentialsAvailable = provider.source_name !== "API-Football" ||
    isApiFootballCredentialAvailable(context);
  const supports = providerSupportsMatch(provider, options.match, context)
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
    credentials_available: apiCredentialsAvailable,
    timeout_ms: timeoutMs,
    fetch: async ({ fixture, fields }, { signal }): Promise<MockSourceAdapterResponse> => {
      if (!sameFixture(fixture, options.fixture)) {
        return { kind: "failure", reason: "identity-mismatch" };
      }

      let httpFailure: SourceFailureReason | undefined;
      let explicitFailure: SourceFailureReason | undefined;
      let measurementBasis: MeasurementBasis | undefined;
      const noteHttpFailure = (reason: SourceFailureReason) => {
        const priority: Record<SourceFailureReason, number> = {
          "credential-unavailable": 0,
          "provider-no-data": 1,
          "identity-mismatch": 2,
          "environment-unreachable": 3,
          timeout: 4,
        };
        // Preserve the strongest observed failure across a multi-request
        // handler. Explicit source identity reports take precedence in
        // getFailure() below.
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
            const failure = classifyHttpResult(result);
            if (failure) noteHttpFailure(failure);
            return result;
          } catch (error) {
            noteHttpFailure(signal.aborted ? "timeout" : "environment-unreachable");
            throw error;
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
        return { kind: "failure", reason: getFailure() ?? "environment-unreachable" };
      }

      if (!payload) {
        return { kind: "failure", reason: getFailure() ?? "provider-no-data" };
      }

      const basis = measurementBasis ?? defaultMeasurementBasis(provider.source_name, options.match);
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

/**
 * Build the three existing real-provider adapters for one canonical fixture.
 * The caller is responsible for resolving the canonical fixture to its
 * existing MatchStatsQuery using its approved fixture/identity mapping.
 */
export function createOracleSourceAdapters(
  options: OracleSourceAdapterFactoryOptions,
): MockSourceAdapter[] {
  return PROVIDERS.map((provider) => createProviderAdapter(provider, options));
}

/** Small helper for callers/tests that need to inspect the provider mappings. */
export function getOracleSourceMetrics(sourceName: OracleProviderSourceName): readonly CanonicalMetricKey[] {
  const provider = PROVIDERS.find(({ source_name }) => source_name === sourceName);
  return provider
    ? CANONICAL_METRIC_KEYS.filter((metric) =>
        Boolean(LEGACY_FIELD_FOR_METRIC[metric]) &&
        provider.handler.capabilities.includes(LEGACY_FIELD_FOR_METRIC[metric] as StatField),
      )
    : [];
}
