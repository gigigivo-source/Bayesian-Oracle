// Explicit, side-effect-free bookmaker odds matching for standalone live
// prediction runs. This module never fetches odds and never creates a price
// from the model. A value bet exists only for a directly supplied decimal
// bookmaker quote with an exact fixture/market identity and positive EV.
import { commonBookmakerName } from "./accumulatorPricing";
import type { Market } from "./types";

export interface LiveOddsQuote {
  fixtureId: string;
  /** Exact MarketEngine registry ID. Optional only when market + selection is unambiguous. */
  marketId?: string;
  /** Exact MarketEngine market name; required when marketId is omitted. */
  market?: string;
  selection: string;
  bookmaker: string;
  /** Decimal bookmaker price, including stake. */
  bookmakerOdds: number;
  retrievedAt: string;
  home?: string;
  away?: string;
  kickoff?: string;
}

export interface LiveOddsSnapshot {
  schemaVersion: 1;
  provider: string;
  retrievedAt: string;
  quotes: LiveOddsQuote[];
}

export interface LiveOddsFile {
  snapshot: LiveOddsSnapshot;
  sha256: string;
  bytes: number;
}

export interface LiveValueBet {
  fixtureId: string;
  kickoff: string;
  home: string;
  away: string;
  marketId: string;
  market: string;
  selection: string;
  bookmaker: string;
  /** The direct executable decimal quote. */
  bookmaker_odds: number;
  /** The MarketEngine point-estimate fair decimal price. */
  fairOdds: number;
  model_probability: number;
  bookmaker_implied_probability: number;
  /** Explicit marker; membership in valueBets is the same strict gate. */
  positiveEV: true;
  /** Expected profit per unit staked: p * decimalOdds - 1. */
  expected_value: number;
  expected_value_percent: number;
  /** Model probability minus raw bookmaker implied probability. */
  value_edge: number;
  retrievedAt: string;
  settled: false;
}

export interface LiveOddsIssue {
  fixtureId: string;
  marketId?: string;
  market?: string;
  selection?: string;
  bookmaker?: string;
  reason: string;
}

export interface LiveValueScan {
  bets: LiveValueBet[];
  /** Quotes that could not be matched safely, or were not pre-kickoff. */
  issues: LiveOddsIssue[];
  /** Direct quotes that did not pass the strict positive-EV gate. */
  nonPositive: Array<LiveOddsIssue & {
    bookmaker_odds: number;
    fairOdds: number;
    expected_value: number;
  }>;
}

export interface LiveFixtureIdentity {
  fixtureId: string;
  kickoff: string;
  home: string;
  away: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return text(value, label);
}

function timestamp(value: unknown, label: string): { iso: string; ms: number } {
  const raw = text(value, label);
  // Date-only values do not prove that an odds snapshot preceded a kickoff.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw) ||
      !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    throw new Error(`${label} must be an ISO timestamp with a timezone`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error(`${label} must be a valid ISO timestamp`);
  return { iso: new Date(ms).toISOString(), ms };
}

function validCutoff(date: Date, label: string): number {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new Error(`${label} must be a valid date`);
  }
  return date.getTime();
}

function checkSnapshotTime(
  retrievedAt: { iso: string; ms: number },
  asOfMs: number,
  evaluationAtMs: number,
  label: string,
): void {
  if (retrievedAt.ms > asOfMs) {
    throw new Error(`${label} is after --as-of; refusing to use future odds`);
  }
  if (retrievedAt.ms > evaluationAtMs) {
    throw new Error(`${label} is after the evaluation time; refusing to use future odds`);
  }
}

function bookmaker(value: unknown, fallback: string, label: string): string {
  const name = optionalText(value, label) ?? fallback;
  // In particular, do not accept consensus/model labels or a wrapper such as
  // "The Odds API · Bet365" as though it were an executable bookmaker.
  if (commonBookmakerName([name]) === null) {
    throw new Error(`${label} must identify a named bookmaker, not a model or consensus source`);
  }
  return name;
}

function decimalOdds(raw: Record<string, unknown>, index: number): number {
  const snake = raw.bookmaker_odds;
  const camel = raw.bookmakerOdds;
  if (snake !== undefined && camel !== undefined && snake !== camel) {
    throw new Error(`odds.quotes[${index}].bookmaker_odds conflicts with bookmakerOdds`);
  }
  const value = snake ?? camel;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 1) {
    throw new Error(`odds.quotes[${index}].bookmaker_odds must be a finite decimal price greater than 1`);
  }
  return value;
}

/**
 * Validate an untrusted JSON odds payload. No quote is accepted without a
 * snapshot timestamp, a named bookmaker, and a finite decimal price > 1.
 */
