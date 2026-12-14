import { commonBookmakerName } from "@/lib/engine/accumulatorPricing";
import { isDoubleChanceMarket } from "@/lib/engine/unsupportedMarkets";

export interface ValueBetReportRow {
  isPreMatch?: boolean | null;
  marketName?: string | null;
  bookProvider?: string | null;
  bookOdds: number;
  oracleProb: number;
  valueEdge?: number | null;
  stake?: number | null;
  actualReturn?: number | null;
  pnl?: number | null;
  outcome: string;
}

export interface ValueBetReportStats {
  /** Rows with a trusted pre-match named-book quote, excluding withheld DC. */
  total: number;
  /** Rows omitted because quote lineage is missing/unsupported or market withheld. */
  withheld: number;
  unauditedSettlements: number;
  won: number;
  lost: number;
  void: number;
  pending: number;
  settled: number;
  auditedSettled: number;
  winRate: number;
  roi: number | null;
  totalStaked: number;
  totalReturns: number;
  totalPnl: number | null;
  avgEdge: number;
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function closeMoney(a: number, b: number): boolean {
  return Math.abs(a - b) <= 0.011;
}

export function hasAuditedValueBetCashflow(row: ValueBetReportRow): boolean {
  if (
    !validNumber(row.stake) || row.stake < 0 ||
    !validNumber(row.actualReturn) || row.actualReturn < 0 ||
    !validNumber(row.pnl)
  ) return false;

  if (row.outcome === "won") {
    return closeMoney(row.actualReturn, row.stake * row.bookOdds) &&
      closeMoney(row.pnl, row.actualReturn - row.stake);
  }
  if (row.outcome === "lost") {
    return closeMoney(row.actualReturn, 0) && closeMoney(row.pnl, -row.stake);
  }
  if (row.outcome === "void") {
    return closeMoney(row.actualReturn, row.stake) && closeMoney(row.pnl, 0);
  }
  return false;
}

/** A cash-tracked value bet needs a trusted pre-kickoff row and named book. */
export function hasDirectValueBetQuote(row: ValueBetReportRow): boolean {
  return row.isPreMatch === true &&
    validNumber(row.oracleProb) && row.oracleProb >= 0 && row.oracleProb <= 1 &&
    validNumber(row.bookOdds) && row.bookOdds > 1 &&
    commonBookmakerName([row.bookProvider]) !== null;
}

/** Only directly quoted, supported markets belong in value-bet reports. */
export function isReportableValueBet(row: ValueBetReportRow): boolean {
  return hasDirectValueBetQuote(row) && !isDoubleChanceMarket(row.marketName ?? "");
}

/**
 * Summarise only rows with direct named-book provenance. EV/edge is recomputed
 * from the stored model probability and validated quote. Realised cashflows are
 * read exclusively from stored settlement values that match the win/loss/void
 * cashflow rules; no odds-based fallback is permitted when values are missing
 * or inconsistent. Void refunds are included in cash returns and have zero
 * P&L, but are excluded from ROI stake and hit-rate samples.
 */
export function summarizeValueBetRows(rows: readonly ValueBetReportRow[]): ValueBetReportStats {
  const verified = rows.filter(isReportableValueBet);
  const won = verified.filter((row) => row.outcome === "won");
  const lost = verified.filter((row) => row.outcome === "lost");
  const voids = verified.filter((row) => row.outcome === "void");
  const pending = verified.filter((row) => row.outcome === "pending");
  const settled = [...won, ...lost];
  const financiallySettled = [...settled, ...voids];
  const audited = financiallySettled.filter(hasAuditedValueBetCashflow);
  const roiRows = audited.filter((row) => row.outcome === "won" || row.outcome === "lost");
  const totalStaked = roiRows.reduce((sum, row) => sum + row.stake!, 0);
  const totalReturns = audited.reduce((sum, row) => sum + row.actualReturn!, 0);
  const totalPnl = audited.length > 0
    ? audited.reduce((sum, row) => sum + row.pnl!, 0)
    : null;
  const avgEdge = verified.length > 0
    ? verified.reduce((sum, row) => sum + row.oracleProb - 1 / row.bookOdds, 0) / verified.length
    : 0;

  return {
    total: verified.length,
    withheld: rows.length - verified.length,
    unauditedSettlements: financiallySettled.length - audited.length,
    won: won.length,
    lost: lost.length,
    void: voids.length,
    pending: pending.length,
    settled: settled.length,
    auditedSettled: audited.length,
    winRate: settled.length > 0 ? (won.length / settled.length) * 100 : 0,
    roi: totalPnl !== null && totalStaked > 0 ? (totalPnl / totalStaked) * 100 : null,
    totalStaked,
    totalReturns,
    totalPnl,
    avgEdge: avgEdge * 100,
  };
}
