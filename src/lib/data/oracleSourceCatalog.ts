// Oracle-wide source catalog.
//
// This catalog is intentionally broader than SOURCE_HANDLERS: football data
// products also provide fixtures, odds, standings, historical results, ratings,
// scouting data, or dataset tooling. Only entries with a canonical handler (or
// a configured adapter) are attempted by the canonical match-stats service.
// A catalog entry is not a claim that a provider was contacted or that it has
// usable coverage for a given fixture.

import { REGISTERED_SOURCES, SOURCE_HANDLERS } from "./sources";
import { STRIKER_API_KEY_ENV_ALIASES } from "./sources/strikerApi";
import { CANONICAL_METRIC_KEYS, type CanonicalMetricKey } from "./oracleContract";
import type { StatField, StatSourceName } from "./types";

export const ORACLE_DATA_FEEDS = [
  "canonical-match-stats",
  "fixture-discovery",
  "match-context",
  "market-odds",
  "standings",
  "historical-results",
  "team-ratings",
  "player-scouting",
  "research-datasets",
  "dataset-tooling",
  "media-embeds",
] as const;

export type OracleDataFeed = (typeof ORACLE_DATA_FEEDS)[number];
export type OracleSourceKind = "provider" | "dataset" | "library" | "mcp-tool" | "media" | "other";
export type OracleSourceIntegrationStatus =
  | "canonical-handler"
  | "conditional-canonical-adapter"
  | "adjacent-integration"
  | "optional-module-unwired"
  | "catalog-only"
  | "out-of-domain";

export interface OracleSourceDefinition {
  id: string;
  name: string;
  aliases?: readonly string[];
  kind: OracleSourceKind;
  /** Feeds this source belongs to or could serve; integration_status says whether it is wired. */
  feeds: readonly OracleDataFeed[];
  integration_status: OracleSourceIntegrationStatus;
  /** Set only when SOURCE_HANDLERS has a direct, canonical SourceHandler. */
  canonical_source_name?: StatSourceName;
  /** Upstream data is consumed through this canonical handler, without its own source attribution. */
  canonical_via_source_name?: StatSourceName;
  /** Runtime name used by a configured Oracle adapter outside SOURCE_HANDLERS. */
  canonical_adapter_source_name?: string;
  /** Optional source-specific endpoint/key requirements; groups are AND, names within a group are OR. */
  required_env_groups?: readonly (readonly string[])[];
  /** Endpoint required before this optional adapter is created by Oracle stats orchestration. */
  canonical_adapter_env_groups?: readonly (readonly string[])[];
  code_refs: readonly string[];
  notes: string;
}

export type OracleCanonicalRegistryState =
  | "handler-registered"
  | "configured-adapter"
  | "optional-adapter-unconfigured"
  | "indirectly-integrated"
  | "not-integrated"
  | "not-applicable";

export interface OracleSourceCatalogEntry extends OracleSourceDefinition {
  canonical_stats: {
    state: OracleCanonicalRegistryState;
    registered: boolean;
    source_name: string | null;
    via_source_name: StatSourceName | null;
    /** Declared normalizer capabilities; empty when no handler/adapter is associated. */
    capabilities: StatField[];
  };
  configuration: {
    required_env_groups: string[][];
    configured: boolean | null;
    adapter_env_groups: string[][];
    adapter_configured: boolean | null;
  };
}

const canonical = (
  id: string,
  name: string,
  sourceName: StatSourceName,
  feeds: readonly OracleDataFeed[],
  codeRef: string | readonly string[],
  notes: string,
  requiredEnvGroups: readonly (readonly string[])[] = [],
): OracleSourceDefinition => ({
  id,
  name,
  kind: "provider",
  feeds: [...new Set(["canonical-match-stats" as const, ...feeds])],
  integration_status: "canonical-handler",
  canonical_source_name: sourceName,
  required_env_groups: requiredEnvGroups,
  code_refs: typeof codeRef === "string" ? [codeRef] : [...codeRef],
  notes,
});

