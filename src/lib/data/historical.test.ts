import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMatchesFromCsvSources, parseGoals } from "./historical";

afterEach(() => {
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
