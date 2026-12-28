import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";

const mocks = vi.hoisted(() => ({
  resolveMarkets: vi.fn(),
  fetchStats: vi.fn(),
  resolveFallback: vi.fn(),
}));

vi.mock("@/lib/data/oracleStatsService", () => ({
  fetchOracleStats: mocks.fetchStats,
}));
vi.mock("./v6-predictor-server", () => ({
  resolveV6SlateMarkets: mocks.resolveMarkets,
}));
vi.mock("./supersport-predictor-server", () => ({
  resolveSuperSportCsvFallback: mocks.resolveFallback,
}));

import { resolveV8SlateInputs, type V8IntakeDiagnostic } from "./v8-predictor-server";

const fixture = {
  id: "mw17-fixture",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: "2099-01-02T15:00:00.000Z",
  state: "pre",
  statusDetail: "Scheduled",
  venue: null,
  neutralSite: false,
  home: { name: "Arsenal FC" },
  away: { name: "Chelsea FC" },
} as FixtureLite;

describe("V8 server fallback isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveMarkets.mockResolvedValue([null]);
    mocks.fetchStats.mockResolvedValue(null);
    mocks.resolveFallback.mockResolvedValue([null]);
  });

  it("returns null for missing live inputs without invoking SuperSport", async () => {
    const result = await resolveV8SlateInputs(
      [fixture],
      [{ home: "Arsenal", away: "Chelsea" }],
      new Date("2026-12-25T12:00:00.000Z"),
    );

    expect(result).toEqual([null]);
    expect(mocks.resolveMarkets).toHaveBeenCalledOnce();
    expect(mocks.fetchStats).toHaveBeenCalledOnce();
    expect(mocks.resolveFallback).not.toHaveBeenCalled();
  });

  it("returns per-fixture intake diagnostics without invoking SuperSport", async () => {
    const diagnostics: V8IntakeDiagnostic[] = [];
    const result = await resolveV8SlateInputs(
      [fixture],
      [{ home: "Arsenal", away: "Chelsea" }],
      new Date("2026-12-25T12:00:00.000Z"),
      diagnostics,
    );

    expect(result).toEqual([null]);
    expect(diagnostics[0]).toMatchObject({
      fixtureId: "mw17-fixture",
      selectedBookmaker: null,
      skippedBookmakers: [],
      issues: ["missing_market"],
    });
    expect(mocks.resolveFallback).not.toHaveBeenCalled();
  });

  it("exposes concise upstream stats failures without provider URLs or payloads", async () => {
    const diagnostics: V8IntakeDiagnostic[] = [];
    mocks.fetchStats.mockResolvedValue({
      from_cache: true,
      attempts: [
        { source: "ESPN", status: "empty", reason: "provider-no-data", fields: 0 },
        { source: "Understat", status: "error", reason: "timeout", fields: 0 },
        { source: "PitchAPI", status: "unavailable", reason: "key-missing", fields: 0 },
        { source: "SportScore", status: "ok", fields: 2 },
      ],
      lifecycle: {},
    });

    const result = await resolveV8SlateInputs(
      [fixture],
      [{ home: "Arsenal", away: "Chelsea" }],
      new Date("2026-12-25T12:00:00.000Z"),
      diagnostics,
    );

    expect(result).toEqual([null]);
    expect(mocks.fetchStats).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: fixture.id }),
      { refreshIfEmpty: true },
    );
    expect(diagnostics[0]?.statsDiagnostics).toEqual({
      fromCache: true,
      failures: [
        { source: "ESPN", status: "empty", reason: "provider-no-data" },
        { source: "Understat", status: "error", reason: "timeout" },
        { source: "PitchAPI", status: "unavailable", reason: "key-missing" },
      ],
    });
    expect(JSON.stringify(diagnostics[0])).not.toContain("http");
  });
});
