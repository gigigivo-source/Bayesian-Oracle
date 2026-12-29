/**
 * Canonical multi-feed source-handler registry.
 *
 * `SOURCE_HANDLERS` remains the match-stat normalizer map consumed by
 * StatsAggregator. This broader registry puts every audited inventory source
 * behind one typed, feed-aware handler contract without coercing odds,
 * fixtures, standings, ratings, or datasets into TeamStats.
 *
 * Native match-stat handlers delegate to their existing normalizers. Other
 * sources can be connected through an operator-managed normalized JSON
 * endpoint (`ORACLE_SOURCE_<ID>_URL`, with an optional matching `_TOKEN`). No
 * request is made while that endpoint is unset. The endpoint contract is
 * intentionally source/feed tagged so an adapter cannot silently answer a
 * different feed.
 */

import { fetchWithTimeout } from "../http";
import {
  CANONICAL_METRIC_KEYS,
  SOURCE_FAILURE_REASONS,
  type CanonicalMetricKey,
  type SourceFailureReason,
} from "../oracleContract";
import { MAX_SOURCE_TIMEOUT_MS, type MockSourceAdapter, type MockSourceAdapterResponse } from "../oracleOrchestrator";
import { getOracleSourceCatalog, ORACLE_SOURCE_CATALOG } from "../oracleSourceCatalog";
import type { OracleDataFeed, OracleSourceDefinition } from "../oracleSourceCatalog";
import { SOURCE_HANDLERS } from "./index";
import { NATIVE_FEED_HANDLERS } from "./nativeFeeds";
import type { SourceContext } from "./context";
import type { MatchStatsQuery, SourcePayload } from "../types";

export type OracleCanonicalSourceId = (typeof ORACLE_SOURCE_CATALOG)[number]["id"];

export type OracleSourceHandlerStatus =
  | "native-handler"
  | "configured-endpoint"
  | "endpoint-unconfigured"
  | "not-applicable";

export interface OracleCanonicalSourceRequest {
  feed: OracleDataFeed;
  /** Required for direct canonical-match-stats handlers. */
  match?: MatchStatsQuery;
  /** Required with `match` for direct canonical-match-stats handlers. */
  context?: SourceContext;
  /** Feed-specific parameters forwarded only to a configured operator endpoint. */
  query?: Readonly<Record<string, string | number | boolean | null>>;
}

export type OracleCanonicalSourceResult =
  | { status: "ok"; source_id: string; feed: OracleDataFeed; data: unknown; http_status?: number }
  | { status: "no-data"; source_id: string; feed: OracleDataFeed }
  | { status: "not-configured"; source_id: string; feed: OracleDataFeed; required_env: string }
  | { status: "not-applicable"; source_id: string; feed: OracleDataFeed; reason: string }
  | { status: "invalid-request"; source_id: string; feed: OracleDataFeed; reason: string }
  | { status: "upstream-error"; source_id: string; feed: OracleDataFeed; reason: string; http_status?: number };