const nativeFeed = (
  id: string,
  name: string,
  feeds: readonly OracleDataFeed[],
  codeRef: string,
  notes: string,
): OracleSourceDefinition => ({
  id,
  name,
  kind: "provider",
  feeds,
  integration_status: "canonical-handler",
  code_refs: [codeRef],
  notes,
});

const adjacent = (
  id: string,
  name: string,
  kind: OracleSourceKind,
  feeds: readonly OracleDataFeed[],
  codeRefs: readonly string[],
  notes: string,
  requiredEnvGroups: readonly (readonly string[])[] = [],
  aliases: readonly string[] = [],
): OracleSourceDefinition => ({
  id,
  name,
  ...(aliases.length ? { aliases } : {}),
  kind,
  feeds,
  integration_status: "adjacent-integration",
  required_env_groups: requiredEnvGroups,
  code_refs: codeRefs,
  notes,
});

const catalogOnly = (
  id: string,
  name: string,
  kind: OracleSourceKind,
  feeds: readonly OracleDataFeed[],
  notes: string,
  aliases: readonly string[] = [],
): OracleSourceDefinition => ({
  id,
  name,
  ...(aliases.length ? { aliases } : {}),
  kind,
  feeds,
  integration_status: "catalog-only",
  code_refs: [],
  notes,
});

/**
 * Sources from the consolidated football inventory. Do not add a normalizer
 * capability here just because a product advertises it: capabilities below
 * are copied only from actual registered handlers.
 */
