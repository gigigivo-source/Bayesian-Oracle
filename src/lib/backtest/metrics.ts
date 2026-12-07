import type { CanonicalMatchStats } from "../data/types";
import type { MatchResult } from "../settlement/evaluate";
import { evaluateLegDetailed } from "../settlement/evaluate";
import type { Market } from "../engine/types";
import type { FixtureLite } from "../espn";
import type { HistoricalOddsQuote } from "./ingestion";
import { applyRealMarketPrices } from "../engine/oracleOdds";

export type SettledBacktestOutcome = "won" | "lost" | "push";

export interface BacktestFinancialEntry {
  outcome: SettledBacktestOutcome;
  stake_units: number;
  /** Odds actually available when the bet was placed; closing odds are only for CLV. */
  entry_odds: number;
}

export interface BacktestFinancialMetrics {
  settled_bets: number;
  wins: number;
  losses: number;
  pushes: number;
  total_stake_units: number;
  net_profit_units: number;
  /** Net profit / total stake, in percent. Null when no bets were settled. */
  roi_pct: number | null;
  /** Flat-stake yield = net profit / total stake, in percent. */
  yield_pct: number | null;
  /** Mean odds-based CLV across qualified picks with comparable prices. */
  average_clv_pct: number | null;
  clv_samples: number;
}

export interface BacktestPickDescriptor {
  name: string;
  selection: string;
}

export interface BacktestMatchResult extends MatchResult {}

/**
 * Return the actual historical quote for a market selection using the same
 * market/selection/line matcher as the live Oracle odds overlay.
 */
export function bestMatchingQuote(
  market: Pick<Market, "name" | "selection" | "family">,
  quotes: readonly HistoricalOddsQuote[],
  homeTeam: string,
  awayTeam: string,
): HistoricalOddsQuote | null {
  let best: HistoricalOddsQuote | null = null;
  for (const quote of quotes) {
    const probe = {
      id: "backtest-price-probe",
      name: market.name,
      family: market.family,
      selection: market.selection,
      hitRate: 0.5,
      ciLower: 0.5,
      ciUpper: 0.5,
      ciWidth: 0,
      fairOddsBest: 2,
      fairOddsWorst: 2,
      mqs: 0,
      grade: "D" as const,
      confidence: "LOW" as const,
      disagreementIndex: 0,
      rejected: false,
      niche: false,
    } satisfies Market;
    const price = {
      source: quote.source,
      bookmaker: quote.bookmaker,
      marketLabel: quote.market_label,
      selection: quote.selection,
      line: quote.line,
      decimalOdds: quote.decimal_odds,
    };
    if (applyRealMarketPrices([probe], [price], homeTeam, awayTeam) === 0) continue;
    if (!best || quote.decimal_odds > best.decimal_odds) best = quote;
  }
  return best;
}

/**
 * Select the latest quote per source/book/market/selection/line at the chosen
 * information cutoff. This prevents an earlier, stale high price from leaking
 * into the replay when a later quote had already moved before prediction time.
 */
export function latestQuotesByMarket(
  quotes: readonly HistoricalOddsQuote[],
): HistoricalOddsQuote[] {
  const keyFor = (quote: HistoricalOddsQuote) => JSON.stringify([
    quote.source,
    quote.bookmaker,
    quote.market_label.trim().toLowerCase(),
    quote.selection.trim().toLowerCase(),
    quote.line,
  ]);
  const latest = new Map<string, HistoricalOddsQuote>();
  for (const quote of quotes) {
    const key = keyFor(quote);
    const current = latest.get(key);
    if (!current || Date.parse(quote.observed_at) > Date.parse(current.observed_at)) {
      latest.set(key, quote);
    }
  }
  return [...latest.values()].sort((a, b) =>
    a.market_label.localeCompare(b.market_label) ||
    a.selection.localeCompare(b.selection) ||
    (a.line ?? Number.NEGATIVE_INFINITY) - (b.line ?? Number.NEGATIVE_INFINITY) ||
    a.source.localeCompare(b.source) ||
    (a.bookmaker ?? "").localeCompare(b.bookmaker ?? ""),
  );
}

/** Compare decimal prices: positive means the decision price beat the close. */
export function calculateClvPercent(entryOdds: number, closingOdds: number): number {
  if (!Number.isFinite(entryOdds) || entryOdds <= 1 ||
    !Number.isFinite(closingOdds) || closingOdds <= 1) {
    throw new Error("CLV requires finite decimal odds greater than 1.");
  }
  return round(((entryOdds / closingOdds) - 1) * 100, 4);
}