export interface OracleCanonicalSourceHandler {
  readonly source_id: OracleCanonicalSourceId;
  readonly name: string;
  readonly feeds: readonly OracleDataFeed[];
  readonly integration_status: OracleSourceDefinition["integration_status"];
  readonly kind: "native-match-stats" | "native-feed" | "configured-feed" | "conditional-adapter" | "out-of-domain";
  readonly endpoint_env: string | null;
  status(): OracleSourceHandlerStatus;
  fetch(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult>;
}

function envToken(sourceId: string): string {
  return sourceId.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toUpperCase();
}

function endpointEnvFor(definition: OracleSourceDefinition): string {
  return `ORACLE_SOURCE_${envToken(definition.id)}_URL`;
}

function tokenEnvFor(definition: OracleSourceDefinition): string {
  return `ORACLE_SOURCE_${envToken(definition.id)}_TOKEN`;
}

function errorForHttp(status: string): string {
  switch (status) {
    case "timeout": return "source endpoint timed out";
    case "rate-limited": return "source endpoint rate-limited the request";
    case "not-found": return "source endpoint returned no matching resource";
    case "server-error": return "source endpoint returned a server error";
    case "http-error": return "source endpoint rejected the request";
    case "network-error": return "source endpoint could not be reached";
    case "invalid-json": return "source endpoint returned invalid JSON";
    case "empty": return "source endpoint returned an empty response";
    default: return "source endpoint failed";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeHandler(definition: OracleSourceDefinition): OracleCanonicalSourceHandler {
  const directStatsHandler = definition.canonical_source_name
    ? SOURCE_HANDLERS[definition.canonical_source_name]
    : undefined;
  const nativeFeedHandler = NATIVE_FEED_HANDLERS[definition.id];
  const conditionalEnv = definition.canonical_adapter_env_groups?.[0]?.[0] ?? null;
  const endpointEnv = endpointEnvFor(definition);
  const configEnv = definition.canonical_adapter_source_name ? conditionalEnv : endpointEnv;
  const kind: OracleCanonicalSourceHandler["kind"] = definition.integration_status === "out-of-domain"
    ? "out-of-domain"
    : directStatsHandler
      ? "native-match-stats"
      : nativeFeedHandler
        ? "native-feed"
        : definition.canonical_adapter_source_name
        ? "conditional-adapter"
        : "configured-feed";

  const handler: OracleCanonicalSourceHandler = {
    source_id: definition.id as OracleCanonicalSourceId,
    name: definition.name,
    feeds: [...definition.feeds],
    integration_status: definition.integration_status,
    kind,
    endpoint_env: kind === "configured-feed" ? endpointEnv : null,
    status: () => {
      if (kind === "out-of-domain") return "not-applicable";
      if (kind === "native-match-stats" || kind === "native-feed") return "native-handler";
      return (process.env[configEnv ?? ""] ?? "").trim()
        ? "configured-endpoint"
        : "endpoint-unconfigured";
    },
    fetch: async (request) => {
      const { feed } = request;
      if (!definition.feeds.includes(feed)) {
        return {
          status: "not-applicable",
          source_id: definition.id,
          feed,
          reason: "the source is not assigned to this feed",
        };
      }

      if (kind === "out-of-domain") {
        return {
          status: "not-applicable",
          source_id: definition.id,
          feed,
          reason: "source is outside the football data domain",
        };
      }

      if (directStatsHandler && feed === "canonical-match-stats") {
        if (!request.match || !request.context) {
          return {
            status: "invalid-request",
            source_id: definition.id,
            feed,
            reason: "direct match-stat handlers require both a fixture query and source context",
          };
        }
        try {
          if (!directStatsHandler.available(request.match, request.context)) {
            return {
              status: "not-applicable",
              source_id: definition.id,
              feed,
              reason: "the handler's key, match-state, league, or identifier gate did not pass",
            };
          }
          const data = await directStatsHandler.fetch(request.match, request.context);
          return data
            ? { status: "ok", source_id: definition.id, feed, data: data as SourcePayload }
            : { status: "no-data", source_id: definition.id, feed };
        } catch {
          return {
            status: "upstream-error",
            source_id: definition.id,
            feed,
            reason: "native source handler failed",
          };
        }
      }

      if (nativeFeedHandler) {
        try {
          return await nativeFeedHandler(request);
        } catch {
          return {
            status: "upstream-error",
            source_id: definition.id,
            feed,
            reason: "native feed handler failed",
          };
        }
      }

      if (directStatsHandler) {
        return {
          status: "not-applicable",
          source_id: definition.id,
          feed,
          reason: "the native handler has no implementation for this non-stat feed",
        };
      }

      if (definition.canonical_adapter_source_name) {
        return {
          status: "not-applicable",
          source_id: definition.id,
          feed,
          reason: "conditional canonical adapters run through the Oracle stats orchestrator",
        };
      }

      const endpoint = (process.env[endpointEnv] ?? "").trim();
      if (!endpoint) {
        return {
          status: "not-configured",
          source_id: definition.id,
          feed,
          required_env: endpointEnv,
        };
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(endpoint);
      } catch {
        return {
          status: "invalid-request",
          source_id: definition.id,
          feed,
          reason: `invalid endpoint configuration in ${endpointEnv}`,
        };
      }
      if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) {
        return {
          status: "invalid-request",
          source_id: definition.id,
          feed,
          reason: "configured source endpoints must use HTTPS and must not embed credentials in the URL",
        };
      }

      const token = (process.env[tokenEnvFor(definition)] ?? "").trim();
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        timeoutMs: MAX_SOURCE_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          source_id: definition.id,
          feed,
          ...(request.match ? { match: request.match } : {}),
          ...(request.query ? { query: request.query } : {}),
        }),
      });
      if (response.status !== "ok") {
        return {
          status: response.status === "empty" ? "no-data" : "upstream-error",
          source_id: definition.id,
          feed,
          ...(response.status === "empty" ? {} : { reason: errorForHttp(response.status) }),
          ...(response.httpStatus !== null ? { http_status: response.httpStatus } : {}),
        } as OracleCanonicalSourceResult;
      }
      if (!isRecord(response.data) || response.data.source_id !== definition.id ||
        response.data.feed !== feed || !Object.hasOwn(response.data, "data")) {
        return {
          status: "upstream-error",
          source_id: definition.id,
          feed,
          reason: "source endpoint response must echo the requested source_id and feed and include data",
          http_status: response.httpStatus,
        };
      }
      return {
        status: "ok",
        source_id: definition.id,
        feed,
        data: response.data.data,
        http_status: response.httpStatus,
      };
    },
  };

  return handler;
}

