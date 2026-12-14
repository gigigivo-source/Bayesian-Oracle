import { describe, expect, it } from "vitest";
import { compareMetrics, emptyMetrics } from "./core";

describe("Correct Score backtest no-sample metrics", () => {
  it("uses unavailable metrics and no calibration buckets when no matches were scored", () => {
    const metrics = emptyMetrics();

    expect(metrics.matchesTested).toBe(0);
    expect(metrics.top1Accuracy).toBeNull();
    expect(metrics.top3Accuracy).toBeNull();
    expect(metrics.top5Accuracy).toBeNull();
    expect(metrics.meanAbsoluteError).toBeNull();
    expect(metrics.meanAbsoluteErrorTop3).toBeNull();
    expect(metrics.calibrationScore).toBeNull();
    expect(metrics.brierScore).toBeNull();
    expect(metrics.calibrationBuckets).toEqual([]);
    expect(compareMetrics(metrics, metrics)).toEqual([]);
  });
});
