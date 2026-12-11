import { describe, expect, it } from "vitest";
import {
  ORACLE_EXISTING_SOURCE_MANIFEST,
  ORACLE_LIVE_PROVIDER_NAMES,
  ORACLE_MASTER_SOURCE_MANIFEST,
  ORACLE_SOURCE_FEED_MANIFEST,
  createOracleCatalogStatusAdapters,
} from "./oracleManifest";

describe("Oracle master source manifest", () => {
  it("registers the requested 70 sources in their five exact groups", () => {
    expect(ORACLE_MASTER_SOURCE_MANIFEST).toHaveLength(70);
    expect(ORACLE_EXISTING_SOURCE_MANIFEST).toHaveLength(8);
    expect(ORACLE_SOURCE_FEED_MANIFEST).toHaveLength(78);
    expect(new Set(ORACLE_MASTER_SOURCE_MANIFEST.map((entry) => entry.id)).size).toBe(70);
    expect(Object.fromEntries(
      [...new Set(ORACLE_MASTER_SOURCE_MANIFEST.map((entry) => entry.group))]
        .map((group) => [
          group,
          ORACLE_MASTER_SOURCE_MANIFEST.filter((entry) => entry.group === group).length,
        ]),
    )).toEqual({
      "Advanced Metrics & xG": 12,
      "General Stats, Fixtures & Aggregators": 17,
      "Betting Odds & Market Data": 17,
      "Context: Injuries, Lineups, News & Sentiment": 13,
      "Historical Archives & Python Bypass": 11,
    });
  });

  it("registers honest, no-network status adapters for feeds without a live provider adapter", () => {
    const adapters = createOracleCatalogStatusAdapters(ORACLE_LIVE_PROVIDER_NAMES);
    expect(adapters.length).toBeGreaterThan(0);
    expect(adapters.every((adapter) => adapter.source_name.startsWith("catalog:"))).toBe(true);
    expect(adapters.every((adapter) => adapter.supports.length === 0)).toBe(true);
    expect(adapters.every((adapter) => adapter.credentials_available)).toBe(true);
    expect(adapters.every((adapter) => adapter.timeout_ms === 60_000)).toBe(true);
    expect(adapters.some((adapter) =>
      adapter.catalog_status.status === "requires-scraping-infrastructure" ||
      adapter.catalog_status.status === "credential-unavailable",
    )).toBe(true);
  });
});
