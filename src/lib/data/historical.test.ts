import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearHistoricalCache,
  loadMatchesFromCsvSources,
  loadHistoricalMatches,
  parseGoals,
  type HistoricalLoadOptions,
} from "./historical";
import { diagnosticSuppressedWrites, runDiagnosticReadOnly } from "../diagnosticReadOnly";

afterEach(() => {
  clearHistoricalCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("historical final-score parsing", () => {
  it("accepts genuine integer scores, including 0, and rejects missing or fractional values", () => {
    expect(parseGoals("0")).toBe(0);
    expect(parseGoals(2)).toBe(2);
    expect(parseGoals(null)).toBeNull();
    expect(parseGoals("")).toBeNull();
    expect(parseGoals("Final")).toBeNull();
    expect(parseGoals(1.5)).toBeNull();
    expect(parseGoals("1.5")).toBeNull();
    expect(parseGoals(-1)).toBeNull();
  });
});

describe("historical CSV fallback policy", () => {
  it("does not fetch Football-Data.co.uk automatically when no CSV URL is configured", async () => {
    vi.stubEnv("HISTORICAL_CSV_URLS", "");
    vi.stubEnv("GITHUB_DATASET_URLS", "");
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const result = await loadMatchesFromCsvSources("eng.1", ["2025-26"]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.matches).toEqual([]);
    expect(result.notes[0]).toContain("automatic Football-Data.co.uk CSV fetching is disabled");
  });

  it("still accepts an explicitly configured operator CSV source", async () => {
    vi.stubEnv("HISTORICAL_CSV_URLS", "https://datasets.example.test/premier-league.csv");
    vi.stubEnv("GITHUB_DATASET_URLS", "");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response([
      "Div,Date,HomeTeam,AwayTeam,FTHG,FTAG",
      "E0,16/08/2025,Arsenal,Chelsea,2,1",
    ].join("\n"), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await loadMatchesFromCsvSources("eng.1", ["2025-26"]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://datasets.example.test/premier-league.csv");
    expect(result.matches).toMatchObject([{
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      homeGoals: 2,
      awayGoals: 1,
      source: "github-datasets",
    }]);
  });
});

describe("historical read-only loading", () => {
  it("does not populate the shared cache when readOnly is active", async () => {
    clearHistoricalCache();
    vi.stubEnv("HISTORICAL_CSV_URLS", "https://datasets.example.test/premier-league.csv");
    vi.stubEnv("GITHUB_DATASET_URLS", "");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
      "Div,Date,HomeTeam,AwayTeam,FTHG,FTAG\n",
      { status: 200 },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const options: HistoricalLoadOptions = {
      leagueSlug: "eng.1",
      seasons: 1,
      minMatches: 100,
      maxMatches: 10,
      layers: ["github-datasets"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    };

    await loadHistoricalMatches({ ...options, readOnly: true });
    await loadHistoricalMatches({ ...options, readOnly: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A normal load must still fetch and populate the cache; the following
    // normal load then demonstrates that the read-only calls did not do so.
    await loadHistoricalMatches(options);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await loadHistoricalMatches(options);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not record a blocked historical cache write in diagnostics", async () => {
    await runDiagnosticReadOnly("live", async () => {
      await loadHistoricalMatches({ layers: [], readOnly: true });
      expect(diagnosticSuppressedWrites()).toEqual([]);
    });
  });
});
