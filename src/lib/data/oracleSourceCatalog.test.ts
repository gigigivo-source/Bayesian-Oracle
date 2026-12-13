import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTERED_SOURCES } from "./sources";
import { STRIKER_API_KEY_ENV_ALIASES } from "./sources/strikerApi";
import {
  getOracleSourceCatalog,
  ORACLE_DATA_FEEDS,
  ORACLE_SOURCE_CATALOG,
} from "./oracleSourceCatalog";

const REQUIRED_AUDIT_IDS = [
  "sportscore", "api-football", "bzzoiro", "espn", "statsbomb-open-data", "datafc",
  "worldcup2026", "fbref", "the-sportsdb", "understat", "openligadb", "highlightly",
  "github-datasets", "python-soccerdata", "python-qiuxiaoce", "football-data-org",
  "openfootball", "football-data-co-uk", "engsoccerdata", "schochastics-football-data",
  "the-odds-api", "livescore-mcp", "fotmob-live-api",
  "strikerapi", "pitchapi", "football-charts", "american-soccer-analysis", "playerelo-api",
  "openmatchkit", "oddsbench", "football-leagues-api", "football-standings-api",
  "football-open-source-api", "football-video-embeds", "kickoffapi", "lumify",
  "sofascore-unofficial", "sportscore-mcp", "thesportsdb-mcp", "openplay", "tpte",
  "statsbomb-womens-euro-2025", "impect", "dynasty-scouting-league",
  "wosostats", "footballcsv", "soccertrack-footpass", "fifa-world-cup-master-pmsr",
  "aicommentator", "sambagraph", "statsbomb-huggingface-shots",
  "world-football-database-zenodo", "european-football-matches-huggingface",
  "open-football-curated-catalog", "ultimate-football-data-catalog", "kloppy",
  "sportsdataverse-py", "statsbombr-statsbombpy", "reeep-football-id-register", "openf1",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Oracle-wide source catalog", () => {
  it("contains every audited source under a stable ID and groups it by feed role", () => {
    const ids = ORACLE_SOURCE_CATALOG.map((source) => source.id);
    expect(ids).toEqual(expect.arrayContaining([...REQUIRED_AUDIT_IDS]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ORACLE_DATA_FEEDS).toContain("canonical-match-stats");
    expect(ORACLE_DATA_FEEDS).toContain("market-odds");
    expect(ORACLE_DATA_FEEDS).toContain("historical-results");
  });

  it("limits market-odds feeds to The Odds API, ESPN, and Bzzoiro", () => {
    const marketOddsSources = ORACLE_SOURCE_CATALOG
      .filter((source) => source.feeds.includes("market-odds"))
      .map((source) => source.id)
      .sort();
    expect(marketOddsSources).toEqual(["bzzoiro", "espn", "the-odds-api"]);
  });

  it("keeps active canonical handlers separate from adjacent and catalog-only entries", () => {
    vi.stubEnv("BZOOIRO_KEY", "");
    for (const name of STRIKER_API_KEY_ENV_ALIASES) vi.stubEnv(name, "");
    vi.stubEnv("PITCH_API_KEY", "");
    const catalog = getOracleSourceCatalog();
    const registered = catalog
      .filter((source) => source.canonical_stats.state === "handler-registered")
      .map((source) => source.canonical_stats.source_name);

    expect(registered).toEqual(REGISTERED_SOURCES);
    expect(registered).toContain("ESPN");
    expect(catalog.find((source) => source.id === "espn")?.code_refs).toEqual(expect.arrayContaining([
      "src/lib/data/sources/espn.ts",
      "src/lib/data/sources/nativeFeeds.ts",
    ]));
    expect(catalog.find((source) => source.id === "the-odds-api")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "not-applicable", capabilities: [] },
    });
    expect(catalog.find((source) => source.id === "fbref")).toMatchObject({
      integration_status: "optional-module-unwired",
      canonical_stats: { state: "not-applicable", registered: false, capabilities: [] },
    });
    expect(catalog.find((source) => source.id === "the-sportsdb")).toMatchObject({
      integration_status: "adjacent-integration",
      feeds: expect.arrayContaining(["fixture-discovery", "match-context", "media-embeds"]),
      canonical_stats: { state: "not-applicable", registered: false, capabilities: [] },
    });
    expect(catalog.find((source) => source.id === "bzzoiro")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "handler-registered", source_name: "Bzzoiro", capabilities: ["xg", "xga"] },
      configuration: { configured: false },
    });
    expect(catalog.find((source) => source.id === "strikerapi")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "handler-registered", source_name: "StrikerAPI", capabilities: expect.arrayContaining(["xg", "shots"]) },
      configuration: { configured: false },
    });
    vi.stubEnv("STRIKER_API_KEY", "configured-key");
    expect(getOracleSourceCatalog().find((source) => source.id === "strikerapi"))
      .toMatchObject({ configuration: { configured: true } });
    vi.stubEnv("STRIKER_API_KEY", "");
    vi.stubEnv("STRIKERAPI_API_KEY", "configured-alias-key");
    expect(getOracleSourceCatalog().find((source) => source.id === "strikerapi"))
      .toMatchObject({ configuration: { configured: true } });
    vi.stubEnv("PITCH_API_KEY", "configured-key");
    expect(getOracleSourceCatalog().find((source) => source.id === "pitchapi"))
      .toMatchObject({ configuration: { configured: true } });
    expect(catalog.find((source) => source.id === "pitchapi")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "handler-registered", source_name: "PitchAPI", capabilities: expect.arrayContaining(["xg", "corners"]) },
      configuration: { configured: false },
    });
    expect(catalog.find((source) => source.id === "schochastics-football-data")).toMatchObject({
      canonical_stats: { state: "indirectly-integrated", registered: false, via_source_name: "GitHubDatasets" },
    });
    expect(catalog.find((source) => source.id === "fotmob-live-api")).toMatchObject({
      integration_status: "catalog-only",
      canonical_stats: { state: "not-integrated", registered: false },
    });
    expect(catalog.find((source) => source.id === "openf1")).toMatchObject({
      integration_status: "out-of-domain",
      feeds: [],
      canonical_stats: { state: "not-applicable" },
    });
    expect(catalog.find((source) => source.id === "football-data-co-uk")).toMatchObject({
      integration_status: "adjacent-integration",
      feeds: ["historical-results", "research-datasets"],
      canonical_stats: { state: "not-applicable", registered: false },
    });
    expect(catalog.find((source) => source.id === "football-data-co-uk")?.notes).toContain("No production provider request");
  });

  it("reports normalized canonical stat sidecars as configured handlers only for declared metrics", () => {
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_URL", "https://private.example.test/fotmob");
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_METRICS", "team_xG,team_xGA,unknown_metric");
    const fotmob = getOracleSourceCatalog().find((source) => source.id === "fotmob-live-api");

    expect(fotmob).toMatchObject({
      canonical_stats: {
        state: "configured-adapter",
        registered: true,
        source_name: "fotmob-live-api",
        capabilities: ["xg", "xga"],
      },
      configuration: { adapter_configured: true },
    });
    expect(JSON.stringify(fotmob)).not.toContain("private.example.test");
  });

  it("reports configured sidecar adapters without exposing endpoint or credential values", () => {
    vi.stubEnv("SOCCERDATA_BYPASS_URL", "https://private.example.test/stats?token=do-not-return");
    vi.stubEnv("QIUXIAOCE_BYPASS_URL", "");
    const catalog = getOracleSourceCatalog();
    const soccerdata = catalog.find((source) => source.id === "python-soccerdata");
    const qiuxiaoce = catalog.find((source) => source.id === "python-qiuxiaoce");

    expect(soccerdata).toMatchObject({
      canonical_stats: {
        state: "configured-adapter",
        registered: true,
        source_name: "soccerdata",
        capabilities: expect.arrayContaining(["xg", "corners"]),
      },
      configuration: { configured: true },
    });
    expect(qiuxiaoce).toMatchObject({
      canonical_stats: {
        state: "optional-adapter-unconfigured",
        registered: false,
        source_name: null,
        capabilities: [],
      },
      configuration: { configured: false },
    });
    expect(JSON.stringify(soccerdata)).not.toContain("private.example.test");
    expect(JSON.stringify(soccerdata)).not.toContain("do-not-return");
  });
});
