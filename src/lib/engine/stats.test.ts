import { describe, expect, it } from "vitest";
import {
  betaBinomOver,
  betaBinomUnder,
  negBinomOver,
  negBinomUnder,
  negBinomPmf,
  poissonCdf,
  poissonOver,
  poissonUnder,
  poissonSf,
} from "./stats";

describe("count over/under tail helpers", () => {
  it("uses a strict greater-than threshold for integer Poisson lines", () => {
    const lambda = 1.4;

    expect(poissonOver(2, lambda)).toBeCloseTo(poissonSf(3, lambda), 12);
    expect(poissonOver(2, lambda)).not.toBeCloseTo(poissonSf(2, lambda), 12);
    expect(poissonUnder(2, lambda)).toBeCloseTo(poissonCdf(1, lambda), 12);
    // Existing half-point markets retain P(X > 2.5) = P(X >= 3).
    expect(poissonOver(2.5, lambda)).toBeCloseTo(poissonSf(3, lambda), 12);
    expect(poissonUnder(2.5, lambda)).toBeCloseTo(poissonCdf(2, lambda), 12);
  });

  it("uses the same strict threshold for negative-binomial lines", () => {
    const mean = 2;
    const size = 6;
    const strictTail = 1 - [0, 1, 2].reduce(
      (sum, k) => sum + negBinomPmf(k, mean, size),
      0,
    );

    expect(negBinomOver(2, mean, size)).toBeCloseTo(strictTail, 12);
    expect(negBinomOver(2.5, mean, size)).toBeCloseTo(strictTail, 12);
    const underThroughOne = negBinomPmf(0, mean, size) + negBinomPmf(1, mean, size);
    const underThroughTwo = underThroughOne + negBinomPmf(2, mean, size);
    expect(negBinomUnder(2, mean, size)).toBeCloseTo(underThroughOne, 12);
    expect(negBinomUnder(2.5, mean, size)).toBeCloseTo(underThroughTwo, 12);
  });

  it("excludes the equality mass for integer beta-binomial lines", () => {
    // Beta(1, 1) with two trials gives a uniform distribution over 0, 1, 2.
    // Thus P(X > 2) = 0 and P(X > 1) = P(X > 1.5) = 1/3.
    expect(betaBinomOver(2, 1, 2, 2)).toBeCloseTo(0, 12);
    expect(betaBinomOver(1, 1, 2, 2)).toBeCloseTo(1 / 3, 12);
    expect(betaBinomOver(1.5, 1, 2, 2)).toBeCloseTo(1 / 3, 12);
    expect(betaBinomUnder(2, 1, 2, 2)).toBeCloseTo(2 / 3, 12);
    expect(betaBinomUnder(1, 1, 2, 2)).toBeCloseTo(1 / 3, 12);
    expect(betaBinomUnder(1.5, 1, 2, 2)).toBeCloseTo(2 / 3, 12);
  });
});
