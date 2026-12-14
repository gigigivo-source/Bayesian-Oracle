import { describe, expect, it } from "vitest";
import {
  hasDirectValueBetQuote,
  isReportableValueBet,
  summarizeValueBetRows,
  type ValueBetReportRow,
} from "./valueBetReporting";

function row(overrides: Partial<ValueBetReportRow> = {}): ValueBetReportRow {
  return {
    isPreMatch: true,
    marketName: "Total Goals O/U 2.5",
    bookProvider: "Trusted Book",
    bookOdds: 2,
    oracleProb: 0.6,
    valueEdge: 0.1,
    stake: 10,
    actualReturn: null,
    pnl: null,
    outcome: "pending",
    ...overrides,
  };
}

describe("named-book value-bet reporting", () => {
  it("requires a pre-match row, valid quote, and supported named provider", () => {
    expect(hasDirectValueBetQuote(row())).toBe(true);
    expect(hasDirectValueBetQuote(row({ isPreMatch: false }))).toBe(false);
    expect(hasDirectValueBetQuote(row({ bookProvider: "Bzzoiro Consensus" }))).toBe(false);
    expect(hasDirectValueBetQuote(row({ bookProvider: "The Odds API" }))).toBe(false);
    expect(hasDirectValueBetQuote(row({ bookOdds: 1 }))).toBe(false);
    expect(hasDirectValueBetQuote(row({ bookOdds: Number.NaN }))).toBe(false);
    expect(isReportableValueBet(row({ marketName: "Double Chance 1X" }))).toBe(false);
  });

  it("hides rows without provenance and recomputes edge from the validated quote", () => {
    const stats = summarizeValueBetRows([
      row({ bookOdds: 2, oracleProb: 0.6 }),
      row({ bookProvider: null, marketName: "Total Goals O/U 1.5" }),
      row({ marketName: "Double Chance X2" }),
    ]);

    expect(stats).toMatchObject({
      total: 1,
      withheld: 2,
      pending: 1,
      totalStaked: 0,
      totalReturns: 0,
      totalPnl: null,
      roi: null,
    });
    expect(stats.avgEdge).toBeCloseTo(10, 10);
  });

  it("uses audited cashflows only and treats a void as a stake refund, not a win/loss", () => {
    const stats = summarizeValueBetRows([
      row({ outcome: "won", stake: 10, actualReturn: 20, pnl: 10 }),
      row({ outcome: "lost", stake: 5, actualReturn: 0, pnl: -5 }),
      row({ outcome: "void", stake: 7, actualReturn: 7, pnl: 0 }),
      row({ outcome: "won", stake: 12, actualReturn: null, pnl: null }),
    ]);

    expect(stats).toMatchObject({
      total: 4,
      won: 2,
      lost: 1,
      void: 1,
      settled: 3,
      auditedSettled: 3,
      unauditedSettlements: 1,
      totalStaked: 15,
      totalReturns: 27,
      totalPnl: 5,
    });
    expect(stats.winRate).toBeCloseTo(200 / 3, 10);
    expect(stats.roi).toBeCloseTo(100 / 3, 10);
  });

  it("does not count settlement fields that contradict the void refund policy", () => {
    const stats = summarizeValueBetRows([
      row({ outcome: "void", stake: 10, actualReturn: 0, pnl: 0 }),
      row({ outcome: "lost", stake: 10, actualReturn: 0, pnl: 0 }),
    ]);

    expect(stats).toMatchObject({
      void: 1,
      lost: 1,
      auditedSettled: 0,
      unauditedSettlements: 2,
      totalReturns: 0,
      totalPnl: null,
      roi: null,
    });
  });
});
