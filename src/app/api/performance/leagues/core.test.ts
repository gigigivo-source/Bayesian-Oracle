import { describe, expect, it } from "vitest";
import { buildBets, buildMetrics, groupRecords } from "./core";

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

  it("reports only named-book value bets and excludes unaudited cashflows from P&L", () => {
    const date = new Date().toISOString().slice(0, 10);
    const base = {
      eventId: "evt-1",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      match: "Arsenal vs Chelsea",
      matchDate: date,
      marketName: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      oracleProb: 0.6,
      bookOdds: 2,
      bookProvider: "Trusted Book",
      valueEdge: 0.1,
      stake: 10,
      outcome: "won",
      actualReturn: 20,
      pnl: 10,
      isPreMatch: true,
      rankingMode: "D",
    };
    const rawRows = [
      // The unsupported B row must not hide the reportable D quote.
      { ...base, rankingMode: "B", bookProvider: null },
      { ...base, id: 2 },
      // A settled label with contradictory returns remains visible as an
      // outcome but must not contribute realized cashflow metrics.
      {
        ...base,
        id: 3,
        eventId: "evt-2",
        marketName: "Total Goals O/U 3.5",
        selection: "Over 3.5",
        actualReturn: 0,
        pnl: 0,
      },
      { ...base, id: 4, eventId: "evt-3", bookProvider: "Bzzoiro Consensus" },
      { ...base, id: 5, eventId: "evt-4", marketName: "Double Chance 1X" },
      { ...base, id: 6, eventId: "evt-5", isPreMatch: false },
    ];

    const groups = groupRecords(
      [],
      rawRows as unknown as Parameters<typeof groupRecords>[1],
      [],
    );
    const league = groups.get("eng.1")!;
    const metrics = buildMetrics(league, 30);
    const valueBetRows = buildBets(league).filter((row) => row.source === "valueBet");

    expect(valueBetRows).toHaveLength(2);
    expect(valueBetRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ market: "Total Goals O/U 2.5", pnl: 10 }),
      expect.objectContaining({ market: "Total Goals O/U 3.5", pnl: null }),
    ]));
    expect(metrics).toMatchObject({
      totalWins: 2,
      totalStake: 20,
      totalPnl: 10,
      roi: 100,
      sourceBreakdown: { valueBets: { total: 2, wins: 2, losses: 0 } },
    });
  });

  it("uses audited accumulator payouts and excludes refunded void stake from ROI and hit-rate samples", () => {
    const createdAt = new Date();
    const rows = [
      {
        id: 41,
        trackingKey: "book-v1:partial-void",
        leagueSlug: "eng.1",
        competitionName: "Premier League",
        name: "Partial void win",
        picks: [
          { odds: 1.8, bookOdds: 1.8, oddsSource: "book", bookProvider: "Trusted Book" },
          { odds: 2.1, bookOdds: 2.1, oddsSource: "book", bookProvider: "Trusted Book" },
        ],
        combinedOdds: 4.2,
        combinedProb: 0.3,
        stake: 20,
        status: "won",
        createdAt,
        isPreMatch: true,
        rankingMode: "C",
        settlement: { status: "won", combinedOdds: 1.75, stake: 20, returnAmount: 35, pnl: 15 },
      },
      {
        id: 42,
        trackingKey: "book-v1:full-void",
        leagueSlug: "eng.1",
        competitionName: "Premier League",
        name: "Full void refund",
        picks: [
          { odds: 1.8, bookOdds: 1.8, oddsSource: "book", bookProvider: "Trusted Book" },
          { odds: 2.1, bookOdds: 2.1, oddsSource: "book", bookProvider: "Trusted Book" },
        ],
        combinedOdds: 1,
        combinedProb: 0.2,
        stake: 15,
        status: "void",
        createdAt,
        isPreMatch: true,
        rankingMode: "C",
        settlement: { status: "void", combinedOdds: 1, stake: 15, returnAmount: 15, pnl: 0 },
      },
      {
        id: 43,
        trackingKey: "book-v1:pending",
        leagueSlug: "eng.1",
        competitionName: "Premier League",
        name: "Open slip",
        picks: [
          { odds: 1.8, bookOdds: 1.8, oddsSource: "book", bookProvider: "Trusted Book" },
          { odds: 2.1, bookOdds: 2.1, oddsSource: "book", bookProvider: "Trusted Book" },
        ],
        combinedOdds: 2,
        combinedProb: 0.4,
        stake: 40,
        status: "pending",
        createdAt,
        isPreMatch: true,
        rankingMode: "C",
        settlement: null,
      },
      {
        id: 44,
        leagueSlug: "eng.1",
        competitionName: "Premier League",
        name: "Legacy model-priced slip",
        picks: [{ odds: 1.8, oddsSource: "model_derived", fairOdds: 1.8 }],
        combinedOdds: 1.8,
        combinedProb: 0.5,
        stake: 10,
        status: "won",
        createdAt,
        isPreMatch: true,
        rankingMode: "C",
        settlement: { status: "won", combinedOdds: 1.8, stake: 10, returnAmount: 18, pnl: 8 },
      },
    ];
    const groups = groupRecords([], [], rows as unknown as Parameters<typeof groupRecords>[2]);
    const league = groups.get("eng.1")!;
    const metrics = buildMetrics(league, 30);
    const slipRows = buildBets(league).filter((row) => row.source === "slip");

    expect(slipRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ odds: 1.75, pnl: 15, result: "HIT" }),
      expect.objectContaining({ odds: 1, pnl: 0, result: "VOID" }),
    ]));
    expect(metrics).toMatchObject({
      totalWins: 1,
      totalLosses: 0,
      totalVoids: 1,
      totalPending: 1,
      settledBets: 1,
      totalStake: 60,
      totalPnl: 15,
      roi: 75,
      sourceBreakdown: { slips: { total: 3, wins: 1, losses: 0, voids: 1, pending: 1 } },
    });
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
