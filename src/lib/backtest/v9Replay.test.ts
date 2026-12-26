import { describe, expect, it } from "vitest";
import { CONSTITUTION_FEATURE_NAMES, type ConstitutionFeatureSet } from "./constitutionGuardedFeatures";
import {
  fitConstitutionGuardedModel,
  type ConstitutionTrainingRow,
} from "./constitutionGuardedModel";
import type { ArchivedDecisionMarket } from "./v6Archive";
import { selectV9Weight } from "./v9Selection";
import {
  compareV9Rows,
  scoreV9Rows,
  type V9ReplayRow,
} from "./v9Replay";

function syntheticRows(count = 40): ConstitutionTrainingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    features: Array.from({ length: CONSTITUTION_FEATURE_NAMES.length }, (_, feature) =>
      Math.sin((index + 1) * (feature + 1) * 0.17) * 0.3 + feature * 0.01),
    homeGoals: (index * 2 + 1) % 5,
    awayGoals: (index + 2) % 4,
  }));
}

function replayRow(id: string, actual: [number, number]): V9ReplayRow {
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

describe("V9 paired replay", () => {
  it("scores V6, V8, and V9 on the same rows and retains paired uncertainty", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const rows = [replayRow("one", [2, 0]), replayRow("two", [0, 0])];
    const scored = scoreV9Rows(rows, model, 0.65);
    const report = compareV9Rows(scored);
    expect(report.fixtures).toBe(2);
    expect(report.fixtureIds).toEqual(["one", "two"]);
    expect(report.v6.fixtures).toBe(2);
    expect(report.v8.fixtures).toBe(2);
    expect(report.v9.fixtures).toBe(2);
    expect(report.v6.totalPoints).toBe(scored.reduce((sum, row) => sum + row.v6Points, 0));
    expect(report.v8.totalPoints).toBe(scored.reduce((sum, row) => sum + row.v8Points, 0));
    expect(report.v9.totalPoints).toBe(scored.reduce((sum, row) => sum + row.v9Points, 0));
    expect(report.v9VsV8.points.fixtures).toBe(2);
    expect(report.v9VsV8.points.ci95).not.toBeNull();
  });

  it("does not let actual scores change V9 or V8 predictions", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const first = scoreV9Rows([replayRow("same", [2, 0])], model, 0.65)[0]!;
    const second = scoreV9Rows([replayRow("same", [0, 2])], model, 0.65)[0]!;
    expect(second.v9.scoreline).toBe(first.v9.scoreline);
    expect(second.v9.expectedPoints).toBe(first.v9.expectedPoints);
    expect(second.v8.scoreline).toBe(first.v8.scoreline);
    expect(second.v6.scoreline).toBe(first.v6.scoreline);
  });

  it("selects from the frozen grid using only the supplied validation rows", () => {
    const model = fitConstitutionGuardedModel(syntheticRows(), { ridgeLambda: 10 });
    const rows = [replayRow("one", [2, 0]), replayRow("two", [0, 0])];
    const selection = selectV9Weight(rows, model);
    expect(selection.candidates).toHaveLength(101);
    expect(selection.selectedV6Weight).toBeGreaterThanOrEqual(0);
    expect(selection.selectedV6Weight).toBeLessThanOrEqual(1);
    expect(selection.selectedMlWeight).toBeCloseTo(1 - selection.selectedV6Weight, 12);
    expect(selection.selectedValidationReport.fixtures).toBe(2);
  });
});
