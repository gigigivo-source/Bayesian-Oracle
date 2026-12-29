import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES, type ConstitutionFeatureSet } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import type { ArchivedDecisionMarket } from "./v6Archive";
import { compareV8Rows, scoreV8Rows, type V8ReplayRow } from "./v8Replay";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

function replayRow(id: string, actual: [number, number]): V8ReplayRow {
  const odds = { home: 2.2, draw: 3.4, away: 3.1 };
  const market: ArchivedDecisionMarket = {
    fixtureId: id,
    bookmaker: "book",
    odds,
    probabilities: [0.45, 0.3, 0.25],
    overround: 1.07,
    observedAt: "2020-01-01T18:00:00.000Z",
    timestampBasis: "source-reported",
    source: "test",
  };
  const features: ConstitutionFeatureSet = {
    values: [...syntheticRows(1)[0]!.features],
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    observationAudit: [],
  };
  return {
    id,
    home: "Home",
    away: "Away",
    kickoffAt: "2020-01-01T20:00:00.000Z",
    predictionAt: "2020-01-01T18:00:00.000Z",
    actual,
    homeXg: 1.4,
    awayXg: 0.9,
    market,
    features,
    split: "non_epl_validation",
  };
}

describe("V8 paired replay", () => {
  it("scores V6 and V8 on the same rows and retains paired uncertainty", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const rows = [replayRow("one", [2, 0]), replayRow("two", [0, 0])];
    const scored = scoreV8Rows(rows, model);
    const report = compareV8Rows(scored);
    expect(report.fixtures).toBe(2);
    expect(report.fixtureIds).toEqual(["one", "two"]);
    expect(report.v6.fixtures).toBe(2);
    expect(report.v8.fixtures).toBe(2);
    expect(report.v6.totalPoints).toBe(scored.reduce((sum, row) => sum + row.v6Points, 0));
    expect(report.v8.totalPoints).toBe(scored.reduce((sum, row) => sum + row.v8Points, 0));
    expect(report.points.fixtures).toBe(2);
    expect(report.points.ci95).not.toBeNull();
  });

  it("does not let actual scores change a prediction", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const first = scoreV8Rows([replayRow("same", [2, 0])], model)[0]!;
    const second = scoreV8Rows([replayRow("same", [0, 2])], model)[0]!;
    expect(second.v8.scoreline).toBe(first.v8.scoreline);
    expect(second.v8.expectedPoints).toBe(first.v8.expectedPoints);
    expect(second.v6.scoreline).toBe(first.v6.scoreline);
  });

  it("rejects row-level xG or market values that diverge from the causal feature set", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const row = replayRow("same", [2, 0]);
    const otherMarket = {
      ...row.market,
      odds: { home: 3, draw: 4, away: 5 },
    };
    expect(() => scoreV8Rows([{ ...row, homeXg: 2.5 }], model)).toThrow(/input mismatch/i);
    expect(() => scoreV8Rows([{ ...row, market: otherMarket }], model)).toThrow(/input mismatch/i);
  });
});
