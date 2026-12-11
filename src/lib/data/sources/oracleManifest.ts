/**
 * Visible Oracle source catalog. The 70 entries below are the user's requested
 * master manifest. Some are live adapters already used by the prediction path;
 * others are registered as explicit, no-network catalog adapters until a
 * documented/authorized API or scraper is available. A catalog entry is never
 * treated as evidence and never fabricates a metric.
 *
 * API credentials are read only from process.env (Next loads .env.local in
 * development). This module reports whether a key is configured, never its
 * value.
 */

export type OracleSourceGroup =
  | "Advanced Metrics & xG"
  | "General Stats, Fixtures & Aggregators"
  | "Betting Odds & Market Data"
  | "Context: Injuries, Lineups, News & Sentiment"
  | "Historical Archives & Python Bypass"
  | "Existing app sources";

export type OracleSourceIntegration =
  | "oracle"
  | "route"
  | "public-api"
  | "python"
  | "historical"
  | "paid-api"
  | "scraper"
  | "local-dataset";

export type OracleCatalogStatus =
  | "pending"
  | "credential-unavailable"
  | "requires-scraping-infrastructure"
  | "integration-unavailable"
  | "not-attempted";

export interface OracleSourceManifestEntry {
  /** Stable ID used by SSE and the Live Oracle Feed. */
  id: string;
  /** Human-facing provider name. */
  name: string;
  group: OracleSourceGroup;
  integration: OracleSourceIntegration;
  /** Provider names emitted by the current orchestrator / route. */
  sourceNames?: readonly string[];
  /** Each inner list is OR; multiple lists are AND. Values are env var names only. */
  requiredEnv?: readonly (readonly string[])[];
  /** Honest setup note shown when this source has no working adapter. */
  note?: string;
}

const s = (
  id: string,
  name: string,
  group: OracleSourceGroup,
  integration: OracleSourceIntegration,
  extras: Pick<OracleSourceManifestEntry, "sourceNames" | "requiredEnv" | "note"> = {},
): OracleSourceManifestEntry => ({ id, name, group, integration, ...extras });

