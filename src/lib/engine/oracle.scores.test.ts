import { describe, expect, it } from "vitest";
import type { FixtureLite } from "../espn";
import { runOracle } from "./oracle";

function fixture(homeScore: unknown, awayScore: unknown): FixtureLite {
  return {
    id: "score-provenance-match",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00Z",
    state: "post",
    statusDetail: "Final",
    venue: null,
    home: {
      id: "home",
      name: "Arsenal",
      shortName: "Arsenal",
      abbrev: "ARS",
      logo: null,
      color: null,
      score: homeScore as FixtureLite["home"]["score"],
      homeAway: "home",
    },
    away: {
      id: "away",
      name: "Chelsea",
      shortName: "Chelsea",
      abbrev: "CHE",
      logo: null,
      color: null,
      score: awayScore as FixtureLite["away"]["score"],
      homeAway: "away",
    },
    neutralSite: false,
  };
}

describe("runOracle final-score validation", () => {
  it.each([
    ["missing", null, null],
    ["malformed", "Final", "0"],
    ["fractional", "0.5", "0"],
    ["negative", "-1", "0"],
  ])("keeps post-match outcomes pending for %s scores", (_label, homeScore, awayScore) => {
    const result = runOracle(fixture(homeScore, awayScore));

    expect(result.evaluatedCount).toBe(0);
    expect(result.top10.every((pick) => pick.outcome === "PENDING")).toBe(true);
  });

  it("evaluates a genuine 0-0 final score", () => {
    const result = runOracle(fixture("0", "0"));

    expect(result.evaluatedCount).toBeGreaterThan(0);
    expect(result.top10.some((pick) => pick.outcome === "HIT" || pick.outcome === "MISS")).toBe(true);
  });
});
