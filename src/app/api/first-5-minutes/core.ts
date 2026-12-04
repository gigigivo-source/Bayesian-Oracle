// ĞIGI GIVØ — First 5 Minutes Markets (real-data-only).
//
// Predicts whether a goal, corner or card happens inside the opening five
// minutes of upcoming fixtures (next 7 days). Three markets per fixture —
// goal, corner, card. There is deliberately NO penalty market: no data source
// in the app provides pre-match penalty rates (the mesh profile has no
// penalties field, the Bzzoiro xG fetcher exposes only xG, the ESPN summary
// has no penalty field, and referee_stats.penaltiesPerGame has zero writers
// and zero readers). Do not re-add a penalty market without a real source.
//
// Integrity contract:
//   1. REAL DATA ONLY — every published market is computed from real
//      per-team data (Bzzoiro rolling xG, ESPN form averages, mesh corner /
//      card / foul distributions). There is no league-anchor fallback, no
//      hash jitter, no synthetic baseline anywhere in this file.
//   2. OMISSION OVER FABRICATION — when a market has no real baseline for a
//      fixture it is OMITTED from the response for that fixture (and logged).
//      A fixture with no publishable market is skipped entirely.
//   3. FAIL-SOFT — a failing provider never breaks the response; the affected
//      market (or fixture) is simply not published.
//
// ── Model ────────────────────────────────────────────────────────────────────
// Every market is modelled as a Poisson arrival process over match time:
//
//   λ_match  = expected events for the WHOLE match (real per-team data only)
//   λ_window = λ_match × (5 / 96) × openingIntensity × tempo
//   P(Yes)   = 1 − exp(−λ_window)
//   fairOdds = 1 / P(outcome)
//   1xBet    = fair odds snapped to the 1xBet decimal ladder
//
// `openingIntensity` corrects the naive uniform-minute assumption with the
// observed shape of the opening five minutes (goals and especially cards are
// rarer than a uniform split implies; corners are close to uniform).
// Tempo/aggression adjustments are normalised against the scan's own real
// data (mean of the fetched values across this scan), never a static table.
//
// ── Sources ──────────────────────────────────────────────────────────────────
//   Goal baseline   — Bzzoiro rolling team xG (xgFor, last 5 finished),
//                     served from the persistent team_xg_cache while the
//                     team's next scheduled match is still in the future
//                     (see the cache section below), else ESPN summary form
//                     averages (gfAvg). Both teams required or the market is
//                     omitted.
//   Corner baseline — mesh corner distributions (both teams, n > 0).
//   Card baseline   — mesh card distributions (both teams, n > 0).
//   Aggression      — mesh foul distributions (optional; defaults to 1.0).

import {
  assessMarketConfidence,
  toConfidenceBreakdown,
  type MarketConfidenceBreakdown,
  type MarketDataQuality,
} from "@/lib/data/confidence";
import { resilientJson } from "@/lib/httpClient";
import type { MeshProfile } from "@/lib/engine/dataMesh";
import { getCachedMeshProfile } from "@/lib/engine/dataMesh";
import { fetchScoreboard, fetchSummary, type FixtureLite, type TeamLite } from "@/lib/espn";
import { fetchEventDetail, fetchTeamXgAverage } from "@/lib/va/xgFetcher";
import { resolveBzzoiroEvent } from "@/lib/va/oddsFetcher";
import { leagueTier } from "@/lib/leaguePriority";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// ─── Configuration ────────────────────────────────────────────────────────────

/** Fixture window shown on the page. */
const LOOKAHEAD_DAYS = 7;
/** In-process results are cached for one hour. */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** DB-backed cache row key — versioned to exclude pre-fix profiles. */
// Avoid serving responses built from profiles that may contain fabricated zeros.
const FIRST5_CACHE_KEY = "observed-v2";
/** DB-backed cache TTL: the persisted scan response is valid for 24 hours. */
const FIRST5_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** The prediction window, in minutes. */
const WINDOW_MINUTES = 5;
/** Effective match length including stoppage time. */
const MATCH_MINUTES = 96;
/** Upper bound on fixtures scored in one request (keeps the route bounded). */
const MAX_FIXTURES = 60;
/** Fixtures scored in parallel. */
const CONCURRENCY = 8;
/**
 * Per-fixture ceiling for the real-data fetch (mesh + Bzzoiro + ESPN
 * summary). A cold mesh profile fans out across many ESPN calls, so one
 * pathological fixture must never hold the whole feed hostage — on timeout
 * the fixture is skipped (no markets published for it).
 *
 * 60s covers the first scan of the day, when the persistent team xG cache
 * (team_xg_cache) is still cold and each team's rolling average really does
 * walk five finished matches over Bzzoiro one call at a time. Every later
 * scan reads the cache and finishes a fixture in under two seconds, so the
 * ceiling is only ever approached once per cold start.
 */
const REALDATA_TIMEOUT_MS = 60_000;
/** Hit-rate threshold that flips the "Likely Guaranteed" flag. */
export const GUARANTEED_HIT_RATE = 0.95;
/** Finished matches behind each Bzzoiro rolling xG average. */
const Xg_LAST_N = 5;

/**
 * Share of the match's events that land in minutes 0–5, relative to a uniform
 * split. Derived from observed opening-phase distributions: teams start
 * cautiously (goals ~0.45× uniform), referees are lenient early (cards
 * ~0.25×) and corners arrive almost uniformly from the first attacks (~0.78×).
 * There is no penalty entry — the penalty market does not exist (see header).
 */
const OPENING_INTENSITY = {
  goal: 0.45,
  corner: 0.78,
  card: 0.25,
} as const;

// ─── Public types ─────────────────────────────────────────────────────────────

export type First5MarketKey = "goal" | "corner" | "card";
export type First5Outcome = "Yes" | "No";
export type Confidence = "HIGH" | "MEDIUM" | "LOW";

/** One side of a dual-outcome market (Yes or No) with every displayed metric. */
export interface First5OutcomeSide {
  label: First5Outcome;
  /** Probability of this side. */
  probability: number;
  /** Same as probability — the displayed hit rate for this side. */
  hitRate: number;
  /** 1 / probability. */
  fairOdds: number;
  /** Fair odds snapped onto the 1xBet decimal ladder. */
  odds1xBet: number;
  confidence: Confidence;
}

export interface First5Market {
  id: string;
  key: First5MarketKey;
  /** e.g. "Goal in First 5 Minutes". */
  label: string;
  /** e.g. "Goal". */
  shortLabel: string;
  icon: string;
  /** The more likely outcome (kept for sorting / filters). */
  outcome: First5Outcome;
  /** P(event happens in minutes 0–5). */
  probability: number;
  /** Probability of the more likely outcome. */
  hitRate: number;
  /** 1 / hitRate. */
  fairOdds: number;
  /** 1xBet-style decimal prices for both sides. */
  odds: { yes: number; no: number; selected: number };
  /** Dual-outcome payload — both sides are always populated. */
  yes: First5OutcomeSide;
  no: First5OutcomeSide;
  /** True when either side has hit rate ≥ 95%. */
  isGuaranteed: boolean;
  confidence: Confidence;
  /** λ for the 5-minute window. */
  expectedInWindow: number;
  /** λ for the full match (the baseline the window is derived from). */
  expectedPerMatch: number;
  /**
   * Real provider names that supplied this market's baseline
   * (e.g. "Bzzoiro xG", "ESPN Mesh", "ESPN Form").
   */
  statsSource: string;
  /** Human-readable data provenance. */
  source: string;
  reason: string;
  /**
   * Always "real": synthetic markets are never published, so the tier is
   * invariant. Retained (rather than removed) because downstream consumers
   * (profit-maximizer) and the shared confidence annotation read this field.
   */
  dataQuality: MarketDataQuality;
  /** 0–100 model-confidence score (data quality 40% / source agreement 30% / stat completeness 30%). */
  confidenceScore: number;
  /** e.g. "Bzzoiro xG (Real)", "ESPN Mesh (Real)". */
  dataSourceDetail: string;
  /** Per-factor breakdown backing the score (drives the UI hover tooltip). */
  confidenceBreakdown: MarketConfidenceBreakdown;
}