/** Exactly 70 manifest entries supplied in the directive. */
export const ORACLE_MASTER_SOURCE_MANIFEST: readonly OracleSourceManifestEntry[] = [
  // Advanced Metrics & xG (12)
  s("understat", "Understat", "Advanced Metrics & xG", "oracle", { sourceNames: ["Understat"] }),
  s("fbref-statsbomb", "FBref (StatsBomb)", "Advanced Metrics & xG", "oracle", { sourceNames: ["FBref"] }),
  s("statsbomb-open-data", "StatsBomb Open Data", "Advanced Metrics & xG", "oracle", { sourceNames: ["StatsBomb"] }),
  s("opta-third-party", "Opta (via third-party)", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["OPTA_API_KEY"]], note: "Requires an authorized vendor API contract; no undocumented endpoint is called.",
  }),
  s("whoscored", "WhoScored", "Advanced Metrics & xG", "scraper", { note: "No authorized scraper is configured." }),
  s("sofascore", "Sofascore", "Advanced Metrics & xG", "scraper", { note: "The repository has a separate legacy helper, but no authorized adapter is registered in Universal Ask." }),
  s("fotmob", "FotMob", "Advanced Metrics & xG", "scraper", { note: "No authorized scraper is configured." }),
  s("wyscout", "Wyscout", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["WYSCOUT_API_KEY"]], note: "Requires an authorized vendor API contract.",
  }),
  s("scisports", "SciSports", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["SCISPORTS_API_KEY"]], note: "Requires an authorized vendor API contract.",
  }),
  s("skillcorner", "SkillCorner", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["SKILLCORNER_API_KEY"]], note: "Requires an authorized vendor API contract.",
  }),
  s("playmakerstats", "PlaymakerStats", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["PLAYMAKERSTATS_API_KEY"]], note: "Requires an authorized vendor API contract.",
  }),
  s("footystats", "FootyStats", "Advanced Metrics & xG", "paid-api", {
    requiredEnv: [["FOOTYSTATS_API_KEY"]], note: "Requires a documented API plan and key.",
  }),

  // General Stats, Fixtures & Aggregators (17)
  s("api-football", "API-Football", "General Stats, Fixtures & Aggregators", "oracle", {
    sourceNames: ["API-Football"], requiredEnv: [["API_FOOTBALL_KEY", "FOOTBALL_API_KEY"]],
  }),
  s("sportmonks", "SportMonks", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["SPORTMONKS_API_KEY"]], note: "Requires an authorized vendor API contract.",
  }),
  s("football-data-org", "Football-Data.org", "General Stats, Fixtures & Aggregators", "route", {
    sourceNames: ["Football-Data.org", "football-data.org"], requiredEnv: [["FOOTBALL_DATA_KEY"]],
  }),
  s("thesportsdb", "TheSportsDB", "General Stats, Fixtures & Aggregators", "oracle", { sourceNames: ["TheSportsDB"] }),
  s("rapidapi-football-hub", "RapidAPI (Football Hub)", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["RAPIDAPI_KEY"]], note: "Requires the selected RapidAPI provider's documented contract.",
  }),
  s("espn", "ESPN", "General Stats, Fixtures & Aggregators", "route", { sourceNames: ["ESPN"] }),
  s("bbc-sport", "BBC Sport", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("sky-sports", "Sky Sports", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("goal-com", "Goal.com", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("flashscore", "Flashscore", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("livescore", "LiveScore", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("soccerway", "Soccerway", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized scraper is configured." }),
  s("transfermarkt", "Transfermarkt", "General Stats, Fixtures & Aggregators", "scraper", { note: "No authorized API adapter or scraper is configured." }),
  s("uefa-api", "UEFA API", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["UEFA_API_KEY"]], note: "No public documented endpoint is configured; requires authorized access.",
  }),
  s("conmebol-api", "CONMEBOL API", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["CONMEBOL_API_KEY"]], note: "No public documented endpoint is configured; requires authorized access.",
  }),
  s("afc-api", "AFC API", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["AFC_API_KEY"]], note: "No public documented endpoint is configured; requires authorized access.",
  }),
  s("caf-api", "CAF API", "General Stats, Fixtures & Aggregators", "paid-api", {
    requiredEnv: [["CAF_API_KEY"]], note: "No public documented endpoint is configured; requires authorized access.",
  }),

  // Betting Odds & Market Data (17)
  s("the-odds-api", "The Odds API", "Betting Odds & Market Data", "route", {
    sourceNames: ["The Odds API"], requiredEnv: [["THE_ODDS_API_KEY", "ODDS_API_KEY"]],
  }),
  s("oddschecker", "Oddschecker", "Betting Odds & Market Data", "scraper", { note: "No authorized scraper is configured." }),
  s("oddsportal", "Oddsportal", "Betting Odds & Market Data", "scraper", { note: "No authorized scraper is configured." }),
  s("pinnacle", "Pinnacle", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["PINNACLE_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("bet365", "Bet365", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["BET365_API_KEY"]], note: "Requires authorized sportsbook API access; no site scraping is attempted.",
  }),
  s("betfair-exchange", "Betfair Exchange", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["BETFAIR_APP_KEY"]], note: "Requires Betfair developer access and a documented Exchange API contract.",
  }),
  s("william-hill", "William Hill", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["WILLIAM_HILL_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("draftkings", "DraftKings", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["DRAFTKINGS_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("fanduel", "FanDuel", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["FANDUEL_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("oddsmagnet", "Oddsmagnet", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["ODDSMAGNET_API_KEY"]], note: "Requires a documented API contract and key.",
  }),
  s("movi-odds", "MoviOdds", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["MOVIODDS_API_KEY"]], note: "Requires a documented API contract and key.",
  }),
  s("betexplorer", "BetExplorer", "Betting Odds & Market Data", "scraper", { note: "No authorized scraper is configured." }),
  s("sbobet", "SBOBET", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["SBOBET_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("1xbet", "1xBet", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["ONEXBET_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("unibet", "Unibet", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["UNIBET_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("betway", "Betway", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["BETWAY_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),
  s("888sport", "888sport", "Betting Odds & Market Data", "paid-api", {
    requiredEnv: [["SPORTS888_API_KEY"]], note: "Requires authorized sportsbook API access.",
  }),

  // Context: Injuries, Lineups, News & Sentiment (13)
  s("premier-injuries", "Premier Injuries", "Context: Injuries, Lineups, News & Sentiment", "scraper", { note: "No authorized scraper is configured." }),
  s("fpl-api", "FPL API", "Context: Injuries, Lineups, News & Sentiment", "public-api", { sourceNames: ["FPL API"] }),
  s("rotowire", "Rotowire", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["ROTOWIRE_API_KEY"]], note: "Requires a documented subscription API contract.",
  }),
  s("fantasylabs", "FantasyLabs", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["FANTASYLABS_API_KEY"]], note: "Requires a documented subscription API contract.",
  }),
  s("reddit-api", "Reddit API", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["REDDIT_CLIENT_ID"], ["REDDIT_CLIENT_SECRET"]], note: "Requires an approved Reddit application and API credentials.",
  }),
  s("twitter-x-api", "Twitter/X API", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["TWITTER_BEARER_TOKEN"]], note: "Requires an authorized X API plan and bearer token.",
  }),
  s("google-trends-api", "Google Trends API", "Context: Injuries, Lineups, News & Sentiment", "scraper", { note: "No supported official API adapter is configured." }),
  s("newsapi", "NewsAPI", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["NEWS_API_KEY"]], note: "Requires a NewsAPI key and terms-compliant query policy.",
  }),
  s("open-meteo", "Open-Meteo", "Context: Injuries, Lineups, News & Sentiment", "public-api", { sourceNames: ["Open-Meteo"] }),
  s("weatherapi", "WeatherAPI", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["WEATHERAPI_KEY"]], note: "Requires a WeatherAPI key and documented endpoint configuration.",
  }),
  s("visual-crossing", "Visual Crossing", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["VISUAL_CROSSING_API_KEY"]], note: "Requires a Visual Crossing API key.",
  }),
  s("accuweather", "AccuWeather", "Context: Injuries, Lineups, News & Sentiment", "paid-api", {
    requiredEnv: [["ACCUWEATHER_API_KEY"]], note: "Requires an AccuWeather API key and documented endpoint configuration.",
  }),
  s("stadium-pitch-dimensions", "Stadium Pitch Dimensions DB", "Context: Injuries, Lineups, News & Sentiment", "historical", { note: "No licensed, versioned pitch-dimensions dataset is configured." }),

  // Historical Archives & Python Bypass (11)
  s("football-data-co-uk", "football-data.co.uk", "Historical Archives & Python Bypass", "historical", { sourceNames: ["football-data.co.uk"] }),
  s("kaggle-european-soccer", "Kaggle European Soccer DB", "Historical Archives & Python Bypass", "paid-api", {
    requiredEnv: [["KAGGLE_USERNAME"], ["KAGGLE_KEY"]], note: "Requires an authorized Kaggle API token and dataset license review.",
  }),
  s("github-open-datasets", "GitHub Open Datasets", "Historical Archives & Python Bypass", "oracle", { sourceNames: ["GitHubDatasets"] }),
  s("rsssf", "RSSSF", "Historical Archives & Python Bypass", "scraper", { note: "No authorized archive adapter is configured." }),
  s("worldfootball-net", "WorldFootball.net", "Historical Archives & Python Bypass", "scraper", { note: "No authorized scraper is configured." }),
  s("538-archives", "FiveThirtyEight Archives", "Historical Archives & Python Bypass", "historical", { note: "No source archive adapter is configured." }),
  s("soccerdata-pypi", "soccerdata (PyPI)", "Historical Archives & Python Bypass", "python", {
    sourceNames: ["soccerdata"],
  }),
  s("worldfootballr", "worldfootballR", "Historical Archives & Python Bypass", "python", { note: "No authorized worldfootballR runner is configured." }),
  s("qiuxiaoce", "qiuxiaoce", "Historical Archives & Python Bypass", "python", {
    sourceNames: ["qiuxiaoce"],
  }),
  s("understat-python", "understat python package", "Historical Archives & Python Bypass", "python", { note: "No Understat Python runner is configured." }),
  s("538-scraper", "fivethirtyeight scraper", "Historical Archives & Python Bypass", "scraper", { note: "No authorized FiveThirtyEight scraper is configured." }),
];

