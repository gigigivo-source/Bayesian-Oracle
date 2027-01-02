import { describe, expect, it } from "vitest";
import { invalidCacheRowIndexes, validCacheRow } from "./cacheRowValidation";

const baseRow = {
  fixtureHome: "Arsenal",
  fixtureAway: "Ipswich Town",
  fixtureKickoff: "2026-12-26T15:00:00.000Z",
  bookmaker: "Bet365",
  marketLabel: "h2h",
  line: null,
  selection: "Home",
  odds: 2.1,
};

describe("cached real-odds row validation", () => {
  it("accepts the provider's nullable totals line", () => {
    expect(validCacheRow({ ...baseRow, marketLabel: "totals", selection: "Over", line: null })).toBe(true);
    expect(validCacheRow({ ...baseRow, marketLabel: "totals", selection: "Under", line: 2.5 })).toBe(true);
  });

  it("rejects malformed market rows and non-finite prices", () => {
    expect(validCacheRow({ ...baseRow, line: 2.5 })).toBe(false);
    expect(validCacheRow({ ...baseRow, marketLabel: "totals", selection: "Over", line: "2.5" })).toBe(false);
    expect(validCacheRow({ ...baseRow, odds: 1 })).toBe(false);
    expect(validCacheRow({ ...baseRow, odds: Number.NaN })).toBe(false);
    expect(validCacheRow({ ...baseRow, fixtureKickoff: "not-a-date" })).toBe(false);
  });

  it("reports invalid array indexes and fails closed for non-arrays", () => {
    const valid = { ...baseRow };
    const invalid = { ...baseRow, selection: "Not a selection" };
    expect(invalidCacheRowIndexes([valid, invalid, valid])).toEqual([1]);
    expect(invalidCacheRowIndexes({ rows: [valid] })).toBeNull();
    expect(invalidCacheRowIndexes(null)).toBeNull();
  });
});
