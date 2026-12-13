import { afterEach, describe, expect, it, vi } from "vitest";
import { STRIKER_API_KEY_ENV_ALIASES } from "@/lib/data/sources/strikerApi";
import { GET } from "./route";


afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/stats/sources", () => {
  it("returns the canonical registry plus all adjacent/catalogued football feeds without probing providers", async () => {
    for (const name of STRIKER_API_KEY_ENV_ALIASES) vi.stubEnv(name, "");
    vi.stubEnv("PITCH_API_KEY", "");
    const response = await GET();
    const body = await response.json() as {
      scope: string;
      sourceCount: number;
      canonicalStats: { registeredSources: string[] };
      counts: {
        canonicalHandlers: number;
        catalogOnly: number;
        outOfDomain: number;
        canonicalDataSourceHandlers: number;
        nativeMatchStatHandlers: number;
        configuredFeedHandlers: number;
        unconfiguredFeedHandlers: number;
      };
      byFeed: Record<string, string[]>;
      handlers: Array<{ source_id: string; kind: string; status: string }>;
      sources: Array<{
        id: string;
        integration_status: string;
        canonical_stats: { state: string; source_name: string | null; capabilities: string[] };
        configuration: { configured: boolean | null };
      }>;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.scope).toContain("separate from the multi-mode fetcher list");
    expect(body.sourceCount).toBe(body.sources.length);
    expect(body.counts.canonicalHandlers).toBe(body.canonicalStats.registeredSources.length);
    expect(body.counts.canonicalDataSourceHandlers).toBe(body.sourceCount);
    expect(body.counts.nativeMatchStatHandlers).toBe(body.canonicalStats.registeredSources.length);
    expect(body.handlers).toHaveLength(body.sourceCount);
    expect(body.handlers.map(({ source_id }) => source_id)).toEqual(expect.arrayContaining(body.sources.map(({ id }) => id)));
    expect(body.counts.catalogOnly).toBeGreaterThan(0);
    expect(body.counts.outOfDomain).toBe(1);
    expect(body.byFeed["market-odds"]).toEqual(expect.arrayContaining(["the-odds-api", "bzzoiro"]));
    expect(body.byFeed["canonical-match-stats"]).toContain("espn");
    expect(body.byFeed["canonical-match-stats"]).toContain("bzzoiro");
    expect(body.handlers.find(({ source_id }) => source_id === "bzzoiro")?.kind).toBe("native-match-stats");
    expect(body.sources.find(({ id }) => id === "strikerapi")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "handler-registered", source_name: "StrikerAPI", capabilities: expect.arrayContaining(["xg", "shots"]) },
      configuration: { configured: false },
    });
    expect(body.sources.find(({ id }) => id === "pitchapi")).toMatchObject({
      integration_status: "canonical-handler",
      canonical_stats: { state: "handler-registered", source_name: "PitchAPI", capabilities: expect.arrayContaining(["xg", "corners"]) },
      configuration: { configured: false },
    });
    expect(body.sources.find(({ id }) => id === "fotmob-live-api")?.integration_status).toBe("catalog-only");
  });
});
