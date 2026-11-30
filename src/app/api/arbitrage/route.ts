// ĞIGI GIVØ — Same-Match Arbitrage.
//
// WHAT CHANGED AND WHY (this file previously reported fake guaranteed profits)
// ---------------------------------------------------------------------------
// The old implementation combined ONE outcome from each of 2–3 DIFFERENT
// matches and treated Σ(1/odds) < 1 as an arbitrage. That condition is only
// meaningful for a set of outcomes that EXHAUSTS a single market. Across
// different matches the legs are independent events, not a partition: betting
// the Draw in two separate fixtures loses everything unless BOTH are draws.
// The old code priced a real example at +106.5% "guaranteed" when its true
// expected value was −87.9%, and it emitted 9,000 such bets in one scan.
//
// Arbitrage is now computed ONLY within a single fixture: the three 1X2
// outcomes of one match partition the sample space, so dutching across them
// genuinely returns the same amount whichever outcome occurs — provided the
// sum of implied probabilities is below 1.
//
// It is also computed ONLY from real bookmaker prices. A model-derived "fair"
// price has ~100% implied probability by construction, so it can never honestly
// produce an arbitrage; including it only served to fill the board with
// synthetic bets. Matches without real prices are simply not scanned.
//
// Also fixed: MIXED-BOOK DUTCH. The previous code took the BEST price for each
// outcome from a different bookmaker, which is the standard "each leg at a
// different book" construction — but it must be reported honestly, because it
// is only executable if you can actually stake at all three books.
//
// Arbitrage maths (normalised stake, adjustable via ?stake=):
//   totalImplied    = Σ_i (1 / odds_i)          over the 3 outcomes
//   arbitrage       ⟺ totalImplied < 1
//   stake_i         = (1 / odds_i) / totalImplied × totalStake
//   guaranteedReturn= totalStake / totalImplied     (same for every outcome)
//   profitMargin    = 1 / totalImplied − 1
// A match qualifies only when profitMargin ≥ MIN_PROFIT (default 1%).

// A 1X2 market implies ~1/1.02 ≈ 98% when fair; a three-way market whose
// implied probability exceeds 100% is a normal book (the excess is the vig).
// Below 1.0 the book is Dutchable. There is no cross-match scan any more.

import { searchFixture, getMultiBookOdds } from "@/lib/apiFootball";
import { assessMarketConfidence, type MarketDataQuality } from "@/lib/data/confidence";
import type { FixtureLite } from "@/lib/espn";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// ─── Configuration ────────────────────────────────────────────────────────────

/** Fixture window pulled from the fixture feed. */
const LOOKAHEAD_DAYS = 7;
/** Results are cached for one hour (same TTL as Sure Bet Corners / First 5). */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** The scan must complete within 30 seconds; beyond it we return a partial result. */
/**
 * Total scan budget. Must be comfortably larger than FEED_FETCH_TIMEOUT_MS or
 * the scan expires while still waiting for fixtures and returns nothing.
 *
 * Raised from 30s to 120s when the feed timeout was still 90s; now that the
 * feed timeout is 45s the scan ceiling is 75s — long enough to finish pricing
 * after a cold feed, short enough to fail before the phone gives up.
 */
const SCAN_TIMEOUT_MS = Number(process.env.ARBITRAGE_SCAN_TIMEOUT_MS ?? 75_000);
/**
 * Hard timeout for the fixture-feed fetch itself.
 *
 * This was 20s, which is shorter than the fixture sweep's own cold budget
 * (FIXTURES_SWEEP_BUDGET_MS, 90s). On a cold process the sweep is still
 * walking competitions when this fires, so the very first arbitrage call after
 * a restart ALWAYS reported "the fixture feed did not answer in time" and
 * cached that verdict for an hour. The feed is cached for an hour on its side,
 * so it is only slow once — the timeout has to outlast that once.
 */