/** Names with an authorized live adapter in the current application request path. */
export const ORACLE_LIVE_PROVIDER_NAMES: ReadonlySet<string> = new Set([
  "SportScore", "API-Football", "OpenFootAPI", "StatsBomb", "datafc",
  "worldcup2026", "FBref", "TheSportsDB", "Understat", "OpenLigaDB",
  "Highlightly", "GitHubDatasets", "soccerdata", "qiuxiaoce",
  "ESPN", "The Odds API", "Bzzoiro", "FPL API", "Open-Meteo", "Oracle Academy",
]);

/** Existing app integrations not repeated in the 70-item user manifest. */
export const ORACLE_EXISTING_SOURCE_MANIFEST: readonly OracleSourceManifestEntry[] = [
  s("sportscore", "SportScore", "Existing app sources", "oracle", { sourceNames: ["SportScore"] }),
  s("openfootapi", "OpenFootAPI", "Existing app sources", "oracle", {
    sourceNames: ["OpenFootAPI"], requiredEnv: [["OPENFOOT_API_KEY"]],
  }),
  s("datafc", "datafc", "Existing app sources", "oracle", {
    sourceNames: ["datafc"], requiredEnv: [["DATAFCC_ENDPOINT"]],
  }),
  s("worldcup2026", "worldcup2026", "Existing app sources", "oracle", { sourceNames: ["worldcup2026"] }),
  s("openligadb", "OpenLigaDB", "Existing app sources", "oracle", { sourceNames: ["OpenLigaDB"] }),
  s("highlightly", "Highlightly", "Existing app sources", "oracle", {
    sourceNames: ["Highlightly"], requiredEnv: [["HIGHLIGHTLY_KEY"]],
  }),
  s("oracle-academy", "Oracle Academy", "Existing app sources", "local-dataset", {
    sourceNames: ["Oracle Academy"], note: "Local historical dataset fallback; no synthetic observations are produced.",
  }),
  s("bzzoiro", "Bzzoiro Sports Data", "Existing app sources", "route", {
    sourceNames: ["Bzzoiro"], requiredEnv: [["BZOOIRO_KEY"]],
  }),
];