const sourceHandlers = ORACLE_SOURCE_CATALOG.map(makeHandler);
export const ORACLE_CANONICAL_SOURCE_HANDLERS: Readonly<Record<OracleCanonicalSourceId, OracleCanonicalSourceHandler>> =
  Object.fromEntries(sourceHandlers.map((handler) => [handler.source_id, handler])) as
    Record<OracleCanonicalSourceId, OracleCanonicalSourceHandler>;

/** Resolve the canonical handler for an inventory ID; unknown IDs have no handler. */
export function getOracleCanonicalSourceHandler(sourceId: string): OracleCanonicalSourceHandler | undefined {
  return Object.hasOwn(ORACLE_CANONICAL_SOURCE_HANDLERS, sourceId)
    ? ORACLE_CANONICAL_SOURCE_HANDLERS[sourceId as OracleCanonicalSourceId]
    : undefined;
}

/** Live, secret-free handler status for registry/diagnostics responses. */
export function getOracleCanonicalSourceHandlerStatuses(): Array<{
  source_id: OracleCanonicalSourceId;
  kind: OracleCanonicalSourceHandler["kind"];
  status: OracleSourceHandlerStatus;
}> {
  return getOracleSourceCatalog().map((source) => {
    const handler = ORACLE_CANONICAL_SOURCE_HANDLERS[source.id as OracleCanonicalSourceId];
    return {
      source_id: handler.source_id,
      kind: handler.kind,
      status: handler.status(),
    };
  });
}

const TEAM_CANONICAL_METRICS = CANONICAL_METRIC_KEYS.filter((metric) => metric !== "player_xG");

function configuredMetricsFor(sourceId: string): CanonicalMetricKey[] {
  const raw = process.env[`ORACLE_SOURCE_${envToken(sourceId)}_METRICS`] ?? "";
  const requested = new Set(raw.split(",").map((value) => value.trim()).filter(Boolean));
  return TEAM_CANONICAL_METRICS.filter((metric) => requested.has(metric));
}

function validFailureReason(value: unknown): value is SourceFailureReason {
  return (SOURCE_FAILURE_REASONS as readonly unknown[]).includes(value);
}