const FEED_FETCH_TIMEOUT_MS = Number(process.env.ARBITRAGE_FEED_TIMEOUT_MS ?? 45_000);
/** Minimum guaranteed profit that qualifies an arbitrage (default 1%). */
const DEFAULT_MIN_PROFIT = 0.01;
/** Cap on match combinations evaluated (C(n,2) + C(n,3)) to bound compute. */
const DEFAULT_MAX_COMBINATIONS = 1000;
/** Normalised total stake used for the stake/return figures. */
const DEFAULT_TOTAL_STAKE = 100;
/** Matches whose 1X2 prices include anything below this are discarded. */
const MIN_ODDS = 1.10;
/** Upper bound on the odds-resolved match pool (keeps the scan in budget). */
const MAX_MATCHES = 300;
/** Odds resolution runs with bounded concurrency. */
const ODDS_CONCURRENCY = 8;
/** Per-match ceiling for the API-Football enrichment call. */
const PER_MATCH_ODDS_TIMEOUT_MS = 6_000;
/**
 * API-Football enrichment is expensive (2 upstream calls per match) and the
 * free tier is quota-limited, so a scan only enriches matches that have no
 * ESPN moneyline, and only up to this many matches per scan.
 */
const API_ODDS_MAX_FETCHES = 40;

const OUTCOME_LABELS = ["Home Win", "Draw", "Away Win"] as const;
const OUTCOME_KEYS = ["home", "draw", "away"] as const;
type OutcomeKey = (typeof OUTCOME_KEYS)[number];
type LegSource = "bookmaker" | "model";

// ─── Public response types ────────────────────────────────────────────────────

export interface ArbitrageLeg {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  leagueSlug: string;
  leagueName: string;
  matchDate: string;
  /** "Home Win" | "Draw" | "Away Win". */
  selectedOutcome: string;
  /** Decimal odds for the selected outcome. */
  odds: number;
  /** Dutched stake for this leg (sums to totalStake). */
  stake: number;
  /** Stake as a percentage of totalStake (rounded to 1dp). */
  stakePercent: number;
  /** "bookmaker" when priced from real bookmaker odds, "model" when synthetic. */
  oddsSource: LegSource;
  /** Provider names that contributed the price (real) or league anchor (model). */
  providers: string[];
  /** 0–100 confidence score for this leg's price. */
  confidenceScore: number;
  /** "real" | "synthetic" for this leg. */
  legQuality: MarketDataQuality;
}

export interface ArbitrageOpportunity {
  id: string;
  legs: number;
  matches: ArbitrageLeg[];
  totalStake: number;
  guaranteedReturn: number;
  /** Decimal profit margin, e.g. 0.0145 = 1.45%. */
  profitMargin: number;
  /** profitMargin × 100, e.g. 1.45. */
  profitMarginPct: number;
  /** Average confidence score across the selected legs. */
  confidenceScore: number;
  /**
   * "Real"   — every leg priced, dutched within ONE bookmaker (executable).
   * "Mixed"  — every leg priced, best price per outcome across several books
   *            (the standard construction; needs accounts at each book).
   * There is no "Synthetic" any more: model prices cannot form an arbitrage,
   * so a synthetic leg can never appear in this list.
   */
  dataQuality: "Real" | "Mixed";
  /** SINGLE = one book Dutchable alone. MIXED = best price per outcome. */
  strategy: "SINGLE" | "MIXED";
  /** Always true. Retained so a stale client can assert the invariant. */
  sameMatch: true;
  /** Which bookmaker(s) each leg's price came from. */
  bookmakersUsed: string[];
}