/** All rows shown in the UI and registered in the source-observability mesh. */
export const ORACLE_SOURCE_FEED_MANIFEST: readonly OracleSourceManifestEntry[] = [
  ...ORACLE_MASTER_SOURCE_MANIFEST,
  ...ORACLE_EXISTING_SOURCE_MANIFEST,
];

export interface OracleSourceManifestSnapshotEntry extends OracleSourceManifestEntry {
  status: OracleCatalogStatus;
  message: string;
}

function envHasAny(names: readonly string[]): boolean {
  return names.some((name) => (process.env[name] ?? "").trim().length > 0);
}

export function getOracleSourceManifestSnapshot(
  activeProviderNames: ReadonlySet<string> = ORACLE_LIVE_PROVIDER_NAMES,
): OracleSourceManifestSnapshotEntry[] {
  return ORACLE_SOURCE_FEED_MANIFEST.map((entry) => {
    if (entry.integration === "python") {
      const endpointName = entry.id === "soccerdata-pypi"
        ? "SOCCERDATA_BYPASS_URL"
        : entry.id === "qiuxiaoce"
          ? "QIUXIAOCE_BYPASS_URL"
          : null;
      if (!endpointName || !envHasAny([endpointName]) ||
        !(entry.sourceNames ?? []).some((name) => activeProviderNames.has(name))) {
        return {
          ...entry,
          status: "requires-scraping-infrastructure",
          message: endpointName
            ? `Configure an authorized ${endpointName} runner; no Python process or remote endpoint was started.`
            : entry.note ?? "No authorized Python runner is configured; no process was started.",
        };
      }
      return { ...entry, status: "pending", message: "Configured fixed Python bypass will report its result during the source walk." };
    }

    const missingGroups = (entry.requiredEnv ?? []).filter((group) => !envHasAny(group));
    if (missingGroups.length > 0) {
      const missing = [...new Set(missingGroups.flatMap((group) => group))];
      return {
        ...entry,
        status: "credential-unavailable",
        message: `Missing required environment credential(s): ${missing.join(" or ")}.`,
      };
    }
    if (entry.integration === "scraper") {
      return {
        ...entry,
        status: "requires-scraping-infrastructure",
        message: entry.note ?? "No authorized scraper is configured; this source is not contacted.",
      };
    }
    if (entry.integration === "paid-api") {
      return {
        ...entry,
        status: "integration-unavailable",
        message: "Credentials are configured, but no documented/authorized adapter is registered; no request is sent.",
      };
    }
    const hasLiveAdapter = (entry.sourceNames ?? []).some((name) => activeProviderNames.has(name));
    if (entry.integration === "historical" && !hasLiveAdapter) {
      return {
        ...entry,
        status: "not-attempted",
        message: entry.note ?? "Historical source is not queried by this live match request.",
      };
    }
    if ((entry.integration === "public-api" || entry.integration === "route" || entry.integration === "oracle") &&
      entry.sourceNames?.length && !hasLiveAdapter) {
      return {
        ...entry,
        status: "integration-unavailable",
        message: entry.note ?? "No live adapter is wired into this request path; no provider request was sent.",
      };
    }
    return { ...entry, status: "pending", message: entry.note ?? "Registered; waiting for this request's source activity." };
  });
}

