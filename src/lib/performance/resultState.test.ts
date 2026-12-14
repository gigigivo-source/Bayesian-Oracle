import { describe, expect, it } from "vitest";
import { actualResultLabel, parseNonNegativeIntegerScore, verifiedActualScore } from "./resultState";

describe("actual result state", () => {
  it.each([
    [0, 0],
    ["0", 0],
    [" 0 ", 0],
    ["3", 3],
    ["3.0", 3],
    [null, null],
    ["", null],
    ["   ", null],
    ["3x", null],
    ["0x10", null],
    ["1e2", null],
    ["2.5", null],
    [-1, null],
    [1.2, null],
  ])("parses final score input %s without inventing a zero", (input, expected) => {
    expect(parseNonNegativeIntegerScore(input)).toBe(expected);
  });

  it("renders a provider-verified genuine 0-0 as a score", () => {
    const result = { actualResultStatus: "verified", homeScore: 0, awayScore: 0 };
    expect(verifiedActualScore(result)).toEqual({ homeScore: 0, awayScore: 0 });
    expect(actualResultLabel(result)).toBe("0-0");
  });

  it.each([
    ["pending", 0, 0, "Result pending"],
    ["unverified", 0, 0, "Score unverified"],
    ["unavailable", null, null, "Result unavailable"],
    ["verified", null, null, "Score unverified"],
  ])("does not expose unusable scores for %s", (status, homeScore, awayScore, label) => {
    const result = { actualResultStatus: status, homeScore, awayScore };
    expect(verifiedActualScore(result)).toBeNull();
    expect(actualResultLabel(result)).toBe(label);
  });
});