export interface ArbitrageResponse {
  generatedAt: string;
  totalCombinationsScanned: number;
  qualifyingArbitrages: ArbitrageOpportunity[];
  filters: {
    minProfit: number;
    maxCombinations: number;
    totalStake: number;
    minOdds: number;
    lookaheadDays: number;
  };
  /** Number of matches that got odds resolution and passed the odds floor. */
  matchesScanned: number;
  /** Number of matches considered from the fixture feed. */
  matchesFetched: number;
  /** True when the 30s scan budget was hit — the result is partial. */
  partial: boolean;
  cache: { ttlMinutes: number; hit: boolean };
  /**
   * Why the board is empty, when it is. Distinguishes "scanned and found
   * nothing" from "could not price any match", which the previous version
   * rendered identically.
   */
  message?: string;
  /** Fixtures that carried a complete real-bookmaker 1X2 market. */
  matchesPriced: number;
  error?: string;
}

interface CacheEntry {
  data: ArbitrageResponse;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>();

// ─── Small helpers ────────────────────────────────────────────────────────────

function mlToDecimal(ml: number): number {
  if (ml > 0) return ml / 100 + 1;
  return 100 / Math.abs(ml) + 1;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundOdds(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function formatMatch(fx: FixtureLite): string {
  return `${fx.home.name} vs ${fx.away.name}`;
}

function getCacheKey(url: URL): string {
  const params = new URLSearchParams(url.searchParams);
  params.delete("refresh");
  const keys = Array.from(params.keys()).sort();
  const paramString = keys.map((key) => `${key}=${params.get(key)}`).join("&");
  return `arbitrage:${paramString}`;
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const output: Array<R | undefined> = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker),
  );
  return output as R[];
}

// ─── Combination generation (1.2) ────────────────────────────────────────────

// ─── Arbitrage calculation (1.3) ─────────────────────────────────────────────

/**
 * Evaluate a same-match 1X2 arbitrage.
 *
 * The three outcomes of ONE fixture partition the sample space, so dutching
 * across them returns the same amount whichever one occurs. That is only true
 * within a fixture — which is exactly what the previous cross-match version
 * got wrong.
 *
 * Two dutches are computed and both are reported honestly:
 *
 *   - `MIXED` — best price per outcome across all books. This is the standard
 *     construction and yields the best margin, but it is only executable if
 *     the user can stake at each of the named books.
 *   - `SINGLE` — one bookmaker who is Dutchable on their own. Fully executable
 *     at a single counter. Usually empty, because books do not price below 100%.
 *
 * Returns null unless the market is genuinely Dutchable.
 */
function evaluateSameMatchArbitrage(
  match: PricedMatch,
  totalStake: number,
  minProfit: number,
): ArbitrageOpportunity[] {
  const out: ArbitrageOpportunity[] = [];

  const build = (
    odds: Record<OutcomeKey, number>,
    sources: Record<OutcomeKey, string>,
    strategy: "SINGLE" | "MIXED",
  ): ArbitrageOpportunity | null => {
    const impliedByKey = {} as Record<OutcomeKey, number>;
    let totalImplied = 0;
    for (const key of OUTCOME_KEYS) {
      const o = odds[key];
      // A price at or below 1.0 is not a real decimal price; refuse it rather
      // than let 1/odds blow the implied total past 1 and invert the maths.
      if (!Number.isFinite(o) || o <= 1) return null;
      impliedByKey[key] = 1 / o;
      totalImplied += 1 / o;
    }
    if (totalImplied >= 1) return null;          // not an arbitrage
    const profitMargin = 1 / totalImplied - 1;
    if (profitMargin < minProfit) return null;

    const guaranteedReturn = roundMoney((1 / totalImplied) * totalStake);

    const rawStakes = OUTCOME_KEYS.map((k) => impliedByKey[k] * (1 / totalImplied) * totalStake);
    const stakes = rawStakes.map(roundMoney);
    const drift = roundMoney(totalStake - stakes.reduce((sum, x) => sum + x, 0));
    stakes[stakes.length - 1] = roundMoney(stakes[stakes.length - 1] + drift);

    const legs: ArbitrageLeg[] = OUTCOME_KEYS.map((key, i) => ({
      fixtureId: match.fixtureId,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      leagueSlug: match.leagueSlug,
      leagueName: match.leagueName,
      matchDate: match.matchDate,
      selectedOutcome: OUTCOME_LABELS[i],
      odds: odds[key],
      stake: stakes[i],
      stakePercent: Math.round((stakes[i] / totalStake) * 1000) / 10,
      oddsSource: "bookmaker",
      providers: [sources[key]],
      confidenceScore: confidenceForLeg("real", [sources[key]]),
      legQuality: "real",
    }));

    return {
      id: `${match.fixtureId}:${strategy.toLowerCase()}`,
      // One fixture, three dutched outcomes.
      legs: legs.length,
      matches: legs,
      totalStake: roundMoney(totalStake),
      guaranteedReturn,
      profitMargin: Math.round(profitMargin * 10000) / 10000,
      profitMarginPct: Math.round(profitMargin * 10000) / 100,
      confidenceScore: Math.round(
        legs.reduce((sum, leg) => sum + leg.confidenceScore, 0) / legs.length,
      ),
      // Every leg came from a real bookmaker by construction; the only
      // distinction worth surfacing is whether one book or several.
      dataQuality: strategy === "SINGLE" ? "Real" : "Mixed",
      strategy,
      sameMatch: true,
      bookmakersUsed: [...new Set(legs.flatMap((l) => l.providers))],
    };
  };

  // Best price per outcome, across every book quoting a full 1X2 market.
  const bestOdds = {} as Record<OutcomeKey, number>;
  const bestSource = {} as Record<OutcomeKey, string>;
  for (const key of OUTCOME_KEYS) {
    let best = 0;
    let book = "";
    for (const bm of match.bookmakers) {
      const o = bm.odds[key];
      if (Number.isFinite(o) && o > best) {
        best = o;
        book = bm.name;
      }
    }
    bestOdds[key] = best;
    bestSource[key] = book;
  }
  const mixed = build(bestOdds, bestSource, "MIXED");
  if (mixed) out.push(mixed);

  // Single-book dutches. A book that is Dutchable alone is rare but fully
  // executable, so it is worth surfacing separately.
  for (const bm of match.bookmakers) {
    const single = build(bm.odds, { home: bm.name, draw: bm.name, away: bm.name }, "SINGLE");
    if (single) out.push(single);
  }

  return out;
}

// ─── Odds resolution (1.1) ────────────────────────────────────────────────────

/**
 * One outcome's price, kept alongside where it came from. `bookmaker` is
 * required for arbitrage: a model price can never participate.
 */
interface PricedOutcome {
  odds: number;
  bookmaker: string;
}

/**
 * A single fixture whose full 1X2 market was priced by real bookmakers.
 * `bookmakers` holds the per-book 1X2 triples so the dutch can be assembled
 * either from one book (executable at one counter) or from the best price per
 * outcome across books (the standard construction, reported as `mixedBook`).
 */
interface PricedMatch {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  leagueSlug: string;
  leagueName: string;
  matchDate: string;
  /** Best price per outcome across all books that quoted a full 1X2 market. */
  best: Record<OutcomeKey, PricedOutcome>;
  /** Each bookmaker that quoted a complete 1X2 market for this fixture. */
  bookmakers: Array<{
    name: string;
    odds: Record<OutcomeKey, number>;
  }>;
}

// ─── Odds resolution (1.1) ────────────────────────────────────────────────────

/** Track the per-scan API-Football enrichment budget. */
class OddsBudget {
  used = 0;
  constructor(readonly max: number) {}
  canUseApiFootball(): boolean {
    return this.used < this.max;
  }
  markApiFootballUsed(): void {
    this.used++;
  }
}

interface ApiFootballOddsResult {
  /** Full per-book 1X2 triples. Arbitrage needs these, not just the best line. */
  bookmakers: Array<{ name: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
}

async function fetchApiFootballOdds(fx: FixtureLite): Promise<ApiFootballOddsResult | null> {
  const date = fx.date.slice(0, 10);
  const fixtureId = await searchFixture(fx.home.name, fx.away.name, date);
  if (!fixtureId) return null;
  const odds = await getMultiBookOdds(fixtureId);
  if (!odds || odds.bookmakers.length === 0) return null;
  // Keep only books quoting all three outcomes — a partial 1X2 line cannot be
  // dutched, and silently filling the gap is what produced the old fakes.
  const complete = odds.bookmakers.filter(
    (b) =>
      positiveFinite(b.homeOdds) && positiveFinite(b.drawOdds) && positiveFinite(b.awayOdds),
  );
  if (complete.length === 0) return null;
  return {
    bookmakers: complete.map((b) => ({
      name: b.bookmaker,
      homeOdds: b.homeOdds,
      drawOdds: b.drawOdds,
      awayOdds: b.awayOdds,
    })),
  };
}

function confidenceForLeg(legQuality: MarketDataQuality, providers: string[]): number {
  const assessment = assessMarketConfidence({
    dataQuality: legQuality,
    sourceCount: legQuality === "real" ? providers.length : 0,
    completenessPct: legQuality === "real" ? 100 : 50,
    sourceNames: legQuality === "real" ? providers : [],
  });
  return assessment.confidenceScore;
}

/**
 * Resolve REAL bookmaker 1X2 prices for one fixture.
 *
 * Returns null when no book quoted a complete 1X2 market. That is the entire
 * point of the rewrite: a fixture we cannot price with real money is skipped,
 * not filled in with a model-derived number. The old version synthesised the
 * missing prices from a Poisson anchor, which both manufactured arbitrage and
 * made every result unexecutable.
 */
async function resolveMatchOdds(
  fx: FixtureLite,
  budget: OddsBudget,
): Promise<PricedMatch | null> {
  const books: Array<{ name: string; odds: Record<OutcomeKey, number> }> = [];

  // 1. ESPN moneyline bundled in the fixture feed (zero extra network cost).
  //    Treated as one book, because that is what it is: one provider's line.
  const espn = {} as Partial<Record<OutcomeKey, number>>;
  if (fx.odds?.homeML != null && positiveFinite(fx.odds.homeML)) espn.home = mlToDecimal(fx.odds.homeML);
  if (fx.odds?.drawML != null && positiveFinite(fx.odds.drawML)) espn.draw = mlToDecimal(fx.odds.drawML);
  if (fx.odds?.awayML != null && positiveFinite(fx.odds.awayML)) espn.away = mlToDecimal(fx.odds.awayML);
  if (espn.home && espn.draw && espn.away) {
    books.push({
      name: fx.odds?.provider?.trim() || "ESPN",
      odds: { home: espn.home, draw: espn.draw, away: espn.away },
    });
  }

  // 2. API-Football multi-book enrichment, bounded per scan. Worth doing even
  //    when ESPN quoted, because a second book is what makes a mixed-book
  //    dutch possible at all.
  if (budget.canUseApiFootball()) {
    const result = await withTimeout(
      fetchApiFootballOdds(fx),
      PER_MATCH_ODDS_TIMEOUT_MS,
      null,
      () => console.warn(`[Arbitrage] ${formatMatch(fx)}: API-Football odds timed out`),
    );
    if (result) {
      budget.markApiFootballUsed();
      for (const b of result.bookmakers) {
        books.push({
          name: b.name,
          odds: { home: b.homeOdds, draw: b.drawOdds, away: b.awayOdds },
        });
      }
    }
  }

  if (books.length === 0) return null;

  // Best price per outcome across every book, for the MIXED dutch.
  const best = {} as Record<OutcomeKey, PricedOutcome>;
  for (const key of OUTCOME_KEYS) {
    let odds = 0;
    let bookmaker = "";
    for (const b of books) {
      if (b.odds[key] > odds) {
        odds = b.odds[key];
        bookmaker = b.name;
      }
    }
    if (odds < MIN_ODDS) return null;
    best[key] = { odds, bookmaker };
  }

  return {
    fixtureId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    leagueSlug: fx.leagueSlug,
    leagueName: fx.leagueName,
    matchDate: fx.date,
    best,
    bookmakers: books,
  };
}

// ─── Fixture feed (1.1) — reuse the existing /api/fixtures feed ──────────────

/**
 * Pull the next-7-day upcoming fixtures from the existing fixture feed.
 * Returns null when the feed does not answer within the scan budget — the
 * caller then returns a partial result instead of erroring (1.7).
 *
 * The feed caches its own result for an hour, so after the first call this is a
 * local lookup (~10ms). The timeout only matters on a cold process, and it is
 * sized to give up before the phone does rather than to be maximally patient.
 */
async function fetchUpcomingFixtures(reqUrl: string): Promise<FixtureLite[] | null> {
  const origin = new URL(reqUrl).origin;
  const url = `${origin}/api/fixtures?days=${LOOKAHEAD_DAYS}&stats=0`;
  const result = await withTimeout(
    (async () => {
      // `no-store` on purpose: /api/fixtures keeps its own 1-hour in-process
      // cache, so this is a cheap local call once the sweep has run. Forcing
      // Next's fetch cache off stops a stale HTTP-layer copy outliving it.
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`fixture feed HTTP ${res.status}`);
      const data = (await res.json()) as { upcoming?: FixtureLite[] };
      return data.upcoming ?? [];
    })(),
    FEED_FETCH_TIMEOUT_MS,
    null,
    () =>
      console.warn(
        `[Arbitrage] Fixture feed did not answer within ${FEED_FETCH_TIMEOUT_MS}ms; returning a partial result`,
      ),
  );
  return result;
}

// ─── Route ────────────────────────────────────────────────────────────────────

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const isRefresh = url.searchParams.get("refresh") === "true";
  const cacheKey = getCacheKey(url);