export function sourceManifestEntryForProvider(providerName: string): OracleSourceManifestEntry | undefined {
  return ORACLE_SOURCE_FEED_MANIFEST.find((entry) => entry.sourceNames?.includes(providerName));
}

/**
 * Build no-network adapters for catalog entries that do not have a concrete
 * provider adapter in this request. Their status is emitted by the orchestrator;
 * they cannot contribute or fabricate canonical metrics.
 */
export function createOracleCatalogStatusAdapters(
  activeProviderNames: ReadonlySet<string>,
): Array<{
  source_name: string;
  supports: readonly [];
  speed_tier: "fast";
  reliability: number;
  credentials_available: true;
  timeout_ms: number;
  catalog_status: {
    catalog_id: string;
    status: OracleCatalogStatus;
    message: string;
  };
  fetch: () => Promise<{ kind: "failure"; reason: "provider-no-data" }>;
}> {
  const snapshots = getOracleSourceManifestSnapshot(activeProviderNames);
  return snapshots.flatMap((entry) => {
    const representedByLiveAdapter = (entry.sourceNames ?? []).some((name) => activeProviderNames.has(name));
    if (representedByLiveAdapter) return [];
    return [{
      source_name: `catalog:${entry.id}`,
      supports: [] as const,
      speed_tier: "fast" as const,
      reliability: 0.5,
      credentials_available: true as const,
      timeout_ms: 60_000,
      catalog_status: {
        catalog_id: entry.id,
        status: entry.status,
        message: entry.message,
      },
      // `supports: []` means the orchestrator never invokes this function.
      fetch: async () => ({ kind: "failure" as const, reason: "provider-no-data" as const }),
    }];
  });
}
