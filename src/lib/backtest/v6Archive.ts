// Point-in-time archived bookmaker 1X2 markets for the V6 replay.
//
// HistoricalOddsQuote rows reference a fixture by id; they do not repeat club
// names. The replay therefore joins the OpenFootball spine to an archived
// fixture first (team names and final score are checked there), and this module
// only accepts quotes whose fixture_id is exactly that archived fixture. It
// never fuzzy-matches a club or turns an aggregate/null-bookmaker row into a
// bookmaker quote.

import { impliedProbabilities, type MatchOdds } from "../v4-predictor";
import type {
  HistoricalOddsQuote,
  HistoricalOddsTimestampBasis,
} from "./ingestion";

export interface ArchivedV6Fixture {
  id: string;
  kickoff_at: string;
  prediction_at: string;
  home_team: string;
  away_team: string;
}

export interface ArchivedDecisionMarket {
  fixtureId: string;
  bookmaker: string;
  odds: MatchOdds;
  /** De-vigged probabilities in Home/Draw/Away order. */
  probabilities: [number, number, number];
  overround: number;
  observedAt: string;
  timestampBasis: HistoricalOddsTimestampBasis;
  source: string;
  sourceColumn?: string;
}

const SELECTIONS = ["Home", "Draw", "Away"] as const;
type Selection = (typeof SELECTIONS)[number];

type QuoteSlot = Partial<Record<Selection, HistoricalOddsQuote>>;
interface BookLines {
  slots: QuoteSlot;
  invalid: boolean;
}

function finiteTimestamp(value: string): number {
  return typeof value === "string" && value.trim().length > 0 ? Date.parse(value) : Number.NaN;
}

function validDecimalOdds(value: number): boolean {
  return Number.isFinite(value) && value > 1;
}

function allowedDecisionBasis(value: HistoricalOddsTimestampBasis | undefined): boolean {
  return value === "source-reported" || value === "inferred-decision-cutoff" ||
    value === "client-observed-response";
}

/**
 * Extract complete, same-book decision-time 1X2 lines available at the
 * fixture's prediction cutoff.
 *
 * A line is rejected when any of its three selections is missing, duplicated,
 * from another fixture/bookmaker, from the closing phase, malformed, or
 * observed after the cutoff/kickoff. The three quotes must have one observation
 * timestamp and one timestamp basis. Null-bookmaker average/maximum rows are
 * deliberately ignored: they are not a bookmaker line and must not be
 * fabricated into one.
 *
 * `inferred-decision-cutoff` is retained verbatim in the result. It is not
 * relabelled as a source-reported observation time. Equality with
 * `prediction_at` is allowed for that explicitly inferred archive field; all
 * other decision quotes must be strictly before it.
 */
export function archivedDecisionMarkets(
  fixture: ArchivedV6Fixture,
  quotes: readonly HistoricalOddsQuote[],
): ArchivedDecisionMarket[] {
  const fixtureId = fixture.id?.trim();
  const cutoffMs = finiteTimestamp(fixture.prediction_at);
  const kickoffMs = finiteTimestamp(fixture.kickoff_at);
  if (!fixtureId || !fixture.home_team?.trim() || !fixture.away_team?.trim() ||
      !Number.isFinite(cutoffMs) || !Number.isFinite(kickoffMs) || cutoffMs >= kickoffMs) {
    return [];
  }

  const books = new Map<string, BookLines>();
  for (const quote of quotes) {
    if (quote.fixture_id !== fixtureId || quote.phase !== "decision" ||
        quote.market_label !== "h2h" || !quote.bookmaker?.trim()) continue;
    if (!SELECTIONS.includes(quote.selection as Selection) || quote.line !== null ||
        !validDecimalOdds(quote.decimal_odds)) continue;
    const observedMs = finiteTimestamp(quote.observed_at);
    if (!Number.isFinite(observedMs) || observedMs >= kickoffMs || observedMs > cutoffMs) continue;
    if (!allowedDecisionBasis(quote.timestamp_basis)) continue;
    // An inferred cutoff is a archive-assigned timestamp, not a provider
    // timestamp. Never silently accept a different instant under that label.
    if (quote.timestamp_basis === "inferred-decision-cutoff" && observedMs !== cutoffMs) continue;
    const bookmaker = quote.bookmaker.trim();
    const book = books.get(bookmaker) ?? { slots: {}, invalid: false };
    const selection = quote.selection as Selection;
    if (book.slots[selection]) {
      // Do not overwrite a conflicting or repeated price with the last row.
      book.invalid = true;
    } else {
      book.slots[selection] = quote;
    }
    books.set(bookmaker, book);
  }

  const markets: ArchivedDecisionMarket[] = [];
  for (const [bookmaker, book] of books) {
    if (book.invalid) continue;
    const home = book.slots.Home;
    const draw = book.slots.Draw;
    const away = book.slots.Away;
    if (!home || !draw || !away) continue;
    const line = [home, draw, away];
    const observedAt = home.observed_at;
    const timestampBasis = home.timestamp_basis;
    if (!timestampBasis || line.some((quote) =>
      quote.observed_at !== observedAt || quote.timestamp_basis !== timestampBasis)) continue;
    const odds: MatchOdds = {
      home: home.decimal_odds,
      draw: draw.decimal_odds,
      away: away.decimal_odds,
    };
    const probabilities = impliedProbabilities(odds);
    if (!probabilities) continue;
    const overround = 1 / odds.home + 1 / odds.draw + 1 / odds.away;
    if (!Number.isFinite(overround) || overround <= 1 || overround > 1.30) continue;
    markets.push({
      fixtureId,
      bookmaker,
      odds,
      probabilities,
      overround,
      observedAt,
      timestampBasis,
      source: home.source,
      ...(home.source_column ? { sourceColumn: home.source_column } : {}),
    });
  }
  return markets;
}

/**
 * Use the same complete-line choice as the existing market bridge: lowest
 * overround, retaining source order for an exact tie.
 */
export function bestArchivedDecisionMarket(
  markets: readonly ArchivedDecisionMarket[],
): ArchivedDecisionMarket | null {
  let best: ArchivedDecisionMarket | null = null;
  for (const market of markets) {
    if (!best || market.overround < best.overround) best = market;
  }
  return best;
}
