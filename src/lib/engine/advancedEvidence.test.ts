import { describe, expect, it } from "vitest";
import { emptyCanonicalMatchStats } from "@/lib/data/types";
import {
  buildAdvancedEvidence,
  canonicalStatsAdvancedEvidence,
  MIN_ADVANCED_EVIDENCE_PER_TEAM,
  REQUIRED_ADVANCED_EVIDENCE_TOTAL,
} from "./advancedEvidence";

function makeStats() {
  const stats = emptyCanonicalMatchStats({
    leagueSlug: "eng.1",
    eventId: "fixture-1",
    homeTeam: "Home",
    awayTeam: "Away",
    date: "2026-12-12",
  });
  stats.metadata.fieldSources = {
    home: { xg: "Provider A", xga: "Provider A", shots: "Provider A" },
    away: { xg: "Provider B", xga: "Provider B", shots: "Provider B" },
  };
  return stats;
}

describe("source-backed advanced evidence", () => {
  it("qualifies when each team has two of xG, xGA, and total shots", () => {
    const evidence = buildAdvancedEvidence({
      home: { xg: true, xga: true, shots: false },
      away: { xg: false, xga: true, shots: true },
    });

    expect(evidence).toMatchObject({
      minimumPerTeam: MIN_ADVANCED_EVIDENCE_PER_TEAM,
      requiredTotal: REQUIRED_ADVANCED_EVIDENCE_TOTAL,
      observedTotal: REQUIRED_ADVANCED_EVIDENCE_TOTAL,
      qualified: true,
      missing: ["home.shots", "away.xg"],
    });
  });

  it("does not let one team's extra fields compensate for the other team's shortfall", () => {
    const evidence = buildAdvancedEvidence({
      home: { xg: true, xga: true, shots: true },
      away: { xg: true, xga: false, shots: false },
    });

    expect(evidence.observedTotal).toBe(4);
    expect(evidence.qualified).toBe(false);
    expect(evidence.missing).toEqual(["away.xga", "away.shots"]);
  });

  it("requires exact field attribution and accepts explicit provider-reported zeroes", () => {
    const stats = makeStats();
    stats.home.xg = 0;
    stats.home.xga = 0.7;
    stats.home.shots = 0;
    stats.away.xg = 1.1;
    stats.away.xga = 0.9;
    stats.away.shots = 12;
    stats.metadata.fieldSources = {
      home: { xg: "Provider A", xga: "Provider A", shots: "Provider A" },
      away: { xg: "Provider B", xga: "Provider B", shots: "Provider B" },
    };

    const evidence = canonicalStatsAdvancedEvidence(stats);

    expect(evidence.qualified).toBe(true);
    expect(evidence.observedTotal).toBe(6);
  });

  it("keeps average and season_average xG/xGA bases eligible for the betting gate", () => {
    for (const basis of ["average", "season_average"] as const) {
      const stats = makeStats();
      stats.home.xg = 1.2;
      stats.home.xga = 0.8;
      stats.away.xg = 1.0;
      stats.away.xga = 0.9;
      stats.metadata.fieldMeasurementBasis = {
        home: { xg: basis, xga: basis },
        away: { xg: basis, xga: basis },
      };

      const evidence = canonicalStatsAdvancedEvidence(stats);

      expect(evidence.qualified).toBe(true);
      expect(evidence.home).toEqual({ xg: true, xga: true, shots: false });
      expect(evidence.away).toEqual({ xg: true, xga: true, shots: false });
    }
  });

  it("rejects an unknown field measurement basis even when value attribution exists", () => {
    const stats = makeStats();
    stats.home.xg = 1.2;
    stats.metadata.fieldMeasurementBasis = {
      home: { xg: "invented" as never },
      away: {},
    };

    const evidence = canonicalStatsAdvancedEvidence(stats);

    expect(evidence.home.xg).toBe(false);
  });

  it("rejects missing, unknown, synthetic, and non-finite field sources or values", () => {
    const stats = makeStats();
    stats.home.xg = 1.2;
    stats.home.xga = 0.8;
    stats.home.shots = 11;
    stats.away.xg = 1.0;
    stats.away.xga = 0.9;
    stats.away.shots = Number.POSITIVE_INFINITY;
    stats.metadata.sources = ["Provider A", "Provider B"];
    stats.metadata.fieldSources = {
      home: {
        xg: " Provider A ",
        xga: "unknown field mapping",
        shots: "Synthetic Baseline (League Avg)",
      },
      away: { xg: "Provider B", xga: "Provider B", shots: "Provider B" },
    };

    const evidence = canonicalStatsAdvancedEvidence(stats);

    expect(evidence.qualified).toBe(false);
    expect(evidence.observedTotal).toBe(3);
    expect(evidence.missing).toEqual(["home.xga", "home.shots", "away.shots"]);
  });

  it("returns an explicit all-missing assessment when canonical stats are absent", () => {
    const evidence = canonicalStatsAdvancedEvidence(null);

    expect(evidence.qualified).toBe(false);
    expect(evidence.observedTotal).toBe(0);
    expect(evidence.missing).toEqual([
      "home.xg", "home.xga", "home.shots",
      "away.xg", "away.xga", "away.shots",
    ]);
  });
});
