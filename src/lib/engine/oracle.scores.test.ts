import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Final-score validation tests predate the hard Vault-integrity feed filter;
// opt this file's pools out of it (filter covered in selector.vaultIntegrity.test.ts).
beforeAll(() => { process.env.VAULT_FEED_MIN_GATES = "0"; });
afterAll(() => { delete process.env.VAULT_FEED_MIN_GATES; });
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

describe("runOracle Shots on Target line boundaries", () => {
  it("publishes no Team SOT Over below 5.5 or Under above 5.5, and no duplicates", () => {
    const result = runOracle(fixture("0", "0"));
    const teamSot = result.markets.filter(
      (m) => m.name.includes(" SOT O/U") && !m.name.startsWith("Total SOT"),
    );
    expect(teamSot.length).toBeGreaterThan(0);
    for (const m of teamSot) {
      const line = Number.parseFloat(m.selection.replace(/^(Over|Under)\s+/, ""));
      expect(Number.isFinite(line)).toBe(true);
      if (m.selection.startsWith("Over")) expect(line).toBeGreaterThanOrEqual(5.5);
      else expect(line).toBeLessThanOrEqual(5.5);
    }
    const keys = teamSot.map((m) => `${m.name}|${m.selection}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps Total SOT Over at/above 7.5 and Under at/below 14.5", () => {
    const result = runOracle(fixture("0", "0"));
    const totalSot = result.markets.filter((m) => m.name.startsWith("Total SOT O/U"));
    expect(totalSot.length).toBeGreaterThan(0);
    for (const m of totalSot) {
      const line = Number.parseFloat(m.selection.replace(/^(Over|Under)\s+/, ""));
      if (m.selection.startsWith("Over")) expect(line).toBeGreaterThanOrEqual(7.5);
      else expect(line).toBeLessThanOrEqual(14.5);
    }
  });
});
