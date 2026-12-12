// Oracle-wide source registry. This is metadata-only: it does not probe
// upstreams, consume provider quotas, or imply every catalog item is live.

import { REGISTERED_SOURCES, SOURCE_CAPABILITIES, STAT_SOURCES } from "@/lib/data/sources";
import { getOracleSourceCatalog, ORACLE_DATA_FEEDS } from "@/lib/data/oracleSourceCatalog";
import { getOracleCanonicalSourceHandlerStatuses } from "@/lib/data/sources/canonical";

export const dynamic = "force-dynamic";

export async function GET() {
  const sources = getOracleSourceCatalog();
  const byFeed = Object.fromEntries(ORACLE_DATA_FEEDS.map((feed) => [
    feed,
    sources.filter((source) => source.feeds.includes(feed)).map((source) => source.id),
  ]));
  const handlers = getOracleCanonicalSourceHandlerStatuses();

  return Response.json({
    generatedAt: new Date().toISOString(),
    scope: "Oracle canonical multi-feed handler registry; match statistics remain a typed subset, separate from the multi-mode fetcher list in src/lib/engine/oracle.ts.",
    sourceCount: sources.length,
    canonicalStats: {
      registeredSources: REGISTERED_SOURCES,
      capabilities: SOURCE_CAPABILITIES,
      statSources: STAT_SOURCES,
    },
    counts: {
      canonicalHandlers: sources.filter((source) => source.canonical_stats.state === "handler-registered").length,
      configuredCanonicalAdapters: sources.filter((source) => source.canonical_stats.state === "configured-adapter").length,
      indirectCanonicalIntegrations: sources.filter((source) => source.canonical_stats.state === "indirectly-integrated").length,
      optionalCanonicalAdapters: sources.filter((source) => source.canonical_stats.state === "optional-adapter-unconfigured").length,
      adjacentIntegrations: sources.filter((source) => source.integration_status === "adjacent-integration").length,
      optionalUnwiredModules: sources.filter((source) => source.integration_status === "optional-module-unwired").length,
      catalogOnly: sources.filter((source) => source.integration_status === "catalog-only").length,
      outOfDomain: sources.filter((source) => source.integration_status === "out-of-domain").length,
      canonicalDataSourceHandlers: handlers.length,
      nativeMatchStatHandlers: handlers.filter((handler) => handler.kind === "native-match-stats").length,
      configuredFeedHandlers: handlers.filter((handler) => handler.status === "configured-endpoint").length,
      unconfiguredFeedHandlers: handlers.filter((handler) => handler.status === "endpoint-unconfigured").length,
    },
    byFeed,
    handlers,
    sources,
  }, { headers: { "cache-control": "no-store" } });
}