function sourceTaggedObservations(sourceId: string, value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!isRecord(candidate) || !isRecord(candidate.provenance)) return [];
    const { fetch_method: fetchMethod, ...provenance } = candidate.provenance;
    return [{
      ...candidate,
      provenance: {
        ...provenance,
        source_name: sourceId,
        ...(fetchMethod === "python_scraper" || fetchMethod === "local_dataset"
          ? { fetch_method: fetchMethod }
          : {}),
      },
    }];
  });
}

function adapterFailureForHttp(status: string): SourceFailureReason {
  if (status === "timeout") return "timeout";
  if (status === "not-found" || status === "empty") return "provider-no-data";
  return "environment-unreachable";
}

/**
 * Optional normalized sidecar adapters for every non-native source assigned to
 * canonical match stats. `..._METRICS` is an explicit operator declaration of
 * capabilities; endpoints are never assumed to provide all metrics.
 */
export function createConfiguredOracleCanonicalStatsAdapters(
  match: MatchStatsQuery,
): MockSourceAdapter[] {
  return ORACLE_SOURCE_CATALOG.flatMap((definition) => {
    if (!definition.feeds.includes("canonical-match-stats") ||
      definition.canonical_source_name ||
      definition.canonical_adapter_source_name ||
      definition.canonical_via_source_name ||
      definition.integration_status === "out-of-domain") return [];

    const endpointEnv = endpointEnvFor(definition);
    const endpoint = (process.env[endpointEnv] ?? "").trim();
    const supports = configuredMetricsFor(definition.id);
    if (!endpoint || supports.length === 0) return [];

    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      return [];
    }
    if (parsedEndpoint.protocol !== "https:" || parsedEndpoint.username || parsedEndpoint.password) return [];

    const token = (process.env[tokenEnvFor(definition)] ?? "").trim();
    const fixtureContext = { ...match };
    const adapter: MockSourceAdapter = {
      source_name: definition.id,
      supports,
      speed_tier: "slow",
      reliability: 0.5,
      credentials_available: true,
      timeout_ms: MAX_SOURCE_TIMEOUT_MS,
      fetch_method: "rest_api",
      fetch: async ({ fixture, fields }, { signal }): Promise<MockSourceAdapterResponse> => {
        const response = await fetchWithTimeout(endpoint, {
          method: "POST",
          timeoutMs: MAX_SOURCE_TIMEOUT_MS,
          signal,
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            source_id: definition.id,
            feed: "canonical-match-stats",
            match: fixtureContext,
            fixture,
            fields,
          }),
        });
        if (response.status !== "ok") {
          return {
            kind: "failure",
            reason: adapterFailureForHttp(response.status),
            ...(response.httpStatus !== null ? { http_status: response.httpStatus } : {}),
          };
        }
        if (!isRecord(response.data) || response.data.source_id !== definition.id ||
          response.data.feed !== "canonical-match-stats" || !isRecord(response.data.data) ||
          response.data.data.kind !== "observations" || !Array.isArray(response.data.data.observations)) {
          return { kind: "failure", reason: "environment-unreachable", http_status: response.httpStatus };
        }

        const fieldFailures: Partial<Record<CanonicalMetricKey, SourceFailureReason>> = {};
        if (isRecord(response.data.data.field_failures)) {
          for (const [metric, reason] of Object.entries(response.data.data.field_failures)) {
            if ((CANONICAL_METRIC_KEYS as readonly string[]).includes(metric) && validFailureReason(reason)) {
              fieldFailures[metric as CanonicalMetricKey] = reason;
            }
          }
        }
        return {
          kind: "observations",
          observations: sourceTaggedObservations(definition.id, response.data.data.observations),
          ...(Object.keys(fieldFailures).length > 0 ? { field_failures: fieldFailures } : {}),
          http_status: response.httpStatus,
        };
      },
    };
    return [adapter];
  });
}