/**
 * Settle a qualified pick from the actual result/box score. Unsupported markets
 * and unavailable result statistics return null rather than being guessed.
 */
export function settlePickFromResult(
  pick: BacktestPickDescriptor,
  result: BacktestMatchResult,
  stats: CanonicalMatchStats | null,
  nowMs: number,
): SettledBacktestOutcome | null {
  const evaluated = evaluateLegDetailed(
    { marketName: pick.name, selection: pick.selection },
    result,
    stats,
    { nowMs },
  );
  if (evaluated.outcome === "won" || evaluated.outcome === "lost") return evaluated.outcome;
  if (evaluated.outcome === "void" && evaluated.push) return "push";
  return null;
}

export function profitForEntry(entry: BacktestFinancialEntry): number {
  if (!Number.isFinite(entry.stake_units) || entry.stake_units <= 0) {
    throw new Error("Stake must be a positive finite number.");
  }
  if (!Number.isFinite(entry.entry_odds) || entry.entry_odds <= 1) {
    throw new Error("Entry odds must be finite decimal odds greater than 1.");
  }
  if (entry.outcome === "won") return entry.stake_units * (entry.entry_odds - 1);
  if (entry.outcome === "lost") return -entry.stake_units;
  return 0;
}

/**
 * Calculate flat-stake ROI/yield and mean CLV. In a flat-stake report ROI and
 * yield intentionally share the same denominator (total units risked).
 */
export function summarizeFinancialMetrics(
  entries: readonly BacktestFinancialEntry[],
  clvValues: readonly number[],
): BacktestFinancialMetrics {
  let wins = 0;
  let losses = 0;
  let pushes = 0;
  let stake = 0;
  let profit = 0;
  for (const entry of entries) {
    if (entry.outcome === "won") wins += 1;
    else if (entry.outcome === "lost") losses += 1;
    else pushes += 1;
    stake += entry.stake_units;
    profit += profitForEntry(entry);
  }
  for (const clv of clvValues) {
    if (!Number.isFinite(clv)) throw new Error("CLV samples must be finite numbers.");
  }
  const roi = stake > 0 ? round((profit / stake) * 100, 4) : null;
  const averageClv = clvValues.length > 0
    ? round(clvValues.reduce((total, value) => total + value, 0) / clvValues.length, 4)
    : null;

  return {
    settled_bets: entries.length,
    wins,
    losses,
    pushes,
    total_stake_units: round(stake, 4),
    net_profit_units: round(profit, 4),
    roi_pct: roi,
    yield_pct: roi,
    average_clv_pct: averageClv,
    clv_samples: clvValues.length,
  };
}

export function asFixtureLite(
  fixture: {
    id: string;
    league_slug: string;
    league_name: string;
    kickoff_at: string;
    home_team: string;
    away_team: string;
    neutral_site: boolean;
  },
  odds: FixtureLite["odds"] = null,
): FixtureLite {
  const team = (name: string, side: "home" | "away") => ({
    id: `${fixture.id}:${side}`,
    name,
    shortName: name,
    abbrev: name.slice(0, 3).toUpperCase(),
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: fixture.id,
    leagueSlug: fixture.league_slug,
    leagueName: fixture.league_name,
    date: fixture.kickoff_at,
    state: "pre",
    statusDetail: "Scheduled (historical point-in-time replay)",
    venue: null,
    home: team(fixture.home_team, "home"),
    away: team(fixture.away_team, "away"),
    neutralSite: fixture.neutral_site,
    odds,
  };
}

export function closingResultForFixture(
  fixture: { id: string; league_slug: string; kickoff_at: string; home_team: string; away_team: string },
  result: { home_score: number; away_score: number; goal_events?: readonly { team: "home" | "away"; minute: number }[] },
): BacktestMatchResult {
  return {
    eventId: fixture.id,
    leagueSlug: fixture.league_slug,
    date: fixture.kickoff_at,
    kickoffAt: fixture.kickoff_at,
    homeName: fixture.home_team,
    awayName: fixture.away_team,
    homeScore: result.home_score,
    awayScore: result.away_score,
    ...(result.goal_events ? { goals: result.goal_events.map((goal) => ({ ...goal })) } : {}),
  };
}

function round(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}
