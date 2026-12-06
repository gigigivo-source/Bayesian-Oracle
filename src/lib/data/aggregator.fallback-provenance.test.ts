import { describe, expect, it } from "vitest";
import { StatsAggregator } from "./aggregator";
import type { SourceHandler } from "./sources/context";

const query = {
  leagueSlug: "eng.1",
  eventId: "test:partial-source-fallback",
  homeTeam: "Home FC",
  awayTeam: "Away FC",
  date: "2026-12-05",
  state: "post" as const,
};

describe("StatsAggregator partial-source fallback and provenance", () => {
  it("fills omitted fields from the next source without overwriting earlier observations", async () => {
    const primary: SourceHandler = {
      name: "SportScore",
      capabilities: ["shots", "corners"],
      available: () => true,
      fetch: async () => ({ home: { shots: 14 }, away: { shots: 9 } }),
    };
    const fallback: SourceHandler = {
      name: "API-Football",
      capabilities: ["shots", "corners"],
      available: () => true,
      fetch: async () => ({
        home: { shots: 17, corners: 8 },
        away: { shots: 12, corners: 5 },
      }),
    };
    const aggregator = new StatsAggregator({
      handlers: { SportScore: primary, "API-Football": fallback },
      sourceTimeoutMs: 100,
      log: () => {},
    });

    const trace = await aggregator.fetchWithTrace(query, {
      priority: ["SportScore", "API-Football"],
      force: true,
    });

    expect(trace.attempts.map(({ source, status }) => [source, status])).toEqual([
      ["SportScore", "ok"],
      ["API-Football", "ok"],
    ]);
    expect(trace.stats?.home.shots).toBe(14);
    expect(trace.stats?.away.shots).toBe(9);
    expect(trace.stats?.home.corners).toBe(8);
    expect(trace.stats?.away.corners).toBe(5);
    expect(trace.stats?.metadata.sources).toEqual(["SportScore", "API-Football"]);
    expect(trace.fieldSources.home.shots).toBe("SportScore");
    expect(trace.fieldSources.away.shots).toBe("SportScore");
    expect(trace.fieldSources.home.corners).toBe("API-Football");
    expect(trace.fieldSources.away.corners).toBe("API-Football");
  });

  it("queries the fallback for an explicitly-null stat after the primary supplies another stat", async () => {
    let fallbackCalls = 0;
    const primary: SourceHandler = {
      name: "SportScore",
      capabilities: ["shots", "corners"],
      available: () => true,
      fetch: async () => ({
        home: { shots: 14, corners: null },
        away: { shots: 9, corners: null },
      }),
    };
    const fallback: SourceHandler = {
      name: "API-Football",
      capabilities: ["shots", "corners"],
      available: () => true,
      fetch: async () => {
        fallbackCalls++;
        return {
          home: { shots: 17, corners: 8 },
          away: { shots: 12, corners: 5 },
        };
      },
    };
    const aggregator = new StatsAggregator({
      handlers: { SportScore: primary, "API-Football": fallback },
      sourceTimeoutMs: 100,
      log: () => {},
    });

    const trace = await aggregator.fetchWithTrace(query, {
      priority: ["SportScore", "API-Football"],
      force: true,
    });

    expect(fallbackCalls).toBe(1);
    expect(trace.attempts.map(({ source, status, fields }) => [source, status, fields])).toEqual([
      ["SportScore", "ok", 2],
      ["API-Football", "ok", 2],
    ]);
    expect(trace.stats?.home.shots).toBe(14); // fallback does not overwrite Source A
    expect(trace.stats?.away.shots).toBe(9);
    expect(trace.stats?.home.corners).toBe(8); // Source B fills Source A's nulls
    expect(trace.stats?.away.corners).toBe(5);
    expect(trace.fieldSources.home.corners).toBe("API-Football");
    expect(trace.fieldSources.away.corners).toBe("API-Football");
  });
});