  if (isRefresh) {
    cache.delete(cacheKey);
  } else {
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return Response.json(
        { ...cached.data, cache: { ...cached.data.cache, hit: true } },
        { headers: { "Cache-Control": "no-store", "X-Cache": "HIT" } },
      );
    }
    if (cached) cache.delete(cacheKey);
  }

  const rawMinProfit = Number(url.searchParams.get("minProfit"));
  const minProfit = clamp(
    Number.isFinite(rawMinProfit) ? rawMinProfit : DEFAULT_MIN_PROFIT,
    0.001,
    0.2,
  );
  const rawMaxCombinations = Number(url.searchParams.get("maxCombinations"));
  const maxCombinations = Math.round(
    clamp(
      Number.isFinite(rawMaxCombinations) && rawMaxCombinations > 0
        ? rawMaxCombinations
        : DEFAULT_MAX_COMBINATIONS,
      10,
      5000,
    ),
  );
  const rawStake = Number(url.searchParams.get("stake"));
  const totalStake = clamp(
    Number.isFinite(rawStake) && rawStake > 0 ? rawStake : DEFAULT_TOTAL_STAKE,
    1,
    1_000_000,
  );

  const startedAt = Date.now();
  const deadline = startedAt + SCAN_TIMEOUT_MS;
  const expired = () => Date.now() > deadline;
  let partial = false;

  const body: ArbitrageResponse = {
    generatedAt: new Date().toISOString(),
    totalCombinationsScanned: 0,
    qualifyingArbitrages: [],
    filters: {
      minProfit,
      maxCombinations,
      totalStake,
      minOdds: MIN_ODDS,
      lookaheadDays: LOOKAHEAD_DAYS,
    },
    matchesScanned: 0,
    matchesFetched: 0,
    matchesPriced: 0,
    partial: false,
    cache: { ttlMinutes: CACHE_TTL_MS / 60_000, hit: false },
  };

  try {
    const fixtures = await fetchUpcomingFixtures(req.url);
    if (fixtures === null) {
      // Feed did not answer in time — the 30s scan budget is what matters, so
      // hand back whatever we have (nothing yet) flagged as partial.
      partial = true;
      body.partial = true;
      body.message =
        "The fixture feed did not answer in time, so no match could be priced. " +
        "This is a partial scan, not an empty board.";
      // Deliberately NOT cached: caching a timeout is how a single cold start
      // became an hour of "no arbitrage" for everybody. The next caller retries.
      return Response.json(body, {
        headers: { "Cache-Control": "no-store", "X-Cache": "MISS" },
      });
    }

    // Only pre-match fixtures within the next 7 days.
    const now = Date.now();
    const horizon = now + LOOKAHEAD_DAYS * 24 * 60 * 60 * 1000;
    const upcoming = fixtures
      .filter((fx) => {
        if (fx.state !== "pre") return false;
        const kickoff = new Date(fx.date).getTime();
        return Number.isFinite(kickoff) && kickoff >= now && kickoff <= horizon;
      })
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    body.matchesFetched = upcoming.length;
    const pool = upcoming.slice(0, MAX_MATCHES);

    // Odds resolution runs concurrently; stop handing out work once the scan
    // budget is close to being spent so combination scanning keeps some time.
    const oddsBudget = new OddsBudget(API_ODDS_MAX_FETCHES);
    const resolved = await mapWithConcurrency(pool, ODDS_CONCURRENCY, async (fx) => {
      if (expired()) {
        partial = true;
        return null;
      }
      return resolveMatchOdds(fx, oddsBudget).catch(() => null);
    });

    const priced = resolved.filter((m): m is PricedMatch => m !== null);
    body.matchesScanned = priced.length;
    body.matchesPriced = priced.length;

    // Same-match evaluation only. Each fixture is judged independently: do its
    // three 1X2 prices sum to an implied probability below 1? Nothing is
    // combined across fixtures any more, because that was never an arbitrage.
    const arbs: ArbitrageOpportunity[] = [];
    for (const match of priced) {
      if (body.totalCombinationsScanned >= maxCombinations) {
        partial = true;
        break;
      }
      if (expired()) {
        partial = true;
        break;
      }
      body.totalCombinationsScanned++;
      arbs.push(...evaluateSameMatchArbitrage(match, totalStake, minProfit));
    }

    // Best margin first; a single-book dutch outranks a mixed one at equal margin
    // because it is executable at one counter.
    arbs.sort((a, b) => {
      if (b.profitMargin !== a.profitMargin) return b.profitMargin - a.profitMargin;
      return a.strategy === "SINGLE" ? -1 : 1;
    });
    body.qualifyingArbitrages = arbs;
    body.partial = partial;

    // Say why the board is empty. "Found nothing" and "could not price
    // anything" mean very different things to the user and used to look alike.
    if (priced.length === 0) {
      body.message =
        "No fixture in the next 7 days carried a complete bookmaker 1X2 market, " +
        "so nothing could be priced. Arbitrage needs real prices from all three " +
        "outcomes — model prices are never used.";
    } else if (arbs.length === 0) {
      body.message =
        `Scanned ${priced.length} priced fixture${priced.length === 1 ? "" : "s"}; ` +
        `none had a 1X2 market summing below 100% implied probability. ` +
        `That is the normal result — most books carry a margin.`;
    }

    console.info(
      `[Arbitrage] ${priced.length}/${upcoming.length} matches priced, ` +
        `${arbs.length} same-match arbitrage(s) (minProfit ${(minProfit * 100).toFixed(1)}%${partial ? ", PARTIAL" : ""})`,
    );

    // Only a complete scan is worth an hour of cache. A partial one records a
    // transient upstream problem and would freeze it in place.
    if (!partial) {
      cache.set(cacheKey, { data: body, timestamp: Date.now() });
    }

    return Response.json(body, {
      headers: { "Cache-Control": "no-store", "X-Cache": "MISS" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Arbitrage] Route failed: ${message}`);
    return Response.json(
      {
        ...body,
        generatedAt: new Date().toISOString(),
        error: "Arbitrage scan is temporarily unavailable.",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
