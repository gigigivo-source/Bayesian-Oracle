// Market odds bridge — turns flat bookmaker rows into the blend's prices.
//
// `realOddsFetcher` returns one row per (fixture, bookmaker, selection), which
// is the right shape for scanning value bets. The v4 market overlay needs the
// opposite shape: for each fixture, ONE {home, draw, away} decimal triple that
// can be de-vigged. This module converts between the two, and deliberately
// knows nothing about HTTP or the database so it can be unit-tested directly.
//
// Two rules matter here:
//   · A fixture only gets a price when all three outcomes come from the SAME
//     bookmaker. Mixing books would build a line no book ever offered and
//     misstate its own implied probability.
//   · Club names are mapped through an explicit alias table, not fuzzy
//     matching. Fuzzy matching was tried and rejected: it equated
//     "Manchester City" with "Manchester United" and "Sheffield Wednesday"
//     with "Sheffield United". Substituting the wrong club's price is far
//     worse than leaving a fixture unpriced, so an unknown name yields
//     `null` and the engine keeps its pick.

import { fixtureKickoffsMatch, type RealBookOdds } from "./va/realOddsFetcher";
import { isExecutableBookmakerName } from "./bookmakerIdentity";

/** Shape the market overlay consumes: decimal odds, one triple per fixture. */
export interface MarketPrice {
  home: number;
  draw: number;
  away: number;
}

/**
 * Alias table for the 27 clubs that have appeared in the Premier League across
 * 2022-23..2026-27, keyed by a canonical lower-case name. Covers the spellings
 * used by The Odds API and ESPN.
 */
const CLUB_ALIASES: Record<string, string> = {
  arsenal: "arsenal",
  "aston villa": "aston villa", villa: "aston villa",
  bournemouth: "bournemouth", "afc bournemouth": "bournemouth",
  brentford: "brentford",
  brighton: "brighton", "brighton and hove albion": "brighton", "brighton hove albion": "brighton",
  burnley: "burnley",
  chelsea: "chelsea",
  coventry: "coventry", "coventry city": "coventry",
  "crystal palace": "crystal palace", palace: "crystal palace",
  everton: "everton",
  fulham: "fulham",
  hull: "hull", "hull city": "hull", "hull tigers": "hull",
  ipswich: "ipswich", "ipswich town": "ipswich",
  leeds: "leeds", "leeds united": "leeds",
  leicester: "leicester", "leicester city": "leicester",
  liverpool: "liverpool",
  luton: "luton", "luton town": "luton",
  "man city": "manchester city", "manchester city": "manchester city", "manchester city fc": "manchester city",
  "man united": "manchester united", "man utd": "manchester united",
  "manchester united": "manchester united", "manchester united fc": "manchester united",
  "newcastle": "newcastle united", "newcastle united": "newcastle united", "newcastle utd": "newcastle united",
  "nott'm forest": "nottingham forest", "nottingham forest": "nottingham forest", "nottm forest": "nottingham forest",
  "notts forest": "nottingham forest",
  "sheffield united": "sheffield united", "sheffield utd": "sheffield united", "sheff utd": "sheffield united",
  southampton: "southampton",
  sunderland: "sunderland",
  tottenham: "tottenham", "tottenham hotspur": "tottenham", spurs: "tottenham",
  "west ham": "west ham", "west ham united": "west ham",
  wolves: "wolverhampton", wolverhampton: "wolverhampton", "wolverhampton wanderers": "wolverhampton",
};

/** Normalise a club name for alias lookup: case, accents, punctuation, "FC". */
export function normaliseClub(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+(fc|afc|cf)$/, "");
}

/**
 * Canonical identity for a club, or `null` when the name is not in the table.
 * An unknown club is deliberately unmatchable rather than guessed at.
 */
export function clubKey(name: string): string | null {
  const n = normaliseClub(name);
  return CLUB_ALIASES[n] ?? null;
}

/** Do two club names refer to the same team? Unknown names never match. */
export function sameTeam(a: string, b: string): boolean {
  const ka = clubKey(a);
  const kb = clubKey(b);
  return ka !== null && ka === kb;
}

export interface MarketBookPrice extends MarketPrice {
  bookmaker: string;
}

/**
 * Return complete, internally consistent 1X2 prices from each bookmaker for a
 * fixture. Both teams and kickoff must match; unknown dates, club names,
 * incomplete or malformed lines fail closed.
 */
/** Only a named bookmaker is eligible for a same-book prediction input. */
export function isRealBookmakerName(value: unknown): value is string {
  return isExecutableBookmakerName(value);
}

interface BookSlots {
  bookmaker: string;
  home?: number;
  draw?: number;
  away?: number;
  invalid: boolean;
}

export type MarketSkipReason =
  | "incomplete_h2h"
  | "ambiguous_or_malformed_line"
  | "overround_out_of_range"
  | "not_best_overround";

export interface MarketBookSkip {
  bookmaker: string;
  reason: MarketSkipReason;
  missingSelections?: Array<"home" | "draw" | "away">;
}

export interface MarketPriceDiagnostics {
  selectedBookmaker: string | null;
  skippedBookmakers: MarketBookSkip[];
}

