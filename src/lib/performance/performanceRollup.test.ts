import { describe, expect, it } from "vitest";
import {
  normalizePerformancePickOutcome,
  rollupPerformancePicks,
} from "./performanceRollup";

function picks(outcomes: Array<string | null | undefined>): Array<Record<string, unknown>> {
  return outcomes.map((outcome) => ({ name: "Market", selection: "Selection", outcome }));
}

describe("performance rollup contract", () => {
  it("keeps a terminal PUSH outside pending and accuracy", () => {
    const detail = picks([
      ...Array<string>(8).fill("HIT"),
      "MISS",
      "PUSH",
    ]);

    expect(rollupPerformancePicks(detail)).toEqual({
      totalPicks: 10,
      hits: 8,
      misses: 1,
      pending: 0,
      pushes: 1,
      voids: 0,
      invalid: 0,
      accuracy: 8 / 9,
    });
  });

  it("accounts for VOID without counting it as a loss or a pending pick", () => {
    const rollup = rollupPerformancePicks(picks(["HIT", "MISS", "VOID"]));

    expect(rollup).toMatchObject({
      totalPicks: 3,
      hits: 1,
      misses: 1,
      pending: 0,
      pushes: 0,
      voids: 1,
      invalid: 0,
      accuracy: 0.5,
    });
    expect(rollup.hits + rollup.misses + rollup.pending + rollup.pushes + rollup.voids)
      .toBe(rollup.totalPicks);
  });

  it("normalises case and surrounding whitespace without inventing aliases", () => {
    expect(normalizePerformancePickOutcome(" hit ")).toBe("HIT");
    expect(normalizePerformancePickOutcome("void")).toBe("VOID");
    expect(normalizePerformancePickOutcome("")).toBe("PENDING");
    expect(normalizePerformancePickOutcome(null)).toBe("PENDING");
    expect(normalizePerformancePickOutcome("WIN")).toBe("INVALID");
    expect(normalizePerformancePickOutcome(1)).toBe("INVALID");
  });

  it("keeps malformed outcomes visible instead of making a row look settled", () => {
    const rollup = rollupPerformancePicks([
      { outcome: "HIT" },
      { outcome: "NOT_A_RESULT" },
      null,
      { outcome: "" },
    ]);

    expect(rollup).toMatchObject({
      totalPicks: 4,
      hits: 1,
      misses: 0,
      pending: 3,
      pushes: 0,
      voids: 0,
      invalid: 2,
      accuracy: 1,
    });
    expect(rollup.pending).toBe(3);
  });

  it("returns null accuracy when only refunds or unresolved picks exist", () => {
    expect(rollupPerformancePicks(picks(["PUSH", "VOID", "PENDING"]))).toMatchObject({
      hits: 0,
      misses: 0,
      pending: 1,
      pushes: 1,
      voids: 1,
      accuracy: null,
    });
  });

  it("flags a non-array detail payload instead of silently treating it as empty valid data", () => {
    expect(rollupPerformancePicks({ outcome: "HIT" })).toMatchObject({
      totalPicks: 0,
      pending: 0,
      invalid: 1,
      accuracy: null,
    });
  });
});
