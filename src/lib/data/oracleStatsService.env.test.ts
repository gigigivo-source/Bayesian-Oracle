import { afterEach, describe, expect, it, vi } from "vitest";
import { oracleSourceReadiness, resetOracleStatsServiceForTests } from "./oracleStatsService";
import { STRIKER_API_KEY_ENV_ALIASES } from "./sources/strikerApi";
import type { MatchStatsQuery } from "./types";

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "espn:401879207",
  homeTeam: "Crystal Palace",
  awayTeam: "Manchester United",
  date: "2026-12-13T19:00:00Z",
  state: "post",
};

afterEach(() => {
  vi.unstubAllEnvs();
  resetOracleStatsServiceForTests();
});

describe("oracle stats source readiness credentials", () => {
  it("reports STRIKER_API_KEY as configured without exposing its value", () => {
    for (const name of STRIKER_API_KEY_ENV_ALIASES) vi.stubEnv(name, "");
    vi.stubEnv("STRIKER_API_KEY", "configured-test-secret");

    const row = oracleSourceReadiness(MATCH).find(({ source }) => source === "StrikerAPI");

    expect(row).toMatchObject({
      requiresEnv: [...STRIKER_API_KEY_ENV_ALIASES],
      keyPresent: true,
      applicable: true,
    });
    expect(JSON.stringify(row)).not.toContain("configured-test-secret");
  });

  it("reports an accepted StrikerAPI key alias as configured", () => {
    for (const name of STRIKER_API_KEY_ENV_ALIASES) vi.stubEnv(name, "");
    vi.stubEnv("STRIKERAPI_KEY", "configured-alias-secret");

    const row = oracleSourceReadiness(MATCH).find(({ source }) => source === "StrikerAPI");

    expect(row).toMatchObject({ keyPresent: true, applicable: true });
    expect(JSON.stringify(row)).not.toContain("configured-alias-secret");
  });

  it("reports PITCH_API_KEY as configured without exposing its value", () => {
    vi.stubEnv("PITCH_API_KEY", "configured-pitch-test-secret");

    const row = oracleSourceReadiness(MATCH).find(({ source }) => source === "PitchAPI");

    expect(row).toMatchObject({
      requiresEnv: ["PITCH_API_KEY"],
      keyPresent: true,
      applicable: true,
    });
    expect(JSON.stringify(row)).not.toContain("configured-pitch-test-secret");
  });
});
