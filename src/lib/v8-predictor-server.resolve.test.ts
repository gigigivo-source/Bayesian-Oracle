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

import { resolveV8SlateInputs } from "./v8-predictor-server";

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
});