export function parseLiveOddsSnapshot(
  input: unknown,
  asOf: Date,
  evaluationAt: Date,
): LiveOddsSnapshot {
  if (!isRecord(input)) throw new Error("Odds input must be a JSON object");
  if (input.schemaVersion !== 1) throw new Error("Odds input schemaVersion must be 1");
  const asOfMs = validCutoff(asOf, "--as-of");
  const evaluationAtMs = validCutoff(evaluationAt, "evaluation time");
  const provider = bookmaker(input.provider, "", "odds.provider");
  const retrievedAt = timestamp(input.retrievedAt, "odds.retrievedAt");
  checkSnapshotTime(retrievedAt, asOfMs, evaluationAtMs, "odds.retrievedAt");
  if (!Array.isArray(input.quotes)) throw new Error("odds.quotes must be an array");

  const seen = new Map<string, number>();
  const quotes = input.quotes.map((raw, index): LiveOddsQuote => {
    if (!isRecord(raw)) throw new Error(`odds.quotes[${index}] must be an object`);
    const fixtureId = text(raw.fixtureId, `odds.quotes[${index}].fixtureId`);
    const marketId = optionalText(raw.marketId, `odds.quotes[${index}].marketId`);
    const market = optionalText(raw.market ?? raw.marketName, `odds.quotes[${index}].market`);
    if (!marketId && !market) {
      throw new Error(`odds.quotes[${index}] requires marketId or an exact market name`);
    }
    const selection = text(raw.selection, `odds.quotes[${index}].selection`);
    const name = bookmaker(raw.bookmaker, provider, `odds.quotes[${index}].bookmaker`);
    const quoteTime = raw.retrievedAt === undefined
      ? retrievedAt
      : timestamp(raw.retrievedAt, `odds.quotes[${index}].retrievedAt`);
    checkSnapshotTime(quoteTime, asOfMs, evaluationAtMs, `odds.quotes[${index}].retrievedAt`);
    if (quoteTime.ms > retrievedAt.ms) {
      throw new Error(`odds.quotes[${index}].retrievedAt cannot be later than the snapshot timestamp`);
    }
    const home = optionalText(raw.home, `odds.quotes[${index}].home`);
    const away = optionalText(raw.away, `odds.quotes[${index}].away`);
    const kickoff = raw.kickoff === undefined
      ? undefined
      : timestamp(raw.kickoff, `odds.quotes[${index}].kickoff`).iso;
    const quote: LiveOddsQuote = {
      fixtureId,
      ...(marketId ? { marketId } : {}),
      ...(market ? { market } : {}),
      selection,
      bookmaker: name,
      bookmakerOdds: decimalOdds(raw, index),
      retrievedAt: quoteTime.iso,
      ...(home ? { home } : {}),
      ...(away ? { away } : {}),
      ...(kickoff ? { kickoff } : {}),
    };
    const key = JSON.stringify([
      fixtureId,
      marketId ?? market ?? "",
      selection,
      name.toLowerCase(),
    ]);
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new Error(`odds.quotes contains duplicate ${key}; use one unambiguous quote per bookmaker/market`);
    }
    seen.set(key, index);
    return quote;
  });

  return { schemaVersion: 1, provider, retrievedAt: retrievedAt.iso, quotes };
}

/** Strict identity comparison; no fuzzy team or market matching. */
function sameIdentityText(left: string | undefined, right: string): boolean {
  return left === undefined || left.trim().toLowerCase() === right.trim().toLowerCase();
}

function issueFor(quote: LiveOddsQuote, reason: string): LiveOddsIssue {
  return {
    fixtureId: quote.fixtureId,
    ...(quote.marketId ? { marketId: quote.marketId } : {}),
    ...(quote.market ? { market: quote.market } : {}),
    selection: quote.selection,
    bookmaker: quote.bookmaker,
    reason,
  };
}

function modelProbability(market: Market): number {
  const raw = market.rawHitRate;
  // Use the unrounded value only while it still corresponds to the published
  // hitRate. This prevents a stale raw value from being used after a caller
  // has deliberately recalibrated or replaced the display probability.
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 1 &&
      Math.abs(market.hitRate - Math.round(raw * 10_000) / 10_000) < 1e-12) {
    return raw;
  }
  return market.hitRate;
}

function marketCandidates(
  quote: LiveOddsQuote,
  markets: readonly Market[],
): Market[] {
  return markets.filter((market) => {
    if (market.rejected || market.selection !== quote.selection) return false;
    if (quote.marketId && market.id !== quote.marketId) return false;
    if (quote.market && market.name !== quote.market) return false;
    return quote.marketId !== undefined || quote.market !== undefined;
  });
}

/**
 * Match one fixture's direct quotes against the markets already built by
 * MarketEngine. The caller must already have applied the fixture's pre-kickoff
 * gate; this function repeats the timestamp check for defence in depth.
 */
