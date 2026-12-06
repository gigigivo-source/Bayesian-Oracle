import { describe, expect, it } from "vitest";
import { formatStat } from "./utils";

describe("formatStat", () => {
  it("formats finite numbers", () => {
    expect(formatStat(12.345, 2)).toBe("12.35");
    expect(formatStat(-1.234, 1)).toBe("-1.2");
  });

  it("returns the fallback for missing and invalid values", () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, "", "   ", "not a number"]) {
      expect(formatStat(value, 2, "—")).toBe("—");
    }
  });

  it("formats numeric strings and uses a valid precision", () => {
    expect(formatStat("4.25", 1)).toBe("4.3");
    expect(formatStat(4.25, -1)).toBe("4.25");
    expect(formatStat(4.25, 101)).toBe("4.25");
  });
});