export interface First5Match {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  homeLogo: string | null;
  awayLogo: string | null;
  league: string;
  leagueSlug: string;
  leagueTier: number;
  date: string;
  venue: string | null;
  /** Real provider names behind this fixture's markets. */
  statsSource: string;
  /** Only publishable (real-data) markets — never padded with fallbacks. */
  markets: First5Market[];
}

export interface First5MinutesResponse {
  generatedAt: string;
  windowMinutes: number;
  lookaheadDays: number;
  totalFixturesChecked: number;
  totalMatches: number;
  /** Markets produced for every match, in display order. */
  marketTypes: Array<{ key: First5MarketKey; label: string; icon: string }>;
  model: {
    description: string;
    matchMinutes: number;
    openingIntensity: Record<First5MarketKey, number>;
  };
  cache: { ttlMinutes: number; hit: boolean };
  matches: First5Match[];
  error?: string;
  /** A scan failed or was incomplete; results must not be mistaken for a complete feed. */
  warning?: string;
}

// ─── Cache ────────────────────────────────────────────────────────────────────

interface CacheEntry {
  data: First5MinutesResponse;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>();
// A scan is shared across query strings and refreshes in this process. This is
// not a distributed lock; separate server processes can still scan concurrently.
let scanInFlight: Promise<{ body: First5MinutesResponse; cacheable: boolean }> | null = null;
let dbReadInFlight: Promise<First5MinutesResponse | null> | null = null;

function upcomingOnly(body: First5MinutesResponse): First5MinutesResponse {
  const now = Date.now();
  const matches = body.matches.filter((match) => {
    const kickoff = Date.parse(match.date);
    return Number.isFinite(kickoff) && kickoff > now;
  });
  // Unpublished checked fixtures have no kickoff in legacy cache rows, so only
  // subtract removed published fixtures; the original skipped count is retained.
  const removed = body.matches.length - matches.length;
  return { ...body, matches, totalMatches: matches.length,
    totalFixturesChecked: Math.max(matches.length, body.totalFixturesChecked - removed) };
}

function getCacheKey(url: URL): string {
  const params = new URLSearchParams(url.searchParams);
  params.delete("refresh");
  const paramString = Array.from(params.keys())
    .sort()
    .map((key) => `${key}=${params.get(key)}`)
    .join("&");
  return `first-5-minutes:${LOOKAHEAD_DAYS}d:${paramString}`;
}

// ─── DB-backed cache (24h TTL, survives restarts) ─────────────────────────────
// The DB row is an optimisation on top of the in-memory cache: the first scan
// of the day is persisted so every later request — even in a brand-new process
// after a dev-server restart — is served in under a second. Both the read and
// the write fail soft: a database problem must never break the feed.

function formatAge(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

function toTimestamp(value: unknown): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

/**
 * Read the persisted scan response (cache_key = 'observed-v2'). Returns the body
 * when the row exists and is still inside its 24h TTL; null on a miss, an
 * expired or unparseable row, or a database error (logged once, then the
 * caller falls through to the in-memory cache / a fresh scan).
 */
async function readDbCache(): Promise<First5MinutesResponse | null> {
  try {
    const { db } = await import("@/db");
    const { first5Cache } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");

    const rows = await db
      .select()
      .from(first5Cache)
      .where(eq(first5Cache.cacheKey, FIRST5_CACHE_KEY))
      .limit(1);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return null;

    const expiresAt = toTimestamp(row.expiresAt);
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return null;

    const parsed = row.responseJson as First5MinutesResponse;
    if (parsed == null || typeof parsed !== "object" || !Array.isArray(parsed.matches) ||
        !parsed.matches.every((match) => match && typeof match.date === "string" && Array.isArray(match.markets)) ||
        !parsed.cache || typeof parsed.cache !== "object") return null;

    console.info(`[First5] DB cache HIT (age: ${formatAge(Date.now() - toTimestamp(row.generatedAt))})`);
    return parsed;
  } catch (error) {
    console.warn(`[First5] DB cache READ failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * UPSERT the scan response under cache_key = 'observed-v2' with a fresh 24h
 * expiry. Called only after a successful scan. Fail-soft: a write failure is
 * logged and swallowed — the caller still returns the fresh response.
 */
async function writeDbCache(body: First5MinutesResponse): Promise<void> {
  try {
    const { db } = await import("@/db");
    const { first5Cache } = await import("@/db/schema");
    const { sql } = await import("drizzle-orm");

    const now = new Date();
    const expiresAt = new Date(now.getTime() + FIRST5_CACHE_TTL_MS);

    await db
      .insert(first5Cache)
      .values({ cacheKey: FIRST5_CACHE_KEY, responseJson: body, generatedAt: now, expiresAt })
      .onConflictDoUpdate({
        target: first5Cache.cacheKey,
        set: {
          responseJson: body,
          generatedAt: now,
          expiresAt: sql`now() + interval '24 hours'`,
        },
      });

    console.info(`[First5] DB cache WRITE — expires at ${expiresAt.toISOString()}`);
  } catch (error) {
    console.warn(`[First5] DB cache WRITE failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ─── Persistent team xG cache (invalidated when the team plays again) ─────────
// A rolling team xG average costs ~6 Bzzoiro calls (the last five finished
// matches, one request each, plus the list request); a fixture needs two of
// them. With 8 fixtures in flight that queues at Bzzoiro and fixtures blow
// through the per-fixture ceiling, so the average is persisted per team and
// reused across scans.
//
// Invalidation is event-based, never time-based: the row carries the date of
// the team's next scheduled match and is a HIT only while now() < next_match_at
// — i.e. until the team actually plays again, at which point the average is
// recomputed from the newer finished matches. A row whose next_match_at is
// NULL (no scheduled match known, provider unavailable) is never a hit, so the
// cache can only ever be as stale as the provider's own fixture list.
//
// Everything here is fail-soft, mirroring the DB response cache above: a read
// error falls through to the live fetch, a write error still returns the
// freshly fetched value, and the public feed never fails because of a cache
// problem.

/** Bzzoiro base URL — same env override the VA fetchers use. */
const BZOOIRO_BASE = (() => {
  const raw = (process.env.BZOOIRO_BASE ?? "https://sports.bzzoiro.com/api/v2").trim();
  return raw.replace(/\/+$/, "");
})();

/** The subset of a Bzzoiro event row this cache needs. */
interface BzTeamEventRow {
  id?: unknown;
  event_date?: unknown;
}

interface BzPage<T> {
  results?: T[];
}

let warnedNoBzKey = false;

function getBzzoiroKey(): string {
  return (process.env.BZOOIRO_KEY ?? "").trim();
}

/**
 * Bzzoiro GET, mirroring xgFetcher's private bzGet exactly: same base URL,
 * same `Authorization: Token ${key}` header, same 3s ceiling, same
 * fail-soft `null` on a missing key or any failure. It is duplicated here
 * (rather than imported) because the fetcher's helper is module-private.
 */
async function bzGet<T>(path: string): Promise<T | null> {
  const key = getBzzoiroKey();
  if (!key) {
    if (!warnedNoBzKey) {
      console.info("[First5][Bzzoiro] BZOOIRO_KEY not set — skipping Bzzoiro calls");
      warnedNoBzKey = true;
    }
    return null;
  }
  return resilientJson<T>(`${BZOOIRO_BASE}${path}`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: 3000,
    totalTimeoutMs: 3000,
    retries: 0,
    cacheTtlMs: 0,
  });
}

/** Page rows from either a `{results}` envelope or a bare array. */
function teamEventRows(data: BzPage<BzTeamEventRow> | BzTeamEventRow[] | null): BzTeamEventRow[] {
  if (Array.isArray(data)) return data;
  const results = data?.results;
  return Array.isArray(results) ? results : [];
}

/** Parse a Bzzoiro `event_date` (ISO string or Date) into a Date, else null. */
function toEventDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const trimmed = value.trim();
    const ms = Date.parse(trimmed.length === 10 ? `${trimmed}T00:00:00Z` : trimmed);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

/**
 * The most recent finished-match date inside the same window the rolling
 * average walks — GET /events/?team_id={id}&status=finished&limit={Xg_LAST_N}
 * — or null when the provider returns nothing usable. Recorded as the cache
 * row's `based_on_through_at` (provenance; nothing is published from it).
 */
async function fetchLastFinishedAt(teamId: number): Promise<Date | null> {
  const data = await bzGet<BzPage<BzTeamEventRow> | BzTeamEventRow[]>(
    `/events/?team_id=${encodeURIComponent(String(teamId))}&status=finished&limit=${Xg_LAST_N}`,
  );
  let latest: Date | null = null;
  for (const row of teamEventRows(data)) {
    const at = toEventDate(row.event_date);
    if (at && (!latest || at.getTime() > latest.getTime())) latest = at;
  }
  return latest;
}

/**
 * Per-scan tally behind the single aggregate "[First5] xG cache: N hits,
 * M misses" line. One scan = one GET(); the counters are reset when the
 * real-data pass starts and reported once when it ends — never per fixture.
 */
const xgCacheScan = { hits: 0, misses: 0 };

function resetXgCacheScan(): void {
  xgCacheScan.hits = 0;
  xgCacheScan.misses = 0;
}

function logXgCacheScan(): void {
  console.info(`[First5] xG cache: ${xgCacheScan.hits} hits, ${xgCacheScan.misses} misses`);
}

let warnedXgCacheRead = false;
let warnedXgCacheWrite = false;

/**
 * Lazy handle on the plumbing the team xG cache needs. One shared promise, so
 * that a scan with eight fixtures in flight loads the database module exactly
 * once instead of racing eight dynamic imports — the same fail-soft,
 * dynamically-imported pattern the response cache above uses. A failed load
 * clears the promise so the next scan can try again.
 */
type TeamXgCacheDb = {
  db: typeof import("@/db")["db"];
  teamXgCache: typeof import("@/db/schema")["teamXgCache"];
  eq: typeof import("drizzle-orm")["eq"];
  sql: typeof import("drizzle-orm")["sql"];
};

let teamXgCacheDbPromise: Promise<TeamXgCacheDb> | null = null;

function loadTeamXgCacheDb(): Promise<TeamXgCacheDb> {
  if (!teamXgCacheDbPromise) {
    teamXgCacheDbPromise = (async () => {
      const { db } = await import("@/db");
      const { teamXgCache } = await import("@/db/schema");
      const { eq, sql } = await import("drizzle-orm");
      return { db, teamXgCache, eq, sql };
    })().catch((error: unknown) => {
      teamXgCacheDbPromise = null;
      throw error;
    });
  }
  return teamXgCacheDbPromise;
}

/** A cache row as the route consumes it (numeric columns arrive as strings). */
interface CachedTeamXg {
  xgFor: number;
  xgAgainst: number;
  samples: number;
  nextMatchAt: Date | null;
}

/**
 * Read the team's cache row. Fail-soft: a database error is logged once and
 * reported as a miss, so the caller falls through to a live xG fetch instead
 * of failing the fixture.
 */
async function readTeamXgCache(teamId: number): Promise<CachedTeamXg | null> {
  try {
    const { db, teamXgCache, eq } = await loadTeamXgCacheDb();

    const rows = await db
      .select()
      .from(teamXgCache)
      .where(eq(teamXgCache.teamId, teamId))
      .limit(1);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return null;

    // numeric columns come back as strings from the pg driver.
    const xgFor = Number(row.xgFor);
    const xgAgainst = Number(row.xgAgainst);
    const samples = Number(row.samples);
    if (!Number.isFinite(xgFor) || !Number.isFinite(xgAgainst) || !Number.isFinite(samples)) {
      return null;
    }
    return { xgFor, xgAgainst, samples, nextMatchAt: toEventDate(row.nextMatchAt) };
  } catch (error) {
    if (!warnedXgCacheRead) {
      warnedXgCacheRead = true;
      console.warn(
        `[First5] xG cache READ failed (using live Bzzoiro fetches instead): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }
}

/**
 * UPSERT the team's rolling average. Fail-soft: a write error is logged once
 * and swallowed — the freshly fetched value is still returned to the caller,
 * only the next scan has to pay for it again.
 */
async function writeTeamXgCache(entry: {
  teamId: number;
  xgFor: number;
  xgAgainst: number;
  samples: number;
  basedOnThroughAt: Date;
  nextMatchAt: Date | null;
}): Promise<void> {
  try {
    const { db, teamXgCache, sql } = await loadTeamXgCacheDb();

    const values = {
      teamId: entry.teamId,
      xgFor: String(entry.xgFor),
      xgAgainst: String(entry.xgAgainst),
      samples: entry.samples,
      basedOnThroughAt: entry.basedOnThroughAt,
      nextMatchAt: entry.nextMatchAt,
    };

    await db
      .insert(teamXgCache)
      .values(values)
      .onConflictDoUpdate({
        target: teamXgCache.teamId,
        set: {
          xgFor: values.xgFor,
          xgAgainst: values.xgAgainst,
          samples: values.samples,
          basedOnThroughAt: values.basedOnThroughAt,
          nextMatchAt: values.nextMatchAt,
          updatedAt: sql`now()`,
        },
      });

    console.info(
      `[First5] xG cache write: team ${entry.teamId} — next match at ` +
      `${entry.nextMatchAt ? entry.nextMatchAt.toISOString() : "none"}`,
    );
  } catch (error) {
    if (!warnedXgCacheWrite) {
      warnedXgCacheWrite = true;
      console.warn(
        `[First5] xG cache WRITE failed (value still used for this scan): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * One-time cleanup: delete rows with invalid next_match_at values.
 * Runs once per scan at the top, before the cache read loop.
 * Invalid = NULL or > now() + 30 days (next-season fixtures).
 */
async function clearInvalidTeamXgCache(): Promise<void> {
  try {
    const { db, teamXgCache, sql } = await loadTeamXgCacheDb();
    const maybeDelete = (db as unknown as { delete?: unknown }).delete;
    if (typeof maybeDelete !== "function") {
      console.info(`[First5] xG cache: cleared 0 rows with invalid next_match_at`);
      return;
    }
    try {
      const deleted = await db
        .delete(teamXgCache)
        .where(sql`next_match_at IS NULL OR next_match_at > now() + interval '30 days'`)
        .returning();
      const count = Array.isArray(deleted) ? deleted.length : 0;
      console.info(`[First5] xG cache: cleared ${count} rows with invalid next_match_at`);
    } catch {
      try {
        await db
          .delete(teamXgCache)
          .where(sql`next_match_at IS NULL OR next_match_at > now() + interval '30 days'`);
        console.info(`[First5] xG cache: cleared 0 rows with invalid next_match_at`);
      } catch (inner) {
        throw inner;
      }
    }
  } catch (error) {
    console.warn(
      `[First5] xG cache clear failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Normalise a club name for cross-provider fixture matching. ESPN calls a
 * club "1. FC Union Berlin" while Bzzoiro calls it "Union Berlin"; compare on
 * the normalised form (lowercase, accents stripped, common club prefixes like
 * FC/SC/TSG removed, punctuation gone, whitespace collapsed) so the
 * next_match_at lookup stops returning null for names that differ only by a
 * prefix, case or accent. A null next_match_at row is wiped by the scan-start
 * cleanup and refetched from Bzzoiro on every scan — the exact waste this
 * fixes.
 */
function normaliseTeamName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .replace(/\b(\d+\.\s*)?(fc|cf|sc|afc|ac|as|tsg|vfb|vfl|sv|bsc|fsv|sk|fk|bk|if)\b\.?/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The fixture-facing entry point: a team's rolling xG average, from the
 * persistent cache when it is still valid.
 *
 *   1. A row whose next_match_at lies in the future is a HIT — zero Bzzoiro
 *      calls. So is every other fixture in the scan that needs the same team.
 *   2. Otherwise the live average is fetched (fetchTeamXgAverage, last
 *      Xg_LAST_N finished matches). A null average is returned as-is and
 *      NOT cached, so a provider hiccup is retried on the next scan.
 *   3. On a value, next_match_at is computed locally from the scan's own
 *      fixture list (source of truth), and the row is UPSERTed — next time
 *      this team is asked for, it is a HIT until it plays again.
 *
 * Returns exactly the shape the goal baseline consumes; null means "no real
 * average", which omits the goal market for the fixture, as before.
 */
export async function getTeamXgCached(
  teamId: number,
  teamName: string = "",
  allFixtures: FixtureLite[] = [],
): Promise<{ xgFor: number; xgAgainst: number; samples: number } | null> {
  if (!Number.isFinite(teamId) || teamId <= 0) return null;

  const cachedRow = await readTeamXgCache(teamId);
  if (cachedRow?.nextMatchAt && Date.now() < cachedRow.nextMatchAt.getTime()) {
    xgCacheScan.hits++;
    return {
      xgFor: cachedRow.xgFor,
      xgAgainst: cachedRow.xgAgainst,
      samples: cachedRow.samples,
    };
  }
  xgCacheScan.misses++;

  const avg = await fetchTeamXgAverage(teamId, Xg_LAST_N).catch(() => null);
  if (
    !avg ||
    avg.xgFor == null ||
    avg.xgAgainst == null ||
    !Number.isFinite(avg.xgFor) ||
    !Number.isFinite(avg.xgAgainst)
  ) {
    return null;
  }

  const lastFinishedAt = await fetchLastFinishedAt(teamId).catch(() => null);

  const now = Date.now();
  const target = normaliseTeamName(teamName);
  const upcoming = allFixtures
    .filter((f) => {
      const h = normaliseTeamName(f.home?.name || "");
      const a = normaliseTeamName(f.away?.name || "");
      return (h === target || a === target) && new Date(f.date).getTime() > now;
    })
    .sort((x, y) => new Date(x.date).getTime() - new Date(y.date).getTime());
  let nextMatchAt = upcoming.length > 0 ? new Date(upcoming[0].date) : null;

  // Ambiguity fallback: for names whose normalised form matches nothing
  // (e.g. "Milan" vs "AC Milan" / "Inter Milan"), the original exact
  // case-insensitive comparison is the safe path — if the normalised compare
  // produced zero matches but it finds a fixture, use it.
  if (!nextMatchAt) {
    const t = teamName.trim().toLowerCase();
    const legacy = allFixtures
      .filter(
        (f) =>
          ((f.home?.name || "").trim().toLowerCase() === t ||
            (f.away?.name || "").trim().toLowerCase() === t) &&
          new Date(f.date).getTime() > now,
      )
      .sort((x, y) => new Date(x.date).getTime() - new Date(y.date).getTime());
    nextMatchAt = legacy.length > 0 ? new Date(legacy[0].date) : null;
  }

  await writeTeamXgCache({
    teamId,
    xgFor: avg.xgFor,
    xgAgainst: avg.xgAgainst,
    samples: avg.samples,
    // The average covers everything up to the newest finished match it walked.
    // If the provider gave no usable date, the observation time is the
    // conservative (never-earlier) stamp for this provenance column — the
    // invalidation itself is driven solely by next_match_at.
    basedOnThroughAt: lastFinishedAt ?? new Date(),
    nextMatchAt,
  });

  return { xgFor: avg.xgFor, xgAgainst: avg.xgAgainst, samples: avg.samples };
}

// ─── Small helpers ────────────────────────────────────────────────────────────

const MARKET_META: Record<First5MarketKey, { label: string; shortLabel: string; icon: string }> = {
  goal: { label: "Goal in First 5 Minutes", shortLabel: "Goal", icon: "⚽" },
  corner: { label: "Corner in First 5 Minutes", shortLabel: "Corner", icon: "🏁" },
  card: { label: "Card in First 5 Minutes", shortLabel: "Card", icon: "🟨" },
};

const MARKET_ORDER: First5MarketKey[] = ["goal", "corner", "card"];

/**
 * Competitions included in the feed — an explicit whitelist (every slug
 * verified against the league catalogue, LEAGUE_MAP in src/lib/leagues.ts):
 *   - Top-5 European domestic leagues
 *   - Their domestic cups (FA Cup, EFL Cup, Copa del Rey, DFB-Pokal,
 *     Coppa Italia, Coupe de France)
 *   - UEFA club competitions (Champions, Europa, Conference)
 *
 * Selection is whitelist-only, NOT tier-based: anything outside this set
 * (Championship, Belgian Pro League, Greek Super League, …) is never fetched.
 */
const ALLOWED_LEAGUES = new Set([
  "eng.1", "esp.1", "ita.1", "ger.1", "fra.1",
  "eng.fa", "eng.league_cup",
  "esp.copa_del_rey", "ita.coppa_italia",
  "ger.dfb_pokal", "fra.coupe_de_france",
  "uefa.champions", "uefa.europa", "uefa.europa.conf",
]);

function round(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function formatMatch(fx: FixtureLite): string {
  return `${fx.home.name} vs ${fx.away.name}`;
}

function dateRange(days: number): string {
  const from = new Date();
  const to = new Date(from);
  to.setDate(from.getDate() + days);
  const fmt = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "");
  return `${fmt(from)}-${fmt(to)}`;
}

/** Poisson: probability of at least one arrival given the window intensity. */
export function atLeastOne(lambda: number): number {
  return 1 - Math.exp(-Math.max(0, lambda));
}

/**
 * Confidence from the outcome's own probability:
 *   HIGH   ≥ 80%
 *   MEDIUM 60% – 79%
 *   LOW    < 60%
 */
export function confidenceFor(probability: number): Confidence {
  if (probability >= 0.8) return "HIGH";
  if (probability >= 0.6) return "MEDIUM";
  return "LOW";
}

/** Decimal odds, never quoted below the 1.01 floor books use. */
export function fairOddsFor(probability: number): number {
  const safe = clamp(probability, 1e-4, 0.999);
  return round(1 / safe, 2);
}

/**
 * Snap decimal odds onto the 1xBet-style ladder:
 *   < 1.20  → 0.005 ticks  (1.03, 1.125)
 *   < 2.00  → 0.01 ticks   (1.5)
 *   < 3.00  → 0.02 ticks
 *   < 10.0  → 0.10 ticks   (5.8)
 *   ≥ 10.0  → integers     (15)
 */
export function round1xBetOdds(odds: number): number {
  const value = Math.max(1.01, odds);
  if (value < 1.2) return round(Math.round(value * 200) / 200, 3);
  if (value < 2) return round(Math.round(value * 100) / 100, 2);
  if (value < 3) return round(Math.round(value * 50) / 50, 2);
  if (value < 10) return round(Math.round(value * 10) / 10, 1);
  return Math.round(value);
}

export function bookOddsFor(probability: number): number {
  return round1xBetOdds(fairOddsFor(probability));
}

// ─── Real per-team data (one fetch per fixture) ───────────────────────────────

/**
 * Everything real this fixture yielded. Any `null` pair means the
 * corresponding market is NOT published for this fixture — there is no
 * fallback, mirroring, or league-average substitution.
 */
interface RealFixtureData {
  fx: FixtureLite;
  /** Per-team goal expectation: Bzzoiro xgFor, else ESPN form gfAvg. */
  homeGoals: number | null;
  awayGoals: number | null;
  /** Which real source supplied the goal baseline (for the reason string). */
  goalSource: string | null;
  /** Sample counts behind the goal baseline (xG matches / form games). */
  homeGoalSamples: number | null;
  awayGoalSamples: number | null;
  /** Mesh corner means (null unless the distribution has n > 0). */
  homeCorners: number | null;
  awayCorners: number | null;
  /** Mesh card means (null unless the distribution has n > 0). */
  homeCards: number | null;
  awayCards: number | null;
  /** Mesh foul means for the aggression adjustment (optional). */
  homeFouls: number | null;
  awayFouls: number | null;
  /** Mesh sample counts (finished matches averaged) for the reason strings. */
  homeMeshSamples: number | null;
  awayMeshSamples: number | null;
}

/**
 * A mesh distribution mean is real data only when it was averaged over at
 * least one finished match (n > 0). A { mean: 0, n: 0 } distribution (e.g.
 * corners on a season-aggregates-only profile) is absence of data, not a
 * zero average — publishing λ = 0 from it would be fabrication.
 */
function meshMean(
  profile: MeshProfile | null,
  field: "corners" | "cards" | "fouls",
): number | null {
  const dist = profile?.[field];
  if (!dist || dist.n <= 0) return null;
  return typeof dist.mean === "number" && Number.isFinite(dist.mean) ? dist.mean : null;
}

function meshSamples(profile: MeshProfile | null): number | null {
  return profile && profile.samples > 0 ? profile.samples : null;
}

/**
 * Goal baseline, real sources only. Bzzoiro rolling xG first (xgFor per
 * team); when either side is missing, ESPN summary form averages (gfAvg per
 * team, gated on at least one form game — a 0.00 average over zero games is
 * absence of data, not a zero). Returns nulls when neither source delivers
 * both teams, and the goal market is then omitted.
 */
async function fetchGoalBaseline(fx: FixtureLite, allFixtures: FixtureLite[]): Promise<{
  home: number | null;
  away: number | null;
  source: string | null;
  homeSamples: number | null;
  awaySamples: number | null;
}> {
  const empty = { home: null, away: null, source: null, homeSamples: null, awaySamples: null };

  try {
    const bzEvent = await resolveBzzoiroEvent(fx).catch(() => null);
    if (bzEvent?.eventId) {
      const detail = await fetchEventDetail(bzEvent.eventId).catch(() => null);
      if (detail?.homeTeamId != null && detail?.awayTeamId != null) {
        const [h, a] = await Promise.all([
          getTeamXgCached(detail.homeTeamId, fx.home.name, allFixtures).catch(() => null),
          getTeamXgCached(detail.awayTeamId, fx.away.name, allFixtures).catch(() => null),
        ]);
        if (h?.xgFor != null && a?.xgFor != null) {
          return {
            home: h.xgFor,
            away: a.xgFor,
            source: "Bzzoiro xG",
            homeSamples: h.samples,
            awaySamples: a.samples,
          };
        }
      }
    }
  } catch {
    // fail-soft → ESPN form fallback below
  }

  try {
    const sum = await fetchSummary(fx.leagueSlug, fx.id).catch(() => null);
    const homeGames = sum?.homeForm?.games?.length ?? 0;
    const awayGames = sum?.awayForm?.games?.length ?? 0;
    const homeAvg = sum?.homeForm?.gfAvg;
    const awayAvg = sum?.awayForm?.gfAvg;
    if (
      homeGames > 0 &&
      awayGames > 0 &&
      typeof homeAvg === "number" &&
      Number.isFinite(homeAvg) &&
      typeof awayAvg === "number" &&
      Number.isFinite(awayAvg)
    ) {
      return {
        home: homeAvg,
        away: awayAvg,
        source: "ESPN Form",
        homeSamples: homeGames,
        awaySamples: awayGames,
      };
    }
  } catch {
    // fail-soft → goal market omitted for this fixture
  }

  return empty;
}

async function fetchRealFixtureData(fx: FixtureLite, allFixtures: FixtureLite[]): Promise<RealFixtureData> {
  const [homeMesh, awayMesh, goals] = await Promise.all([
    getCachedMeshProfile(fx.home.name, fx.leagueSlug).catch(() => null),
    getCachedMeshProfile(fx.away.name, fx.leagueSlug).catch(() => null),
    fetchGoalBaseline(fx, allFixtures),
  ]);

  return {
    fx,
    homeGoals: goals.home,
    awayGoals: goals.away,
    goalSource: goals.source,
    homeGoalSamples: goals.homeSamples,
    awayGoalSamples: goals.awaySamples,
    homeCorners: meshMean(homeMesh, "corners"),
    awayCorners: meshMean(awayMesh, "corners"),
    homeCards: meshMean(homeMesh, "cards"),
    awayCards: meshMean(awayMesh, "cards"),
    homeFouls: meshMean(homeMesh, "fouls"),
    awayFouls: meshMean(awayMesh, "fouls"),
    homeMeshSamples: meshSamples(homeMesh),
    awayMeshSamples: meshSamples(awayMesh),
  };
}

// ─── Scan-level normalisation (real data only) ────────────────────────────────

/**
 * League-average analogues for the tempo/aggression adjustments, computed
 * from the real values fetched in THIS scan — never from a static anchor
 * table. Null when the scan yielded no usable totals (adjustment → 1.0).
 */
interface ScanAverages {
  goalTotalAvg: number | null;
  foulTotalAvg: number | null;
}

function computeScanAverages(rows: RealFixtureData[]): ScanAverages {
  const goalTotals = rows
    .filter((r) => r.homeGoals != null && r.awayGoals != null)
    .map((r) => (r.homeGoals as number) + (r.awayGoals as number));
  const foulTotals = rows
    .filter((r) => r.homeFouls != null && r.awayFouls != null)
    .map((r) => (r.homeFouls as number) + (r.awayFouls as number));
  const mean = (xs: number[]): number | null =>
    xs.length > 0 ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
  return { goalTotalAvg: mean(goalTotals), foulTotalAvg: mean(foulTotals) };
}

/**
 * Tempo multiplier: sides scoring above the scan's real goal average start
 * faster. Bounded so one noisy input can never dominate the intensity.
 */
function tempoFactor(goalTotal: number, scanAvg: number | null): number {
  if (scanAvg == null || scanAvg <= 0) return 1;
  return clamp(goalTotal / Math.max(0.5, scanAvg), 0.8, 1.25);
}

/** Aggression multiplier from real mesh fouls vs the scan's foul average. */
function aggressionFactor(foulTotal: number | null, scanAvg: number | null): number {
  if (foulTotal == null || scanAvg == null || scanAvg <= 0) return 1;
  return clamp(foulTotal / Math.max(1, scanAvg), 0.8, 1.25);
}

// ─── Market construction ─────────────────────────────────────────────────────

function buildOutcome(label: First5Outcome, probability: number): First5OutcomeSide {
  const hitRate = round(probability);
  return {
    label,
    probability: hitRate,
    hitRate,
    fairOdds: fairOddsFor(probability),
    odds1xBet: bookOddsFor(probability),
    confidence: confidenceFor(probability),
  };
}

function buildMarket(
  fx: FixtureLite,
  key: First5MarketKey,
  perMatch: number,
  adjustment: number,
  sourceNames: string[],
  detail: string,
): First5Market {
  const meta = MARKET_META[key];
  const uniformShare = WINDOW_MINUTES / MATCH_MINUTES;
  const lambdaWindow = perMatch * uniformShare * OPENING_INTENSITY[key] * adjustment;
  const probability = clamp(atLeastOne(lambdaWindow), 0.0005, 0.9995);
  const yes = buildOutcome("Yes", probability);
  const no = buildOutcome("No", 1 - probability);
  const outcome: First5Outcome = probability >= 0.5 ? "Yes" : "No";
  const selected = outcome === "Yes" ? yes : no;
  const statsSource = sourceNames.join(" + ");

  // Every published market is real by construction: full data-quality credit,
  // agreement over the contributing real sources, 100% real inputs.
  const assessment = assessMarketConfidence({
    dataQuality: "real",
    sourceCount: sourceNames.length,
    completenessPct: 100,
    sourceNames,
  });

  return {
    id: `${fx.id}-${key}`,
    key,
    label: meta.label,
    shortLabel: meta.shortLabel,
    icon: meta.icon,
    outcome,
    probability: round(probability),
    hitRate: selected.hitRate,
    fairOdds: selected.fairOdds,
    odds: {
      yes: yes.odds1xBet,
      no: no.odds1xBet,
      selected: selected.odds1xBet,
    },
    yes,
    no,
    isGuaranteed: yes.hitRate >= GUARANTEED_HIT_RATE || no.hitRate >= GUARANTEED_HIT_RATE,
    confidence: selected.confidence,
    expectedInWindow: round(lambdaWindow),
    expectedPerMatch: round(perMatch, 2),
    statsSource,
    source: statsSource,
    reason:
      `${detail} → ${round(lambdaWindow, 3)} expected ${meta.shortLabel.toLowerCase()} ` +
      `events in minutes 0–${WINDOW_MINUTES} ` +
      `(opening intensity ${OPENING_INTENSITY[key]}× uniform, tempo ${adjustment.toFixed(2)}×). ` +
      `Poisson P(at least one) = ${(probability * 100).toFixed(1)}% · real per-team data.`,
    dataQuality: assessment.dataQuality,
    confidenceScore: assessment.confidenceScore,
    dataSourceDetail: assessment.dataSourceDetail,
    confidenceBreakdown: toConfidenceBreakdown(assessment),
  };
}

/**
 * Publishable markets for one fixture — real data only. Each market needs
 * BOTH teams' inputs; anything missing is omitted (and logged), never
 * mirrored, never substituted. Returns null when nothing is publishable.
 */
function buildMarkets(
  row: RealFixtureData,
  scan: ScanAverages,
): First5Market[] | null {
  const { fx } = row;
  const markets: First5Market[] = [];
  const omission = (key: string) =>
    console.info(`[First5] ${formatMatch(fx)}: ${key} market omitted (no real baseline)`);

  const goalTotal =
    row.homeGoals != null && row.awayGoals != null ? row.homeGoals + row.awayGoals : null;
  const foulTotal =
    row.homeFouls != null && row.awayFouls != null ? row.homeFouls + row.awayFouls : null;
  const tempo = goalTotal != null ? tempoFactor(goalTotal, scan.goalTotalAvg) : 1;
  const aggression = aggressionFactor(foulTotal, scan.foulTotalAvg);

  // Goal — Bzzoiro xG or ESPN form (both teams required).
  if (goalTotal != null && row.goalSource) {
    const perMatch = clamp(goalTotal, 0.6, 6);
    const sampleNote =
      row.homeGoalSamples != null && row.awayGoalSamples != null
        ? ` over ${row.homeGoalSamples}/${row.awayGoalSamples} matches`
        : "";
    markets.push(
      buildMarket(
        fx,
        "goal",
        perMatch,
        tempo,
        [row.goalSource],
        `${row.goalSource} ${goalTotal.toFixed(2)} combined (home ${row.homeGoals?.toFixed(2)}, away ${row.awayGoals?.toFixed(2)}${sampleNote})`,
      ),
    );
  } else {
    omission("goal");
  }

  // Corner / card — mesh distributions (both teams, n > 0, required).
  const cornerTotal =
    row.homeCorners != null && row.awayCorners != null ? row.homeCorners + row.awayCorners : null;
  if (cornerTotal != null) {
    markets.push(
      buildMarket(
        fx,
        "corner",
        clamp(cornerTotal, 3, 18),
        tempo,
        ["ESPN Mesh"],
        `mesh corner averages ${cornerTotal.toFixed(1)}/match (home ${row.homeCorners?.toFixed(1)}, away ${row.awayCorners?.toFixed(1)} over ${row.homeMeshSamples ?? "?"}/${row.awayMeshSamples ?? "?"} matches)`,
      ),
    );
  } else {
    omission("corner");
  }

  const cardTotal =
    row.homeCards != null && row.awayCards != null ? row.homeCards + row.awayCards : null;
  if (cardTotal != null) {
    markets.push(
      buildMarket(
        fx,
        "card",
        clamp(cardTotal, 1, 10),
        aggression,
        ["ESPN Mesh"],
        `mesh card averages ${cardTotal.toFixed(1)}/match (home ${row.homeCards?.toFixed(1)}, away ${row.awayCards?.toFixed(1)} over ${row.homeMeshSamples ?? "?"}/${row.awayMeshSamples ?? "?"} matches)`,
      ),
    );
  } else {
    omission("card");
  }

  // No penalty market: no source in the app provides pre-match penalty rates
  // (see the header comment). It is omitted by design, not by accident.

  return markets.length > 0 ? markets : null;
}

// ─── Fixture + data plumbing ──────────────────────────────────────────────────

function teamLogo(team: TeamLite): string | null {
  return team.logo ?? null;
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout?: () => void,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T | null>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(null);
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

/** Fetch and validate each daily scoreboard before normalising its fixtures. */
async function fetchUpcomingFixtures(): Promise<{ fixtures: FixtureLite[]; failed: boolean }> {
  console.info("[First5] scanning whitelisted leagues");
  const [from, to] = dateRange(LOOKAHEAD_DAYS).split("-");
  const first = Date.parse(`${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}T00:00:00Z`);
  const last = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}T00:00:00Z`);
  const days: string[] = [];
  for (let time = first; time <= last; time += 24 * 60 * 60 * 1000) {
    days.push(new Date(time).toISOString().slice(0, 10).replace(/-/g, ""));
  }
  const boards = await Promise.all(Array.from(ALLOWED_LEAGUES, async (slug) => {
    const fixtures: FixtureLite[] = [];
    let failed = false;
    for (const day of days) {
      try {
        // fetchScoreboard collapses provider failures to []; inspect the same
        // cached payload first so a failed day cannot masquerade as empty.
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${day}&limit=50`;
        const data = await resilientJson<{ events?: unknown }>(url, {
          revalidate: 60, cacheTtlMs: 60_000, timeoutMs: 3000, totalTimeoutMs: 3000, retries: 0,
        });
        if (!data || !Array.isArray(data.events)) {
          failed = true;
          continue;
        }
        const dayFixtures = await fetchScoreboard(slug, day);
        if (!Array.isArray(dayFixtures) || dayFixtures.length < data.events.length) {
          failed = true;
          continue;
        }
        fixtures.push(...dayFixtures);
      } catch (error) {
        failed = true;
        console.warn(`[First5] Fixture feed failed for ${slug} ${day}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { fixtures, failed };
  }));

  const now = Date.now();
  const horizon = now + LOOKAHEAD_DAYS * 24 * 60 * 60 * 1000;
  const seen = new Set<string>();
  const fixtures = boards.flatMap((board) => board.fixtures)
    .filter((fx) => {
      if (fx.state !== "pre" || seen.has(fx.id)) return false;
      const kickoff = new Date(fx.date).getTime();
      if (!Number.isFinite(kickoff) || kickoff <= now || kickoff > horizon) return false;
      seen.add(fx.id);
      return true;
    })
    .sort((left, right) => {
      const byDate = new Date(left.date).getTime() - new Date(right.date).getTime();
      return byDate !== 0 ? byDate : leagueTier(left) - leagueTier(right);
    });
  return { fixtures, failed: boards.some((board) => board.failed) };
}

function buildMatch(fx: FixtureLite, markets: First5Market[]): First5Match {
  const sources = [...new Set(markets.flatMap((m) => m.statsSource.split(" + ")))];
  return {
    fixtureId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    homeLogo: teamLogo(fx.home),
    awayLogo: teamLogo(fx.away),
    league: fx.leagueName,
    leagueSlug: fx.leagueSlug,
    leagueTier: leagueTier(fx),
    date: fx.date,
    venue: fx.venue,
    statsSource: sources.join(" + "),
    markets,
  };
}

function emptyResponse(overrides: Partial<First5MinutesResponse> = {}): First5MinutesResponse {
  return {
    generatedAt: new Date().toISOString(),
    windowMinutes: WINDOW_MINUTES,
    lookaheadDays: LOOKAHEAD_DAYS,
    totalFixturesChecked: 0,
    totalMatches: 0,
    marketTypes: MARKET_ORDER.map((key) => ({
      key,
      label: MARKET_META[key].label,
      icon: MARKET_META[key].icon,
    })),
    model: {
      description:
        "Poisson arrival model: λ_window = λ_match × (5 / 96) × opening intensity × tempo. " +
        "λ_match comes from real per-team data only (Bzzoiro rolling xG or ESPN form " +
        "averages for goals; mesh corner/card distributions). Markets without a real " +
        "baseline are omitted — never synthesised. No penalty market: no source " +
        "provides pre-match penalty rates.",
      matchMinutes: MATCH_MINUTES,
      openingIntensity: { ...OPENING_INTENSITY },
    },
    cache: { ttlMinutes: CACHE_TTL_MS / 60_000, hit: false },
    matches: [],
    ...overrides,
  };
}

// ─── Pick persistence (dedicated feature tracking) ────────────────────────────

/**
 * Persist every generated First 5 Minutes pick to performance_log
 * (feature = 'first5', outcome = 'pending') so the settlement cron's feature
 * pass (/api/cron/settle) can resolve each market from real first-5-minute
 * event data once the match finishes, and /performance/first5 can report the
 * feature's dedicated track record.
 *
 * The saved pick is the market's selected side — the more likely of Yes / No —
 * with its predicted hit rate, confidence tier and the 1xBet-ladder price at
 * pick time (stored inside top10Detail as an illustrative model price).
 * Idempotent: one row per (eventId, market label, selection).
 *
 * rankingMode is stamped with the 'F' feature sentinel — never one of the
 * A–D ranking modes — so the pick is never adopted by the ranking-mode
 * pipeline. pending is deliberately 0 for the same reason the sure-corners
 * writer keeps it 0: the settle cron's pending-performance refresh (which
 * sweeps rows with pending > 0) must never adopt these rows; they settle
 * through the `outcome` column instead.
 *
 * Fail-soft by design: a missing or unreachable database must never break
 * the public feed, so the whole persistence step is wrapped in try/catch
 * and the db module is imported dynamically (the same pattern the Sure Bet
 * Corners route uses).
 */
async function persistFirst5Picks(matches: First5Match[]): Promise<void> {
  try {
    const { db } = await import("@/db");
    const { performanceLog } = await import("@/db/schema");
    const { and, eq } = await import("drizzle-orm");

    let saved = 0;
    for (const match of matches) {
      for (const market of match.markets) {
        if (!Number.isFinite(Date.parse(match.date)) || Date.parse(match.date) <= Date.now()) break;
        // The pick is the market's selected side: "Yes" or "No".
        const selection = market.outcome;
        const existing = await db
          .select({ id: performanceLog.id })
          .from(performanceLog)
          .where(and(
            eq(performanceLog.eventId, match.fixtureId),
            eq(performanceLog.feature, "first5"),
            eq(performanceLog.market, market.label),
            eq(performanceLog.selection, selection),
          ))
          .limit(1);
        if (existing[0]) continue;
        if (Date.parse(match.date) <= Date.now()) break;

        await db.insert(performanceLog).values({
          eventId: match.fixtureId,
          matchLabel: `${match.homeTeam} vs ${match.awayTeam}`,
          homeTeam: match.homeTeam,
          awayTeam: match.awayTeam,
          league: match.league,
          leagueSlug: match.leagueSlug,
          competitionName: match.league,
          matchDate: match.date.slice(0, 10),
          // Pre-match row: the settlement cron's feature pass stamps the
          // final score, outcome and settledAt once the match has finished.
          homeScore: 0,
          awayScore: 0,
          totalPicks: 1,
          hits: 0,
          misses: 0,
          pending: 0,
          accuracy: 0,
          top10Detail: [{
            name: market.label,
            selection,
            hitRate: market.hitRate,
            outcome: "PENDING",
            family: market.shortLabel,   // Goal | Corner | Card
            odds: market.odds.selected,  // model-derived ladder price, not a bookmaker quote
          }],
          lowConfidence: false,
          rankingMode: "F",
          feature: "first5",
          market: market.label,
          selection,
          outcome: "pending",
          hitRate: market.hitRate,
          confidence: market.confidence,
        });
        saved++;
      }
    }
    console.info(
      `[First5] Persisted ${saved} new first-5-minute pick(s) to performance_log (feature first5)`,
    );
  } catch (error) {
    console.warn(
      `[First5] Could not persist first-5-minute picks: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// ─── Background settlement ────────────────────────────────────────────────────
// First 5 Minutes picks are written pre-match with `outcome = 'pending'` (see
// persistFirst5Picks above) and are only ever resolved by the dedicated
// feature pass in /api/cron/settle — /api/first-5-minutes/results reads that
// `outcome` column, and the settlement cron only runs every two hours. A match
// that finishes between two cron ticks therefore stays unresolved until the
// next tick even though the page that surfaces it was already open, so every
// GET fires that pass in the background.
//
// Fire-and-forget by design: the promise is deliberately NOT awaited — the
// public feed must never pay for a settlement sweep, and the response body is
// already built when the pass starts (the same post-response settle shape
// /api/match uses for its own features). Fail-soft: a missing database, a
// provider outage or a slow sweep can only ever produce a log line here, never
// a broken response. The pass is idempotent (each pick's `outcome` is stamped
// once, under a guarded update), so overlapping page loads are harmless.
//
// settleFeaturePicks is the real exported name of the feature-settle pass in
// the cron core module (it resolves `corners` AND `first5` rows); it is imported
// lazily so the cron core module's Node-only dependency graph (pg, the aggregator,
// the settlement engine) is only pulled in when a request actually lands.
function triggerFeatureSettlePass(): void {
  void (async () => {
    try {
      const { settleFeaturePicks } = await import("@/app/api/cron/settle/core");
      await settleFeaturePicks(false);
    } catch (err) {
      console.error("[First5] settle pass failed:", err);
    }
  })();
}

// ─── Route ────────────────────────────────────────────────────────────────────

/** Compare against still-upcoming cached fixtures so a partial scan cannot replace them. */
function lostCachedCoverage(current: First5MinutesResponse, previous: First5MinutesResponse | null): boolean {
  if (!previous) return false;
  const byId = new Map(current.matches.map((match) => [match.fixtureId, match]));
  return upcomingOnly(previous).matches.some((old) => {
    const replacement = byId.get(old.fixtureId);
    return !replacement || old.markets.some((market) => !replacement.markets.some((m) => m.key === market.key));
  });
}

async function performScan(previous: First5MinutesResponse | null): Promise<{ body: First5MinutesResponse; cacheable: boolean }> {
  const feed = await fetchUpcomingFixtures();
  const fixtures = feed.fixtures.slice(0, MAX_FIXTURES);
  await clearInvalidTeamXgCache();
  resetXgCacheScan();
  const rows = await mapWithConcurrency(fixtures, CONCURRENCY, async (fx) =>
    withTimeout(fetchRealFixtureData(fx, fixtures), REALDATA_TIMEOUT_MS, () =>
      console.warn(`[First5] ${formatMatch(fx)}: real-data fetch timed out after ${REALDATA_TIMEOUT_MS}ms`),
    ),
  );
  logXgCacheScan();
  const usable = rows.filter((row): row is RealFixtureData => row !== null);
  const scan = computeScanAverages(usable);
  const matches: First5Match[] = [];
  for (const row of usable) {
    const markets = buildMarkets(row, scan);
    if (markets) matches.push(buildMatch(row.fx, markets));
  }

  const activeFixtures = fixtures.filter((fx) => Date.parse(fx.date) > Date.now());
  const activeMatches = matches.filter((match) => Date.parse(match.date) > Date.now());
  const body = emptyResponse({
    totalFixturesChecked: activeFixtures.length,
    totalMatches: activeMatches.length,
    matches: activeMatches,
  });
  const incomplete = feed.failed || feed.fixtures.length > MAX_FIXTURES || body.matches.length === 0 ||
    body.matches.length !== activeFixtures.length ||
    body.matches.some((match) => match.markets.length !== MARKET_ORDER.length) ||
    lostCachedCoverage(body, previous);
  if (incomplete) {
    console.warn("[First5] Scan empty or incomplete; preserving the previous cache and retrying on the next request.");
    const cached = previous ? upcomingOnly(previous) : null;
    if (cached && cached.matches.length > 0) {
      return {
        body: { ...cached, cache: { ...cached.cache, hit: true }, warning: "Latest scan was incomplete; showing the previous cached results." },
        cacheable: false,
      };
    }
    await persistFirst5Picks(body.matches);
    return { body: { ...body, warning: "Scan was empty or incomplete; results may be missing. Please retry." }, cacheable: false };
  }

  await persistFirst5Picks(body.matches);
  const current = upcomingOnly(body);
  if (current.matches.length === 0) {
    return { body: { ...current, warning: "Fixtures started during the scan; please retry." }, cacheable: false };
  }
  await writeDbCache(current);
  return { body: current, cacheable: true };
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const isRefresh = url.searchParams.get("refresh") === "true";
  const cacheKey = getCacheKey(url);
  const ongoingScan = scanInFlight;
  if (!dbReadInFlight) {
    dbReadInFlight = readDbCache().finally(() => { dbReadInFlight = null; });
  }
  const dbCached = await dbReadInFlight;
  const cached = cache.get(cacheKey);
  const memoryCached = cached && Date.now() - cached.timestamp < CACHE_TTL_MS ? cached.data : null;
  const previous = dbCached ?? memoryCached;

  if (!isRefresh && previous) {
    const current = upcomingOnly(previous);
    if (current.matches.length > 0) {
      triggerFeatureSettlePass();
      return Response.json(
        { ...current, cache: { ...current.cache, hit: true } },
        { headers: { "Cache-Control": "no-store", "X-Cache": "HIT" } },
      );
    }
  }

  try {
    let scan = ongoingScan ?? scanInFlight;
    if (!scan) {
      scan = performScan(previous).finally(() => { scanInFlight = null; });
      scanInFlight = scan;
    }
    const result = await scan;
    if (result.cacheable) cache.set(cacheKey, { data: result.body, timestamp: Date.now() });
    triggerFeatureSettlePass();
    return Response.json(upcomingOnly(result.body), {
      headers: {
        "Cache-Control": "no-store",
        "X-Cache": result.body.cache.hit ? "HIT" : isRefresh ? "REFRESH" : "MISS",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[First5] Route failed: ${message}`);
    triggerFeatureSettlePass();
    const fallback = previous ? upcomingOnly(previous) : null;
    if (fallback && fallback.matches.length > 0) {
      return Response.json(
        { ...fallback, cache: { ...fallback.cache, hit: true }, warning: "Latest scan failed; showing the previous cached results." },
        { headers: { "Cache-Control": "no-store", "X-Cache": "HIT" } },
      );
    }
    return Response.json(
      emptyResponse({ error: "First 5 Minutes Markets are temporarily unavailable." }),
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
