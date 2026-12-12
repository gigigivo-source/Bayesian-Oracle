import type { CanonicalMatchStats } from "../data/types";
import type { MatchResult } from "../settlement/evaluate";
import { evaluateLegDetailed } from "../settlement/evaluate";
import type { Market } from "../engine/types";
import type { FixtureLite } from "../espn";
import type { HistoricalOddsQuote } from "./ingestion";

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

function normalizedWords(value: string): string[] {
  return value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
    .filter((word) => word && !["fc", "cf", "sc", "afc", "the"].includes(word));
}

function containsTeam(value: string, team: string): boolean {
  const haystack = normalizedWords(value);
  const needle = normalizedWords(team);
  return needle.length > 0 && haystack.some((_, start) =>
    needle.every((word, offset) => haystack[start + offset] === word),
  );
}

function sideFor(value: string, homeTeam: string, awayTeam: string): "home" | "away" | "draw" | null {
  const normalized = normalizedWords(value).join("");
  if (normalized === "draw" || normalized === "x") return "draw";
  if (["home", "1", "homewin"].includes(normalized)) return "home";
  if (["away", "2", "awaywin"].includes(normalized)) return "away";
  const isHome = containsTeam(value, homeTeam);
  const isAway = containsTeam(value, awayTeam);
  return isHome === isAway ? null : isHome ? "home" : "away";
}

function marketKind(label: string): "h2h" | "totals" | "corners" | "btts" | "double_chance" | "draw_no_bet" | null {
  const compact = normalizedWords(label).join("");
  if (["h2h", "1x2", "matchwinner", "matchresult", "moneyline"].includes(compact)) return "h2h";
  if (/btts|bothteams(?:to)?score/.test(compact)) return "btts";
  if (/doublechance|^dc$/.test(compact)) return "double_chance";
  if (/drawnobet|^dnb$/.test(compact)) return "draw_no_bet";
  if (compact === "totals" || /^(?:overunder\d+|goalsoverunder\d*|totalgoals\d*)$/.test(compact)) return "totals";
  if (["totalcorners", "corners"].includes(compact)) return "corners";
  return null;
}

function selectionFor(
  value: string,
  kind: NonNullable<ReturnType<typeof marketKind>>,
  homeTeam: string,
  awayTeam: string,
): string | null {
  const words = normalizedWords(value);
  const compact = words.join("");
  if (kind === "h2h" || kind === "draw_no_bet") {
    const side = sideFor(value, homeTeam, awayTeam);
    return kind === "draw_no_bet" && side === "draw" ? null : side;
  }
  if (kind === "double_chance") {
    if (["1x", "homeordraw"].includes(compact)) return "home_draw";
    if (["12", "1/2", "homeoraway"].includes(compact)) return "home_away";
    if (["x2", "draworaway"].includes(compact)) return "draw_away";
    const side = sideFor(value, homeTeam, awayTeam);
    const hasDraw = words.includes("draw") || words.includes("x");
    const hasHome = side === "home" || words.includes("home") || containsTeam(value, homeTeam);
    const hasAway = side === "away" || words.includes("away") || containsTeam(value, awayTeam);
    if (hasHome && hasDraw && !hasAway) return "home_draw";
    if (hasHome && hasAway && !hasDraw) return "home_away";
    if (hasDraw && hasAway && !hasHome) return "draw_away";
    return null;
  }
  if (kind === "btts") return compact === "yes" ? "yes" : compact === "no" ? "no" : null;
  return compact.startsWith("over") ? "over" : compact.startsWith("under") ? "under" : null;
}

function marketTarget(market: Pick<Market, "name" | "selection">, homeTeam: string, awayTeam: string) {
  const name = market.name.toLowerCase();
  let kind: NonNullable<ReturnType<typeof marketKind>> | null = null;
  let line: number | null = null;
  if (name.includes("double chance")) kind = "double_chance";
  else if (name.includes("draw no bet")) kind = "draw_no_bet";
  else if (name.includes("match result") || name.includes("1x2")) kind = "h2h";
  else if (/both teams to score|btts/i.test(name)) kind = "btts";
  else if (/^total goals o\/u\b/i.test(name)) kind = "totals";
  else if (/^total corners o\/u\b/i.test(name)) kind = "corners";
  if (kind === "totals" || kind === "corners") {
    const lineText = market.name.match(/o\/u\s+(\d+(?:\.\d+)?)/i)?.[1];
    line = lineText === undefined ? null : Number(lineText);
  }
  const selection = kind ? selectionFor(market.selection, kind, homeTeam, awayTeam) : null;
  return kind && selection && ((kind !== "totals" && kind !== "corners") || (line !== null && Number.isFinite(line)))
    ? { kind, selection, line }
    : null;
}

/** Return the best actual historical quote matching a market and selection. */
export function bestMatchingQuote(
  market: Pick<Market, "name" | "selection" | "family">,
  quotes: readonly HistoricalOddsQuote[],
  homeTeam: string,
  awayTeam: string,
): HistoricalOddsQuote | null {
  const target = marketTarget(market, homeTeam, awayTeam);
  if (!target) return null;
  const candidates = quotes.filter((quote) => {
    if (!Number.isFinite(quote.decimal_odds) || quote.decimal_odds <= 1) return false;
    const kind = marketKind(quote.market_label);
    if (kind !== target.kind) return false;
    if (selectionFor(quote.selection, kind, homeTeam, awayTeam) !== target.selection) return false;
    if (target.line === null) return quote.line === null;
    return quote.line !== null && Math.abs(quote.line - target.line) < 0.001;
  });
  return [...candidates].sort((a, b) => b.decimal_odds - a.decimal_odds)[0] ?? null;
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
