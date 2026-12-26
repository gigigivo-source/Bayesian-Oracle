import { describe, expect, it } from "vitest";
import type { Actual } from "../v4-predictor";
import type { V6Outcome } from "../v6-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import {
  compareConstitutionGuardedRows,
  scoreConstitutionGuardedRows,
  summarizeV6Rows,
  type ConstitutionGuardedReplayRow,
} from "./constitutionGuardedReplay";
import type { ConstitutionGuardedPick } from "./constitutionGuardedModel";

function marketFor(id: string): ArchivedDecisionMarket {
  return {
    fixtureId: id,
    bookmaker: "TestBook",
    odds: { home: 2, draw: 3, away: 4 },
    probabilities: [6 / 13, 4 / 13, 3 / 13],
    overround: 13 / 12,
    observedAt: "2025-01-01T14:30:00.000Z",
    timestampBasis: "inferred-decision-cutoff",
    source: "synthetic test",
  };
}

function rowFor(id: string, actual: Actual): ConstitutionGuardedReplayRow {
  const market = marketFor(id);
  return {
    id,
    home: "Home",
    away: "Away",
    kickoffAt: "2025-01-01T15:00:00.000Z",
    predictionAt: "2025-01-01T14:30:00.000Z",
    actual,
    homeXg: 1.4,
    awayXg: 1.1,
    market,
    features: {
      values: Array.from({ length: 13 }, () => 0),
      homeXg: 1.4,
      awayXg: 1.1,
      market,
      observationAudit: [],
    },
    split: "untouched_holdout",
  };
}

function pickFor(scoreline: string): ConstitutionGuardedPick {
  const [home, away] = scoreline.split("-").map(Number);
  const outcome: V6Outcome = home > away ? "H" : home < away ? "A" : "D";
  return {
    scoreline,
    outcome,
    exactProbability: 0.1,
    homeMean: 1.4,
    awayMean: 1.1,
    modelOutcomeProbability: 0.4,
    marketProbability: 0.4,
    blendedProbability: 0.4,
    modelOutcomeProbabilities: { H: 0.4, D: 0.3, A: 0.3 },
    marketOutcomeProbabilities: { H: 0.4, D: 0.3, A: 0.3 },
    blendedOutcomeProbabilities: { H: 0.4, D: 0.3, A: 0.3 },
    expectedPoints: 5,
    rho: -0.1,
    tailProbability: 0,
  };
}

describe("Constitution-Guarded paired replay", () => {
  it("scores both arms on the same rows and reports paired uncertainty", () => {
    const rows = [rowFor("a", [2, 1]), rowFor("b", [1, 1])];
    const predictions = new Map([["a", "2-1"], ["b", "2-1"]]);
    const scored = scoreConstitutionGuardedRows(rows, (row) => {
      const scoreline = predictions.get(row.id);
      return scoreline ? pickFor(scoreline) : null;
    });
    const report = compareConstitutionGuardedRows(scored);
    expect(report.fixtures).toBe(2);
    expect(report.fixtureIds).toEqual(["a", "b"]);
    expect(report.ml.totalPoints).toBe(20);
    expect(report.ml.exactHits).toBe(1);
    expect(report.points.fixtures).toBe(2);
    expect(report.points.ci95).not.toBeNull();
    expect(report.exact.mcNemarPValue).toBeGreaterThanOrEqual(0);
    expect(report.outcome.mcNemarPValue).toBeGreaterThanOrEqual(0);
    expect(summarizeV6Rows(rows)).toEqual(report.v6);
  });

  it("does not silently substitute a missing ML prediction", () => {
    const rows = [rowFor("a", [2, 1])];
    expect(() => scoreConstitutionGuardedRows(rows, () => null)).toThrow(/prediction unavailable/);
  });
});
