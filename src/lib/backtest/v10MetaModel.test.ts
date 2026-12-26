import { describe, expect, it } from "vitest";
import {
  fitV10MetaModel,
  predictV10ScoreDistributions,
  type V10MetaTrainingExample,
  type V10ScoreClass,
} from "./v10MetaModel";
import { V10_WEIGHT_CANDIDATES } from "./v10Protocol";

function examples(): V10MetaTrainingExample[] {
  return Array.from({ length: 90 }, (_, index) => ({
    context: [
      Math.sin(index * 0.17),
      1 + (index % 9) * 0.2,
      0.35 + (index % 5) * 0.1,
      (index % 7) / 7,
      index % 2,
      (index % 11) / 11,
    ],
    scoreClasses: Array.from({ length: V10_WEIGHT_CANDIDATES.length }, (_, candidate) =>
      ((index + candidate * 2) % 3) as V10ScoreClass),
  }));
}

describe("V10 multinomial point-value meta-model", () => {
  it("fits converged normalized 0/10/20 distributions for every weight", () => {
    const rows = examples();
    const model = fitV10MetaModel(rows, V10_WEIGHT_CANDIDATES, 1);
    expect(model.converged).toBe(true);
    expect(model.models).toHaveLength(V10_WEIGHT_CANDIDATES.length);
    const distributions = predictV10ScoreDistributions(model, rows[0]!.context);
    expect(distributions).not.toBeNull();
    if (!distributions) throw new Error("expected distributions");
    expect(distributions).toHaveLength(V10_WEIGHT_CANDIDATES.length);
    for (const distribution of distributions) {
      expect(distribution.missProbability + distribution.outcomeOnlyProbability + distribution.exactProbability)
        .toBeCloseTo(1, 10);
      expect(distribution.expectedPoints).toBeCloseTo(
        10 * distribution.outcomeOnlyProbability + 20 * distribution.exactProbability,
        10,
      );
    }
  });

  it("rejects invalid context values", () => {
    const model = fitV10MetaModel(examples(), V10_WEIGHT_CANDIDATES, 1);
    expect(predictV10ScoreDistributions(model, [Number.NaN, 1, 0.5, 0.5, 1, 0.2])).toBeNull();
    expect(predictV10ScoreDistributions(model, [1, 2])).toBeNull();
  });
});