export const ORACLE_SOURCE_CATALOG: readonly OracleSourceDefinition[] = [
  canonical("sportscore", "SportScore", "SportScore", [], "src/lib/data/sources/sportscore.ts",
    "Canonical REST stats handler. This is separate from the SportScore MCP wrapper, which is not wired.",),
  canonical("api-football", "API-Football", "API-Football", [], "src/lib/data/sources/apiFootball.ts",
    "Native RapidAPI fixture and match-stat integration; its separately exposed odds endpoint is not part of the approved odds-source set.", [["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"]]),
  canonical("bzzoiro", "Bzzoiro Sports Data", "Bzzoiro", ["market-odds"], "src/lib/data/sources/bzzoiro.ts",
    "Native event and pre-match rolling xG/xGA normalizer plus optional consensus-odds feed. Existing VA, V4, and First-5 paths remain active; free-key odds are attributed as consensus, not a bookmaker.", [["BZOOIRO_KEY"]]),
  canonical("espn", "ESPN", "ESPN", ["fixture-discovery", "match-context", "market-odds"],
    ["src/lib/data/sources/espn.ts", "src/lib/data/sources/nativeFeeds.ts"],
    "Canonical ESPN-native boxscores and pre-match rolling goal averages; its public pickcenter prices are not executable bookmaker quotes."),
  canonical("statsbomb-open-data", "StatsBomb Open Data", "StatsBomb", ["historical-results", "research-datasets"], "src/lib/data/sources/statsbomb.ts",
    "Canonical handler for completed supported domestic matches. This does not imply the separate named women's/Euro 2025 or HuggingFace datasets are connected."),
  canonical("datafc", "datafc", "datafc", [], "src/lib/data/sources/datafc.ts",
    "Canonical handler for an operator-owned JSON sidecar; it does not install or call a third-party Python package.", [["DATAFCC_ENDPOINT"]]),
  canonical("worldcup2026", "worldcup2026", "worldcup2026", ["historical-results"], "src/lib/data/sources/worldcup2026.ts",
    "Canonical completed-match score supplement for supported World Cup slugs; not the separate FIFA master/PMSR datasets."),
  {
    id: "fbref",
    name: "FBref",
    kind: "provider",
    feeds: ["historical-results"],
    integration_status: "optional-module-unwired",
    code_refs: ["src/lib/data/sources/fbref.ts"],
    notes: "The normalizer is retained for reference/tests but is deregistered from canonical match-stat fetching; no FBref stats or health probe is run.",
  },
  adjacent("the-sportsdb", "TheSportsDB REST", "provider",
    ["fixture-discovery", "match-context", "media-embeds"],
    [
      "src/lib/engine/oracle.ts",
      "src/app/api/fixtures/core.ts",
      "src/lib/engine/dataMesh.ts",
      "src/lib/crests.ts",
    ],
    "Canonical match-stat fetching is disabled. Separate legacy fixture, team-profile, and crest integrations remain active; the stats/connectivity health probes are removed."),
  canonical("understat", "Understat", "Understat", ["historical-results"], "src/lib/data/sources/understat.ts",
    "Canonical Big-Five xG handler; pre-match values use completed rows strictly before kickoff."),
  canonical("openligadb", "OpenLigaDB", "OpenLigaDB", ["fixture-discovery", "historical-results"], "src/lib/data/sources/openligadb.ts",
    "Canonical score-focused German-league handler."),
  canonical("highlightly", "Highlightly", "Highlightly", [], "src/lib/data/sources/highlightly.ts",
    "Canonical keyed match/statistics handler; resolves provider-native match IDs.", [["HIGHLIGHTLY_KEY"]]),
  canonical("strikerapi", "StrikerAPI", "StrikerAPI", [], "src/lib/data/sources/strikerApi.ts",
    "Native keyed match-stat handler; accepts STRIKER_API_KEY and the adapter's local environment aliases, whose provider-side naming has not been independently verified. It resolves a unique provider-native game ID before fetching xG/boxscore fields; odds in the provider response are intentionally excluded.", [STRIKER_API_KEY_ENV_ALIASES]),
  canonical("pitchapi", "PitchAPI", "PitchAPI", [], "src/lib/data/sources/pitchApi.ts",
    "Native keyed match-stat handler. It resolves a unique UTC-date fixture and validates the provider match ID, ordered team names, and full-match stats before contributing fields.", [["PITCH_API_KEY"]]),
  canonical("github-datasets", "GitHubDatasets", "GitHubDatasets", ["historical-results", "research-datasets"], "src/lib/data/sources/githubDatasets.ts",
    "Canonical historical fallback for published Big-Five seasons. It uses limited schochastics/football-data season files, not the separate 1.2M-match Parquet dataset; optional GITHUB_TOKEN raises the GitHub API rate limit."),

  {
    id: "python-soccerdata",
    name: "Python soccerdata adapter",
    aliases: ["soccerdata"],
    kind: "library",
    feeds: ["canonical-match-stats"],
    integration_status: "conditional-canonical-adapter",
    canonical_adapter_source_name: "soccerdata",
    canonical_adapter_env_groups: [["SOCCERDATA_BYPASS_URL"]],
    code_refs: ["src/lib/data/pythonScraperAdapters.ts", "scripts/bypass_soccerdata.py"],
    notes: "Oracle canonical-stat fallback when the configured authorized JSON sidecar is present; it is not a bundled direct scrape of every soccerdata provider.",
  },
  {
    id: "python-qiuxiaoce",
    name: "Python qiuxiaoce adapter",
    aliases: ["qiuxiaoce"],
    kind: "library",
    feeds: ["canonical-match-stats"],
    integration_status: "conditional-canonical-adapter",
    canonical_adapter_source_name: "qiuxiaoce",
    canonical_adapter_env_groups: [["QIUXIAOCE_BYPASS_URL"]],
    code_refs: ["src/lib/data/pythonScraperAdapters.ts", "scripts/bypass_qiuxiaoce.py"],
    notes: "Oracle canonical-stat fallback when the configured authorized JSON sidecar is present; no endpoint is contacted while unconfigured.",
  },

  canonical("football-data-org", "Football-Data.org", "Football-Data.org", ["standings", "historical-results"], "src/lib/data/sources/footballDataOrg.ts",
    "Free-tier native match-result handler; it contributes verified goals only, not xG, xGA, shots, or boxscore fields.", [["FOOTBALL_DATA_KEY"]]),
  adjacent("openfootball", "OpenFootball", "dataset", ["fixture-discovery", "historical-results"],
    ["src/lib/espn.ts", "src/lib/data/historical.ts"],
    "Fixture/history source used by its existing fixture and historical loaders; not a general canonical match-stat normalizer."),
  adjacent("football-data-co-uk", "football-data.co.uk", "dataset", ["historical-results", "research-datasets"],
    ["src/lib/football-data-fixtures.ts", "src/lib/backtest/historicalFetcher.ts", "src/lib/backtest/historicalArchive.ts"],
    "No production provider request: the checked-in archive is attributed research material used only by explicit local backtest tools; the fixture parser is offline and ignores prices."),
  adjacent("engsoccerdata", "engsoccerdata", "dataset", ["historical-results", "team-ratings"],
    ["src/lib/data/elo.ts", "src/app/api/correct-score/core.ts"],
    "Historical English results supplement Elo history; Elo remains a separate team-strength prior, not match-stat evidence."),
  {
    id: "schochastics-football-data",
    name: "schochastics/football-data",
    kind: "dataset",
    feeds: ["canonical-match-stats", "historical-results"],
    integration_status: "adjacent-integration",
    canonical_via_source_name: "GitHubDatasets",
    code_refs: ["src/lib/data/sources/githubDatasets.ts"],
    notes: "Consumed indirectly by GitHubDatasets for limited season score/card history; actual attribution remains GitHubDatasets, not this upstream label. Not the separately named 1.2M-match Parquet dataset.",
  },
  nativeFeed("the-odds-api", "The Odds API", ["market-odds"], "src/lib/va/realOddsFetcher.ts",
    "Approved free-tier h2h/totals source with quota-aware league caching; market quotes remain separate from TeamStats."),
  nativeFeed("open-meteo", "Open-Meteo", ["match-context"], "src/lib/data/sources/nativeFeeds.ts",
    "Native free weather handler; requires trusted venue coordinates and returns forecast/archive context, never fabricated match statistics."),
  nativeFeed("fpl-api", "Fantasy Premier League API", ["match-context", "player-scouting"], "src/lib/data/sources/nativeFeeds.ts",
    "Native public Premier League feed for fixture difficulty, team strength, and season-to-date player form; its player aggregates are not match xG evidence."),
  catalogOnly("livescore-mcp", "LiveScore MCP", "mcp-tool", ["fixture-discovery", "match-context", "canonical-match-stats"],
    "No direct adapter was found for LiveScore MCP/livescoreFootball.", ["livescoreFootball"]),
  catalogOnly("fotmob-live-api", "FotMob Football Live API", "provider", ["fixture-discovery", "match-context", "canonical-match-stats"],
    "No direct FotMob Football Live API adapter was found."),
  catalogOnly("football-charts", "Football Charts", "provider", ["historical-results", "team-ratings"],
    "No direct Football Charts data adapter was found."),
  catalogOnly("american-soccer-analysis", "American Soccer Analysis", "provider", ["historical-results", "team-ratings"],
    "No direct American Soccer Analysis/itscalledsoccer adapter was found.", ["itscalledsoccer"]),
  catalogOnly("playerelo-api", "PlayerElo API", "provider", ["player-scouting", "team-ratings"],
    "No direct PlayerElo API integration was found."),
  catalogOnly("openmatchkit", "openmatchkit", "library", ["dataset-tooling", "historical-results"],
    "No direct openmatchkit integration was found."),
  catalogOnly("oddsbench", "OddsBench", "dataset", ["research-datasets"],
    "No direct OddsBench dataset/feed adapter was found."),
  catalogOnly("football-leagues-api", "Football Leagues API", "provider", ["fixture-discovery", "standings"],
    "No direct Football Leagues API integration was found."),
  catalogOnly("football-standings-api", "Football Standings API", "provider", ["standings"],
    "No dedicated Football Standings API integration was found; Football-Data.org standings are a separate existing path."),
  catalogOnly("football-open-source-api", "Football Open Source API", "provider", ["fixture-discovery", "match-context", "canonical-match-stats"],
    "No direct Football Open Source API integration was found."),
  catalogOnly("football-video-embeds", "Football video embeds", "media", ["media-embeds"],
    "No football-video embed provider or API was integrated."),
  catalogOnly("kickoffapi", "KickoffAPI", "provider", ["fixture-discovery", "match-context", "canonical-match-stats"],
    "No direct KickoffAPI integration was found."),
  catalogOnly("lumify", "Lumify", "provider", ["match-context", "canonical-match-stats"],
    "No direct Lumify integration was found."),
  catalogOnly("sofascore-unofficial", "SofaScore unofficial endpoints", "provider", ["fixture-discovery", "match-context", "canonical-match-stats"],
    "No direct SofaScore endpoint is called by the canonical registry. datafc may accept an operator-supplied SofaScore-derived response; src/lib/engine/sofascore.ts calls ESPN despite its filename."),
  catalogOnly("sportscore-mcp", "SportScore MCP wrapper", "mcp-tool", ["match-context", "canonical-match-stats"],
    "The canonical registry uses SportScore REST, not the named MCP server/wrapper."),
  catalogOnly("thesportsdb-mcp", "TheSportsDB MCP server", "mcp-tool", ["match-context", "canonical-match-stats"],
    "No MCP wrapper is wired. TheSportsDB canonical match-stat fetching is disabled; legacy fixture/profile/crest integrations use separate REST paths."),

  catalogOnly("openplay", "OpenPlay", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct OpenPlay dataset adapter was found."),
  catalogOnly("tpte", "TPTE", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct TPTE dataset adapter was found."),
  catalogOnly("statsbomb-womens-euro-2025", "Women's / Euro 2025 StatsBomb collection", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "The registered StatsBomb adapter does not load this separately named collection."),
  catalogOnly("impect", "Impect", "provider", ["player-scouting", "research-datasets"],
    "No direct Impect data integration was found."),
  catalogOnly("dynasty-scouting-league", "Dynasty Scouting League", "dataset", ["player-scouting", "research-datasets"],
    "No direct Dynasty Scouting League data integration was found."),
  catalogOnly("wosostats", "wosostats", "dataset", ["player-scouting", "research-datasets"],
    "No direct wosostats dataset integration was found."),
  catalogOnly("footballcsv", "footballcsv", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct footballcsv dataset integration was found."),
  catalogOnly("soccertrack-footpass", "SoccerTrack / FOOTPASS", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct SoccerTrack/FOOTPASS dataset integration was found."),
  catalogOnly("fifa-world-cup-master-pmsr", "FIFA World Cup master / PMSR datasets", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "The worldcup2026 handler is a separate limited community score/basic-data feed; these named datasets are not loaded."),
  catalogOnly("aicommentator", "AiCommentator", "library", ["dataset-tooling", "match-context"],
    "No direct AiCommentator data or tooling integration was found."),
  catalogOnly("sambagraph", "SambaGraph", "provider", ["player-scouting", "research-datasets"],
    "No direct SambaGraph integration was found."),
  catalogOnly("statsbomb-huggingface-shots", "StatsBomb HuggingFace shots dataset", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "The active StatsBomb handler reads its own limited open-data archive; this named HuggingFace dataset is not connected."),
  catalogOnly("world-football-database-zenodo", "World Football Database Zenodo subset", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct World Football Database Zenodo subset integration was found."),
  catalogOnly("european-football-matches-huggingface", "European Football Matches HuggingFace dataset", "dataset", ["historical-results", "research-datasets", "canonical-match-stats"],
    "No direct European Football Matches HuggingFace dataset integration was found."),
  catalogOnly("open-football-curated-catalog", "open-football curated catalog", "dataset", ["historical-results", "research-datasets"],
    "No direct curated-catalog adapter was found; the separate OpenFootball fixture/history path is integrated."),
  catalogOnly("ultimate-football-data-catalog", "Ultimate Football Data Catalog", "dataset", ["research-datasets", "dataset-tooling"],
    "No direct Ultimate Football Data Catalog adapter was found."),
  catalogOnly("kloppy", "kloppy", "library", ["dataset-tooling", "historical-results"],
    "No direct kloppy loader or runtime integration was found."),
  catalogOnly("sportsdataverse-py", "sportsdataverse-py", "library", ["dataset-tooling", "historical-results"],
    "No direct sportsdataverse-py loader or runtime integration was found."),
  catalogOnly("statsbombr-statsbombpy", "StatsBombR / statsbombpy", "library", ["dataset-tooling", "historical-results"],
    "No direct StatsBombR/statsbombpy runtime integration was found; the current StatsBomb handler is a separate TypeScript open-data adapter."),
  catalogOnly("reeep-football-id-register", "reeep football ID register", "dataset", ["research-datasets", "dataset-tooling"],
    "No direct reep football ID register integration was found."),
  {
    id: "openf1",
    name: "OpenF1",
    kind: "provider",
    feeds: [],
    integration_status: "out-of-domain",
    code_refs: [],
    notes: "OpenF1 is a motorsport source, not a football data source; it is intentionally excluded from football feed routing.",
  },
] as const;

const CONFIGURED_ADAPTER_CAPABILITIES: Readonly<Record<string, StatField[]>> = {
  soccerdata: ["xg", "xga", "goals", "goalsConceded", "avgCornersPerGame", "corners"],
  qiuxiaoce: ["xg", "xga", "goals", "goalsConceded", "avgCornersPerGame", "corners"],
};

const SIDE_CAR_STAT_FIELDS: Partial<Record<CanonicalMetricKey, StatField>> = {
  team_xG: "xg",
  team_xGA: "xga",
  goals_scored: "goals",
  goals_conceded: "goalsConceded",
  corner_average_per_game: "avgCornersPerGame",
  raw_corner_count: "corners",
};

function sourceEnvToken(sourceId: string): string {
  return sourceId.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toUpperCase();
}

function adapterEnvGroupsFor(definition: OracleSourceDefinition): string[][] {
  if (definition.canonical_adapter_env_groups?.length) {
    return definition.canonical_adapter_env_groups.map((group) => [...group]);
  }
  if (definition.canonical_source_name || definition.integration_status === "out-of-domain") return [];

  const token = sourceEnvToken(definition.id);
  const groups = [[`ORACLE_SOURCE_${token}_URL`]];
  if (definition.feeds.includes("canonical-match-stats") && !definition.canonical_via_source_name) {
    groups.push([`ORACLE_SOURCE_${token}_METRICS`]);
  }
  return groups;
}

function configuredCanonicalSidecarCapabilities(definition: OracleSourceDefinition): StatField[] {
  if (!definition.feeds.includes("canonical-match-stats") ||
    definition.canonical_source_name || definition.canonical_adapter_source_name ||
    definition.canonical_via_source_name || definition.integration_status === "out-of-domain") return [];

  const token = sourceEnvToken(definition.id);
  const endpoint = (process.env[`ORACLE_SOURCE_${token}_URL`] ?? "").trim();
  if (!endpoint) return [];
  try {
    const parsedEndpoint = new URL(endpoint);
    if (parsedEndpoint.protocol !== "https:" || parsedEndpoint.username || parsedEndpoint.password) return [];
  } catch {
    return [];
  }

  const configuredMetrics = new Set(
    (process.env[`ORACLE_SOURCE_${token}_METRICS`] ?? "").split(",").map((value) => value.trim()),
  );
  return CANONICAL_METRIC_KEYS.flatMap((metric) => {
    const field = SIDE_CAR_STAT_FIELDS[metric];
    return field && configuredMetrics.has(metric) ? [field] : [];
  });
}

const definitionsById = new Map(ORACLE_SOURCE_CATALOG.map((source) => [source.id, source]));
if (definitionsById.size !== ORACLE_SOURCE_CATALOG.length) {
  throw new Error("Oracle source catalog contains duplicate source IDs.");
}

function envConfigured(groups: readonly (readonly string[])[] | undefined): boolean | null {
  if (!groups?.length) return null;
  return groups.every((group) => group.some((name) => (process.env[name] ?? "").trim().length > 0));
}

/**
 * Add live registry/capability facts to the broad catalog. Config values are
 * represented only as booleans; secret values and endpoint URLs are never
 * returned. Catalog-only entries are not emitted as failed fetch attempts.
 */
export function getOracleSourceCatalog(): OracleSourceCatalogEntry[] {
  const registered = new Set(REGISTERED_SOURCES);
  return ORACLE_SOURCE_CATALOG.map((definition) => {
    const sourceName = definition.canonical_source_name ?? null;
    const handler = sourceName ? SOURCE_HANDLERS[sourceName] : undefined;
    const optionalConfigured = envConfigured(definition.canonical_adapter_env_groups);
    const sidecarCapabilities = configuredCanonicalSidecarCapabilities(definition);
    const sidecarConfigured = sidecarCapabilities.length > 0;
    const canonicalState: OracleCanonicalRegistryState = handler
      ? "handler-registered"
      : definition.integration_status === "conditional-canonical-adapter"
        ? optionalConfigured ? "configured-adapter" : "optional-adapter-unconfigured"
        : definition.canonical_via_source_name
          ? "indirectly-integrated"
          : sidecarConfigured
            ? "configured-adapter"
            : definition.feeds.includes("canonical-match-stats")
              ? "not-integrated"
              : "not-applicable";
    const configGroups = definition.required_env_groups ?? definition.canonical_adapter_env_groups ?? [];
    const configured = envConfigured(configGroups);
    const adapterGroups = adapterEnvGroupsFor(definition);
    const adapterConfigured = envConfigured(adapterGroups);

    return {
      ...definition,
      ...(definition.aliases ? { aliases: [...definition.aliases] } : {}),
      feeds: [...definition.feeds],
      code_refs: [...definition.code_refs],
      required_env_groups: configGroups.map((group) => [...group]),
      canonical_stats: {
        state: canonicalState,
        registered: Boolean(handler) || optionalConfigured === true || sidecarConfigured,
        source_name: sourceName && registered.has(sourceName)
          ? sourceName
          : optionalConfigured === true
            ? definition.canonical_adapter_source_name ?? null
            : sidecarConfigured ? definition.id : null,
        via_source_name: definition.canonical_via_source_name ?? null,
        capabilities: handler
          ? [...handler.capabilities]
          : optionalConfigured === true
            ? [...(CONFIGURED_ADAPTER_CAPABILITIES[definition.canonical_adapter_source_name ?? ""] ?? [])]
            : sidecarCapabilities,
      },
      configuration: {
        required_env_groups: configGroups.map((group) => [...group]),
        configured,
        adapter_env_groups: adapterGroups.map((group) => [...group]),
        adapter_configured: adapterConfigured,
      },
    };
  });
}

/** Small, stable lookup for routes/tests; unknown names return undefined. */
export function findOracleSourceCatalogEntry(sourceId: string): OracleSourceDefinition | undefined {
  return definitionsById.get(sourceId);
}
