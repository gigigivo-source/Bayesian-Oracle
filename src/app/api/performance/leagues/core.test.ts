import { describe, expect, it } from "vitest";
import { buildMetrics } from "./core";

type LeagueAccumulator = Parameters<typeof buildMetrics>[0];

function accumulator(overrides: Partial<LeagueAccumulator> = {}): LeagueAccumulator {
  return {
    slug: "eng.1",
    name: "Premier League",
    region: "England",
    picks: [],
    valueBets: [],
    slips: [],
    ...overrides,
  };
}

describe("league financial metrics", () => {
  it("reports P&L as unavailable when the league has only un-staked picks", () => {
    const metrics = buildMetrics(accumulator({
      picks: [{
        pick: { name: "Total Goals O/U 2.5", selection: "Over 2.5", outcome: "HIT" },
        match: "Arsenal vs Chelsea",
        matchDate: "2026-12-12",
        createdAt: "2026-12-12T12:00:00.000Z",
      }],
    }), 30);

    expect(metrics.totalStake).toBe(0);
    expect(metrics.totalPnl).toBeNull();
    expect(metrics.last7DaysPnl).toBeNull();
    expect(metrics.last30DaysPnl).toBeNull();
    expect(metrics.roi).toBeNull();
  });

  it("does not treat pending stake as a realized zero-P&L result", () => {
    const metrics = buildMetrics(accumulator({
      valueBets: [{
        date: "2026-12-12",
        stake: 10,
        odds: 2,
        prob: 0.6,
        pnl: null,
        outcome: "pending",
        match: "Arsenal vs Chelsea",
        market: "Total Goals O/U 2.5",
        selection: "Over 2.5",
      }],
    }), 30);

    expect(metrics.totalStake).toBe(10);
    expect(metrics.totalPnl).toBeNull();
    expect(metrics.last7DaysPnl).toBeNull();
    expect(metrics.roi).toBeNull();
  });

  it("preserves a real break-even result as zero once a staked product settles", () => {
    const metrics = buildMetrics(accumulator({
      valueBets: [{
        date: new Date().toISOString().slice(0, 10),
        stake: 10,
        odds: 1,
        prob: 1,
        pnl: 0,
        outcome: "won",
        match: "Arsenal vs Chelsea",
        market: "Match Result",
        selection: "Arsenal",
      }],
    }), 30);

    expect(metrics.totalStake).toBe(10);
    expect(metrics.totalPnl).toBe(0);
    expect(metrics.last7DaysPnl).toBe(0);
    expect(metrics.last30DaysPnl).toBe(0);
    expect(metrics.roi).toBe(0);
  });
});