/** Collect the same named-book slots used by the strict price selector. */
function collectBookSlots(
  rows: readonly RealBookOdds[],
  home: string,
  away: string,
  kickoffAt?: Date | string,
): Map<string, BookSlots> {
  // Key by the trimmed, case-insensitive bookmaker name so whitespace/case
  // variants cannot create two supposedly independent lines. A duplicate or
  // malformed recognized selection invalidates that book, rather than letting
  // the last row silently replace the earlier quote.
  const books = new Map<string, BookSlots>();

  for (const row of rows) {
    if (!fixtureKickoffsMatch(kickoffAt, row.fixtureKickoff)) continue;
    if (row.marketLabel !== "h2h") continue;
    if (typeof row.fixtureHome !== "string" || typeof row.fixtureAway !== "string" ||
        !sameTeam(row.fixtureHome, home) || !sameTeam(row.fixtureAway, away)) continue;
    if (!isRealBookmakerName(row.bookmaker)) continue;
    const bookmaker = row.bookmaker.trim();
    const bookKey = bookmaker.toLowerCase();
    const slot = books.get(bookKey) ?? { bookmaker, invalid: false };
    books.set(bookKey, slot);

    const selection = row.selection === "Home" ? "home" :
      row.selection === "Draw" ? "draw" :
        row.selection === "Away" ? "away" : null;
    if (selection === null) continue;
    // h2h has no line. Any repeated/malformed recognized quote makes the book
    // ambiguous; another complete book may still be selected, never a blend.
    if (row.line !== null || !Number.isFinite(row.odds) || row.odds <= 1 || slot[selection] !== undefined) {
      slot.invalid = true;
      continue;
    }
    slot[selection] = row.odds;
  }
  return books;
}

function priceFromSlot(slot: BookSlots): MarketBookPrice | null {
  if (slot.invalid || slot.home === undefined || slot.draw === undefined || slot.away === undefined) return null;
  const sum = 1 / slot.home + 1 / slot.draw + 1 / slot.away;
  // Keep the archived/live overround gate unchanged: below 1 is an arbitrage
  // artefact and above 1.30 is malformed. Complete-book fallback never relaxes it.
  if (!Number.isFinite(sum) || sum <= 1 || sum > 1.30) return null;
  return { bookmaker: slot.bookmaker, home: slot.home, draw: slot.draw, away: slot.away };
}

export function pricesForFixture(
  rows: readonly RealBookOdds[],
  home: string,
  away: string,
  kickoffAt?: Date | string,
): MarketBookPrice[] {
  const prices: MarketBookPrice[] = [];
  for (const slot of collectBookSlots(rows, home, away, kickoffAt).values()) {
    const price = priceFromSlot(slot);
    if (price) prices.push(price);
  }
  return prices;
}

/**
 * Pick the complete same-book line with the shortest overround. Ties retain
 * source order, so the provider's original ordering stays deterministic.
 * Incomplete books are skipped, never completed with an invented leg.
 */
export function bestPriceForFixture(
  rows: readonly RealBookOdds[],
  home: string,
  away: string,
  kickoffAt?: Date | string,
): MarketBookPrice | null {
  const prices = pricesForFixture(rows, home, away, kickoffAt);
  let best: MarketBookPrice | null = null;
  let bestSum = 0;
  for (const price of prices) {
    const sum = 1 / price.home + 1 / price.draw + 1 / price.away;
    if (best === null || sum < bestSum) {
      best = price;
      bestSum = sum;
    }
  }
  return best;
}

/** Explain which named books were skipped and which complete book was used. */
export function diagnoseMarketPriceForFixture(
  rows: readonly RealBookOdds[],
  home: string,
  away: string,
  kickoffAt?: Date | string,
): MarketPriceDiagnostics {
  const selected = bestPriceForFixture(rows, home, away, kickoffAt);
  const selectedKey = selected?.bookmaker.trim().toLowerCase();
  const skippedBookmakers: MarketBookSkip[] = [];
  for (const slot of collectBookSlots(rows, home, away, kickoffAt).values()) {
    if (slot.bookmaker.trim().toLowerCase() === selectedKey) continue;
    const missingSelections = (["home", "draw", "away"] as const)
      .filter((selection) => slot[selection] === undefined);
    const reason: MarketSkipReason = slot.invalid
      ? "ambiguous_or_malformed_line"
      : missingSelections.length > 0
        ? "incomplete_h2h"
        : !priceFromSlot(slot)
          ? "overround_out_of_range"
          : "not_best_overround";
    skippedBookmakers.push({
      bookmaker: slot.bookmaker,
      reason,
      ...(missingSelections.length > 0 ? { missingSelections } : {}),
    });
  }
  return { selectedBookmaker: selected?.bookmaker ?? null, skippedBookmakers };
}

/** Backward-compatible market-overlay shape using the best complete book. */
export function priceForFixture(
  rows: readonly RealBookOdds[],
  home: string,
  away: string,
  kickoffAt?: Date | string,
): MarketPrice | null {
  const best = bestPriceForFixture(rows, home, away, kickoffAt);
  return best ? { home: best.home, draw: best.draw, away: best.away } : null;
}

/**
 * Build the per-fixture odds array `applyMarketBlend` expects, in slate order.
 * A fixture with no complete price yields `null` and is left to the engine.
 */
export function buildSlatePrices(
  rows: readonly RealBookOdds[],
  fixtures: readonly { home: string; away: string; kickoffAt: Date | string }[],
): (MarketPrice | null)[] {
  return fixtures.map((fx) => priceForFixture(rows, fx.home, fx.away, fx.kickoffAt));
}