export function scanLiveValueBets(
  snapshot: LiveOddsSnapshot,
  fixture: LiveFixtureIdentity,
  markets: readonly Market[],
  asOf: Date,
  evaluationAt: Date,
): LiveValueScan {
  const asOfMs = validCutoff(asOf, "--as-of");
  const evaluationAtMs = validCutoff(evaluationAt, "evaluation time");
  const kickoff = timestamp(fixture.kickoff, "fixture kickoff");
  const bets: LiveValueBet[] = [];
  const issues: LiveOddsIssue[] = [];
  const nonPositive: LiveValueScan["nonPositive"] = [];
  const seenMarkets = new Set<string>();

  if (kickoff.ms <= asOfMs || kickoff.ms <= evaluationAtMs) {
    return {
      bets,
      issues: snapshot.quotes
        .filter((quote) => quote.fixtureId === fixture.fixtureId)
        .map((quote) => issueFor(quote, "fixture kickoff is not after the causal cutoffs")),
      nonPositive,
    };
  }

  for (const quote of snapshot.quotes) {
    if (quote.fixtureId !== fixture.fixtureId) continue;
    if (!sameIdentityText(quote.home, fixture.home) ||
        !sameIdentityText(quote.away, fixture.away)) {
      issues.push(issueFor(quote, "odds fixture team identity does not exactly match the schedule"));
      continue;
    }
    if (quote.kickoff !== undefined && Date.parse(quote.kickoff) !== kickoff.ms) {
      issues.push(issueFor(quote, "odds fixture kickoff does not exactly match the schedule"));
      continue;
    }
    const quoteTime = timestamp(quote.retrievedAt, "odds quote retrievedAt");
    if (quoteTime.ms >= kickoff.ms || Date.parse(snapshot.retrievedAt) >= kickoff.ms) {
      issues.push(issueFor(quote, "odds snapshot is not strictly before kickoff"));
      continue;
    }

    const candidates = marketCandidates(quote, markets);
    if (candidates.length !== 1) {
      issues.push(issueFor(
        quote,
        candidates.length === 0
          ? "no non-rejected MarketEngine market exactly matches this quote"
          : "market identity is ambiguous; supply the exact MarketEngine marketId",
      ));
      continue;
    }
    const market = candidates[0];
    const duplicateKey = JSON.stringify([
      market.id,
      market.selection,
      quote.bookmaker.toLowerCase(),
    ]);
    if (seenMarkets.has(duplicateKey)) {
      // Remove an earlier bet too: when the same book/market appears twice,
      // neither quote is allowed to win by input order or by a higher price.
      for (let index = bets.length - 1; index >= 0; index--) {
        const bet = bets[index];
        if (bet.marketId === market.id && bet.selection === market.selection &&
            bet.bookmaker.toLowerCase() === quote.bookmaker.toLowerCase()) {
          bets.splice(index, 1);
        }
      }
      issues.push(issueFor(quote, "duplicate bookmaker/market quote; refusing to choose between duplicates"));
      continue;
    }
    seenMarkets.add(duplicateKey);
    const fairOdds = market.fairOdds;
    const probability = modelProbability(market);
    if (typeof fairOdds !== "number" || !Number.isFinite(fairOdds) || fairOdds < 1 ||
        typeof probability !== "number" || !Number.isFinite(probability) || probability <= 0 || probability > 1) {
      issues.push(issueFor(quote, "MarketEngine market has invalid probability or fairOdds"));
      continue;
    }

    const expectedValue = probability * quote.bookmakerOdds - 1;
    const impliedProbability = 1 / quote.bookmakerOdds;
    // MarketEngine publishes fairOdds rounded to two decimals. Require both
    // the requested published-fair-odds comparison and the unrounded EV check;
    // rounding can never turn a negative-EV quote into a value bet.
    const positive = quote.bookmakerOdds > fairOdds && expectedValue > 0;
    const issue = issueFor(quote, positive ? "positive EV" : "bookmaker_odds is not strictly above fairOdds or EV is not positive");
    if (!positive) {
      nonPositive.push({
        ...issue,
        bookmaker_odds: quote.bookmakerOdds,
        fairOdds,
        expected_value: expectedValue,
      });
      continue;
    }
    bets.push({
      fixtureId: fixture.fixtureId,
      kickoff: kickoff.iso,
      home: fixture.home,
      away: fixture.away,
      marketId: market.id,
      market: market.name,
      selection: market.selection,
      bookmaker: quote.bookmaker,
      bookmaker_odds: quote.bookmakerOdds,
      fairOdds,
      positiveEV: true,
      model_probability: probability,
      bookmaker_implied_probability: impliedProbability,
      expected_value: expectedValue,
      expected_value_percent: expectedValue * 100,
      value_edge: probability - impliedProbability,
      retrievedAt: quoteTime.iso,
      settled: false,
    });
  }

  bets.sort((a, b) =>
    b.expected_value - a.expected_value ||
    a.fixtureId.localeCompare(b.fixtureId) ||
    a.marketId.localeCompare(b.marketId) ||
    a.selection.localeCompare(b.selection) ||
    a.bookmaker.localeCompare(b.bookmaker));
  return { bets, issues, nonPositive };
}

/** Convert a raw JSON file buffer without performing any network or DB I/O. */
export function parseLiveOddsFile(
  bytes: Uint8Array,
  asOf: Date,
  evaluationAt: Date,
  sha256: string,
): LiveOddsFile {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let input: unknown;
  try {
    input = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Odds input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    snapshot: parseLiveOddsSnapshot(input, asOf, evaluationAt),
    sha256,
    bytes: bytes.byteLength,
  };
}
