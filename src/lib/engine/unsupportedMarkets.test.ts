import { describe, expect, it } from "vitest";
import type { EngineResult, Market } from "./types";
import {
  DOUBLE_CHANCE_WITHHELD_REASON,
  isDoubleChanceMarket,
  withoutDoubleChancePicks,
  withoutUnsupportedDoubleChance,
} from "./unsupportedMarkets";

function market(name: string, family = "Result", rejected = false): Market {
  return {
    id: name,
    name,
    family,
    selection: "Home or Draw",
    hitRate: 0.7,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    fairOdds: 1 / 0.7,
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "UNRATED",
    confidence: "MEDIUM",
    disagreementIndex: null,
    rejected,
    niche: false,
  };
}

function prediction(): EngineResult {
  const dc = market("Double Chance 1X");
  const rejectedDc = market("Double Chance X2", "Result", true);
  const goals = market("Total Goals O/U 2.5", "Goals");
  const corners = market("Total Corners O/U 8.5", "Corners");
  return {
    match: {} as EngineResult["match"],
    input: {} as EngineResult["input"],
    lambdas: {},
    agents: [],
    markets: [dc, goals, rejectedDc, corners],
    top1: [dc],
    top3: [dc, goals, rejectedDc],
    top5: [dc, goals, rejectedDc, corners],
    top10: [dc, goals, rejectedDc, corners],
    safeMode: [dc, goals],
    ultraSafe: [dc],
    rejected: [rejectedDc],
    familyCounts: { Result: 2, Goals: 1, Corners: 1 },
    totalMarkets: 4,
    qualifiedMarkets: 3,
    calibrationNotes: ["existing"],
    generatedAt: "2026-12-12T00:00:00.000Z",
  };
}

describe("unsupported Double Chance markets", () => {
  it("detects Double Chance labels and filters serialized rows in order", () => {
    expect(isDoubleChanceMarket("Double Chance 1X")).toBe(true);
    expect(isDoubleChanceMarket("double chance X2")).toBe(true);
    expect(isDoubleChanceMarket("Total Corners O/U 12.5")).toBe(false);
    expect(withoutDoubleChancePicks([
      { name: "Double Chance 12", odds: 2.8 },
      { name: "Total Goals O/U 2.5", odds: 1.7 },
    ])).toEqual([{ name: "Total Goals O/U 2.5", odds: 1.7 }]);
  });

  it("removes DC from every recommendation tier and rebuilds counts", () => {
    const result = withoutUnsupportedDoubleChance(prediction());
    expect(result.markets.map((item) => item.name)).toEqual([
      "Total Goals O/U 2.5",
      "Total Corners O/U 8.5",
    ]);
    expect(result.top1.map((item) => item.name)).toEqual(["Total Goals O/U 2.5"]);
    expect(result.top3.map((item) => item.name)).toEqual([
      "Total Goals O/U 2.5",
      "Total Corners O/U 8.5",
    ]);
    expect(result.top10.map((item) => item.name)).toEqual([
      "Total Goals O/U 2.5",
      "Total Corners O/U 8.5",
    ]);
    expect(result.safeMode.every((item) => !isDoubleChanceMarket(item))).toBe(true);
    expect(result.ultraSafe).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.familyCounts).toEqual({ Goals: 1, Corners: 1 });
    expect(result.totalMarkets).toBe(2);
    expect(result.qualifiedMarkets).toBe(2);
    expect(result.calibrationNotes).toEqual(["existing", DOUBLE_CHANCE_WITHHELD_REASON]);
  });

  it("sanitizes unsupported ranked tiers even when the market catalogue is inconsistent", () => {
    const original = prediction();
    original.markets = original.markets.filter((item) => !isDoubleChanceMarket(item));

    const result = withoutUnsupportedDoubleChance(original);

    expect(result).not.toBe(original);
    expect(result.top1.every((item) => !isDoubleChanceMarket(item))).toBe(true);
    expect(result.top3.every((item) => !isDoubleChanceMarket(item))).toBe(true);
    expect(result.top5.every((item) => !isDoubleChanceMarket(item))).toBe(true);
    expect(result.top10.every((item) => !isDoubleChanceMarket(item))).toBe(true);
  });

  it("filters unsupported markets from the informational Rank-Only tier too", () => {
    const original = prediction();
    original.markets = [];
    original.top1 = [];
    original.top3 = [];
    original.top5 = [];
    original.top10 = [];
    original.safeMode = [];
    original.ultraSafe = [];
    original.rejected = [];
    original.rankOnlyMarkets = [market("Double Chance 1X"), market("Total Goals O/U 2.5", "Goals")];

    const result = withoutUnsupportedDoubleChance(original);

    expect(result.rankOnlyMarkets?.map((item) => item.name)).toEqual(["Total Goals O/U 2.5"]);
  });

  it("returns the original prediction unchanged when no tier contains DC", () => {
    const original = prediction();
    original.markets = original.markets.filter((item) => !isDoubleChanceMarket(item));
    original.top1 = original.top1.filter((item) => !isDoubleChanceMarket(item));
    original.top3 = original.top3.filter((item) => !isDoubleChanceMarket(item));
    original.top5 = original.top5.filter((item) => !isDoubleChanceMarket(item));
    original.top10 = original.top10.filter((item) => !isDoubleChanceMarket(item));
    original.safeMode = original.safeMode.filter((item) => !isDoubleChanceMarket(item));
    original.ultraSafe = original.ultraSafe.filter((item) => !isDoubleChanceMarket(item));
    original.rejected = original.rejected.filter((item) => !isDoubleChanceMarket(item));
    const result = withoutUnsupportedDoubleChance(original);
    expect(result).toBe(original);
  });
});
