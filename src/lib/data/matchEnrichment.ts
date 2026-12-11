import type { FixtureLite, OddsInfo } from "../espn";
import type { XgEnrichmentLike, XgSourceAttempt } from "../engine/realLambdas";
import { fetchWithTimeout } from "./http";
import type { SourceContext } from "./sources/context";
import { fetchApiFootballOddsWithPricesForMatch } from "./sources/apiFootball";
import type { MatchStatsQuery } from "./types";
import {
  bestPriceFor,
  fetchLeagueRealOdds,
  getOddsApiKey,
  sportKeyForLeague,
  teamNamesMatch,
  ttlForLeague,
  type RealBookOdds,
} from "../va/realOddsFetcher";
import {
  fetchOddsForEvent,
  isBzzoiroConfigured,
  resolveBzzoiroEvent,
  type VaBookmakerOdds,
} from "../va/oddsFetcher";
import {
  fetchEventDetail,
  fetchMatchTeamXg,
  fetchMatchXg,
  type TeamXgAverage,
  type XgResult,
} from "../va/xgFetcher";

/** A field-level trace for the non-canonical odds and xG integrations. */
export interface MatchDataAttempt {
  field: "xg" | "odds";
  source: string;
  status: "used" | "no-data" | "skipped" | "error";
  detail: string;
}

export interface RealMarketPrice {
  /** Provider which actually served this quote (not a model-generated price). */
  source: string;
  /** Null when the incoming feed did not identify an individual sportsbook. */
  bookmaker: string | null;
  /** Provider market key, e.g. `h2h`, `totals`, `btts`, or a Bzzoiro slug. */
  marketLabel: string;
  selection: string;
  line: number | null;
  /** Decimal bookmaker odds as returned by the provider. */
  decimalOdds: number;
}

export interface RealMatchEnrichment {
  /** Existing odds plus any missing outcomes filled by lower-priority feeds. */
  odds: OddsInfo | null;
  /** Bzzoiro xG evidence; null values retain the provider's attempt trace. */
  xg: XgEnrichmentLike | null;
  /** Actual provider quotes, retained per market and bookmaker for EV/ranking. */
  marketPrices: RealMarketPrice[];
  attempts: MatchDataAttempt[];
}

export interface RealMatchEnrichmentOptions {
  needXg: boolean;
  needOdds: boolean;
  /** Fetch all available pre-match market rows even when fixture 1X2 odds exist. */
  includeMarketPrices?: boolean;
  /** Current feeds must not leak into a historical point-in-time run. */
  pointInTime?: boolean;
  /** Request-level deadline shared by all external enrichment fetches. */
  signal?: AbortSignal;
}

const ODDS_SIDES = ["homeML", "drawML", "awayML"] as const;
type OddsSide = (typeof ODDS_SIDES)[number];
const EMPTY_ODDS_CACHE_TTL_MS = 5 * 60_000;
const oddsRowsCache = new Map<string, { rows: RealBookOdds[]; expires: number }>();
const oddsRowsInFlight = new Map<string, Promise<RealBookOdds[]>>();

/** Test helper — clear only the process-local The Odds API response cache. */
export function __clearMatchEnrichmentCachesForTests(): void {
  oddsRowsCache.clear();
  oddsRowsInFlight.clear();
}

/** Minimum real finished matches required for Bzzoiro rolling xG means. */
export const MIN_BZZOIRO_XG_SAMPLES = 3;

function validAmericanOdds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value !== 0;
}

export function missingOddsSides(odds: OddsInfo | null | undefined): OddsSide[] {
  return ODDS_SIDES.filter((side) => !validAmericanOdds(odds?.[side]));
}

/** Merge by outcome, preserving each earlier provider's first non-null quote. */
export function mergeMarketOdds(
  primary: OddsInfo | null | undefined,
  fallback: OddsInfo | null | undefined,
): OddsInfo | null {
  if (!primary && !fallback) return null;
  if (!fallback) return primary ?? null;
  if (!primary) return fallback;

  const merged: OddsInfo = { ...primary };
  let fallbackContributed = false;
  for (const side of ODDS_SIDES) {
    if (!validAmericanOdds(merged[side]) && validAmericanOdds(fallback[side])) {
      merged[side] = fallback[side];
      fallbackContributed = true;
    }
  }
  if (fallbackContributed && fallback.provider) {
    const providers = [...new Set(
      [primary.provider, fallback.provider]
        .map((provider) => provider?.trim())
        .filter((provider): provider is string => Boolean(provider)),
    )];
    merged.provider = providers.join(" + ");
  }
  if (merged.details == null) merged.details = fallback.details;
  if (merged.overUnder == null) merged.overUnder = fallback.overUnder;
  return merged;
}

export function americanOddsFromDecimal(decimal: number): number | null {
  if (!Number.isFinite(decimal) || decimal <= 1) return null;
  return decimal >= 2
    ? Math.round((decimal - 1) * 100)
    : Math.round(-100 / (decimal - 1));
}

function marketPricesFromTheOddsApi(rows: RealBookOdds[], fixture: FixtureLite): RealMarketPrice[] {
  return rows
    .filter((row) =>
      teamNamesMatch(row.fixtureHome, fixture.home.name) &&
      teamNamesMatch(row.fixtureAway, fixture.away.name) &&
      Number.isFinite(row.odds) && row.odds > 1,
    )
    .map((row) => ({
      source: "The Odds API",
      bookmaker: row.bookmaker,
      marketLabel: row.marketLabel,
      selection: row.selection,
      line: row.line,
      decimalOdds: row.odds,
    }));
}

function marketPricesFromBzzoiro(rows: VaBookmakerOdds[], fixture: FixtureLite): RealMarketPrice[] {
  return rows
    .filter((row) => Number.isFinite(row.odds) && row.odds > 1)
    .map((row) => {
      const market = row.marketLabel.toLowerCase().replace(/[^a-z0-9]/g, "");
      const outcome = (row.outcome ?? "").trim().toLowerCase();
      const selection = row.selection.trim();
      let normalizedSelection = selection;
      if (/^(?:1x2|h2h|matchwinner|matchresult)$/.test(market)) {
        if (outcome === "home" || outcome === "1" || /^home$/i.test(selection) || teamNamesMatch(selection, fixture.home.name)) {
          normalizedSelection = "Home";
        } else if (outcome === "draw" || outcome === "x" || /^draw$/i.test(selection)) {
          normalizedSelection = "Draw";
        } else if (outcome === "away" || outcome === "2" || /^away$/i.test(selection) || teamNamesMatch(selection, fixture.away.name)) {
          normalizedSelection = "Away";
        }
      } else if (/^(?:btts|bothteamstoscore|bothteamsscore)$/.test(market)) {
        if (outcome === "yes" || /^yes$/i.test(selection)) normalizedSelection = "Yes";
        else if (outcome === "no" || /^no$/i.test(selection)) normalizedSelection = "No";
      } else if (/^(?:doublechance|dc)$/.test(market)) {
        const code = outcome.replace(/[^a-z0-9]/g, "");
        if (["1x", "x2", "12"].includes(code)) normalizedSelection = code.toUpperCase();
      } else if (/^(?:drawnobet|dnb)$/.test(market)) {
        if (outcome === "home" || outcome === "1" || /^home$/i.test(selection) || teamNamesMatch(selection, fixture.home.name)) {
          normalizedSelection = "Home";
        } else if (outcome === "away" || outcome === "2" || /^away$/i.test(selection) || teamNamesMatch(selection, fixture.away.name)) {
          normalizedSelection = "Away";
        }
      } else if (/over|under/i.test(selection)) {
        normalizedSelection = /^over\b/i.test(selection) ? "Over" : /^under\b/i.test(selection) ? "Under" : selection;
      }
      return {
        source: "Bzzoiro",
        bookmaker: row.bookmaker || null,
        marketLabel: row.marketLabel,
        selection: normalizedSelection,
        line: row.line,
        decimalOdds: row.odds,
      };
    });
}

function decimalOddsFromAmerican(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return null;
  return value > 0 ? 1 + value / 100 : 1 + 100 / Math.abs(value);
}

function marketPricesFromOddsInfo(
  odds: OddsInfo | null,
  source: string,
): RealMarketPrice[] {
  if (!odds) return [];
  const sides = [
    ["Home", odds.homeML],
    ["Draw", odds.drawML],
    ["Away", odds.awayML],
  ] as const;
  return sides.flatMap(([selection, american]) => {
    const decimalOdds = decimalOddsFromAmerican(american);
    return decimalOdds === null ? [] : [{
      source,
      bookmaker: null,
      marketLabel: "h2h",
      selection,
      line: null,
      decimalOdds,
    }];
  });
}

function decimalOddsFromTheOddsApi(
  rows: RealBookOdds[],
  fixture: FixtureLite,
  needed: readonly OddsSide[],
): OddsInfo | null {
  const wanted = new Set(needed);
  const home = wanted.has("homeML")
    ? bestPriceFor(rows, fixture.home.name, fixture.away.name, "Match Result", `${fixture.home.name} Win`)
    : null;
  const draw = wanted.has("drawML")
    ? bestPriceFor(rows, fixture.home.name, fixture.away.name, "Match Result", "Draw")
    : null;
  const away = wanted.has("awayML")
    ? bestPriceFor(rows, fixture.home.name, fixture.away.name, "Match Result", `${fixture.away.name} Win`)
    : null;
  const mapped: OddsInfo = {
    homeML: home ? americanOddsFromDecimal(home.odds) : null,
    drawML: draw ? americanOddsFromDecimal(draw.odds) : null,
    awayML: away ? americanOddsFromDecimal(away.odds) : null,
    provider: "The Odds API",
  };
  return ODDS_SIDES.some((side) => validAmericanOdds(mapped[side])) ? mapped : null;
}

function bzzoiroDecimalOdds(
  rows: VaBookmakerOdds[],
  fixture: FixtureLite,
  needed: readonly OddsSide[],
): OddsInfo | null {
  const wanted = new Set(needed);
  const best: Partial<Record<OddsSide, number>> = {};
  const books = new Set<string>();
  for (const row of rows) {
    if (!/^1x2$/i.test(row.marketLabel) || !Number.isFinite(row.odds) || row.odds <= 1) continue;
    const outcome = (row.outcome ?? "").trim().toUpperCase();
    const selection = row.selection.trim().toLowerCase();
    const side: OddsSide | null = outcome === "HOME" || selection === "home" || teamNamesMatch(row.selection, fixture.home.name)
      ? "homeML"
      : outcome === "DRAW" || selection === "draw"
        ? "drawML"
        : outcome === "AWAY" || selection === "away" || teamNamesMatch(row.selection, fixture.away.name)
          ? "awayML"
          : null;
    if (!side || !wanted.has(side)) continue;
    if (best[side] === undefined || row.odds > best[side]!) {
      best[side] = row.odds;
      books.add(row.bookmaker);
    }
  }

  const mapped: OddsInfo = {
    homeML: best.homeML === undefined ? null : americanOddsFromDecimal(best.homeML),
    drawML: best.drawML === undefined ? null : americanOddsFromDecimal(best.drawML),
    awayML: best.awayML === undefined ? null : americanOddsFromDecimal(best.awayML),
    provider: books.size ? `Bzzoiro${books.size === 1 ? ` (${[...books][0]})` : ""}` : "Bzzoiro",
  };
  return ODDS_SIDES.some((side) => validAmericanOdds(mapped[side])) ? mapped : null;
}

function queryForFixture(fixture: FixtureLite): MatchStatsQuery {
  return {
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date,
    state: fixture.state,
  };
}

async function fetchTheOddsLeagueRows(fixture: FixtureLite, signal?: AbortSignal): Promise<RealBookOdds[]> {
  if (signal?.aborted) return [];
  const key = fixture.leagueSlug;
  const now = Date.now();
  const cached = oddsRowsCache.get(key);
  if (cached && cached.expires > now) {
    console.log(`[engine][source] The Odds API: in-memory league cache hit for ${key} (${cached.rows.length} rows).`);
    return cached.rows;
  }
  if (cached) oddsRowsCache.delete(key);
  // A request-scoped abort signal must not cancel another fixture's shared call.
  const pending = signal ? undefined : oddsRowsInFlight.get(key);
  if (pending) return pending;

  const request = fetchLeagueRealOdds(
    fixture.leagueSlug,
    new Date(fixture.date),
    false,
    signal ? { usePersistentCache: false, signal } : { usePersistentCache: false },
  ).then((rows) => {
    if (signal?.aborted) return rows;
    const ttl = rows.length > 0
      ? ttlForLeague(new Date(fixture.date))
      : EMPTY_ODDS_CACHE_TTL_MS;
    oddsRowsCache.set(key, { rows, expires: Date.now() + ttl });
    return rows;
  }).finally(() => {
    if (!signal) oddsRowsInFlight.delete(key);
  });
  if (!signal) oddsRowsInFlight.set(key, request);
  return request;
}

function apiFootballContext(signal?: AbortSignal): SourceContext {
  const timeoutMs = Math.min(
    Math.max(1, Number(process.env.STATS_SOURCE_TIMEOUT_MS) || 60_000),
    60_000,
  );
  return {
    http: (url, options) => fetchWithTimeout(url, {
      ...options,
      timeoutMs: options?.timeoutMs ?? timeoutMs,
      signal: options?.signal ?? signal,
    }),
    env: (name) => (process.env[name] ?? "").trim(),
    timeoutMs,
    now: () => Date.now(),
    log: (message) => console.log(`[engine][source] ${message}`),
    reportRateLimit: (reason) => {
      console.log(`[engine][source] API-Football odds cooldown requested${reason ? `: ${reason}` : ""}.`);
    },
  };
}

function validXg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

interface RollingProjectionSource {
  label: string;
  samples: number;
  used: boolean;
  reason: string;
}

interface RollingProjection {
  value: number | null;
  /** Conservative minimum across the averages that contributed to this projection. */
  samples: number | null;
  sources: RollingProjectionSource[];
}

function rollingProjection(
  attacker: TeamXgAverage | null,
  opponent: TeamXgAverage | null,
  attackerMetric: "xgFor" | "xgAgainst",
  opponentMetric: "xgFor" | "xgAgainst",
  attackerName: string,
  opponentName: string,
): RollingProjection {
  const candidates = [
    attacker ? { team: attacker, metric: attackerMetric, name: attackerName } : null,
    opponent ? { team: opponent, metric: opponentMetric, name: opponentName } : null,
  ].filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
  const sources: RollingProjectionSource[] = [];
  const observations: Array<{ value: number; samples: number }> = [];

  for (const candidate of candidates) {
    const rawSamples = candidate.team.samples;
    const samples = Number.isFinite(rawSamples) ? Math.max(0, Math.floor(rawSamples)) : 0;
    const value = candidate.team[candidate.metric];
    const used = validXg(value) && samples >= MIN_BZZOIRO_XG_SAMPLES;
    sources.push({
      label: `${candidate.name} ${candidate.metric === "xgFor" ? "xG-for" : "xG-against"}`,
      samples,
      used,
      reason: used
        ? "used"
        : !validXg(value)
          ? "no usable xG value"
          : `below minimum ${MIN_BZZOIRO_XG_SAMPLES}`,
    });
    if (used) observations.push({ value, samples });
  }

  if (!observations.length) return { value: null, samples: null, sources };
  return {
    value: Math.round((observations.reduce((sum, item) => sum + item.value, 0) / observations.length) * 100) / 100,
    samples: Math.min(...observations.map((item) => item.samples)),
    sources,
  };
}

function rollingProjectionTrace(projection: RollingProjection): string {
  return projection.sources.length
    ? projection.sources.map((source) => `${source.label} n=${source.samples} ${source.reason}`).join(", ")
    : "no team xG averages returned";
}

function emptyXgEnrichment(sourceAttempts: XgSourceAttempt[]): XgEnrichmentLike {
  return {
    data: { homeXG: null, awayXG: null },
    source: "bzzoiro-team-avg",
    homeSource: null,
    awaySource: null,
    sourceAttempts,
  };
}

async function fetchBzzoiroXg(
  fixture: FixtureLite,
  eventId: string,
  signal?: AbortSignal,
): Promise<XgEnrichmentLike> {
  const sourceAttempts: XgSourceAttempt[] = [];
  let actual: XgResult | null = null;
  if (fixture.state === "post") {
    actual = await fetchMatchXg(eventId, signal);
    if (actual && (actual.homeXg !== null || actual.awayXg !== null)) {
      sourceAttempts.push({
        source: "Bzzoiro",
        status: "used",
        detail: `finished-match xG returned home=${actual.homeXg ?? "n/a"}, away=${actual.awayXg ?? "n/a"}`,
      });
    } else {
      sourceAttempts.push({
        source: "Bzzoiro",
        status: "no-data",
        detail: "finished-match stats endpoint returned no usable xG; trying rolling team averages",
      });
    }
  }

  const actualHome = validXg(actual?.homeXg) ? actual.homeXg : null;
  const actualAway = validXg(actual?.awayXg) ? actual.awayXg : null;
  if (actualHome !== null && actualAway !== null) {
    return {
      data: { homeXG: actualHome, awayXG: actualAway },
      source: "bzzoiro-match",
      homeSource: "bzzoiro-match",
      awaySource: "bzzoiro-match",
      homeSamples: 1,
      awaySamples: 1,
      sourceAttempts,
    };
  }

  const detail = await fetchEventDetail(eventId, signal);
  if (detail?.homeTeamId == null || detail.awayTeamId == null) {
    sourceAttempts.push({
      source: "Bzzoiro",
      status: "no-data",
      detail: `event ${eventId} did not provide both team ids; rolling xG cannot be resolved`,
    });
    return {
      ...emptyXgEnrichment(sourceAttempts),
      data: { homeXG: actualHome, awayXG: actualAway },
      homeSource: actualHome === null ? null : "bzzoiro-match",
      awaySource: actualAway === null ? null : "bzzoiro-match",
      homeSamples: actualHome === null ? undefined : 1,
      awaySamples: actualAway === null ? undefined : 1,
    };
  }

  const averages = await fetchMatchTeamXg(detail.homeTeamId, detail.awayTeamId, 5, signal);
  const homeProjection = rollingProjection(
    averages.home, averages.away, "xgFor", "xgAgainst", fixture.home.name, fixture.away.name,
  );
  const awayProjection = rollingProjection(
    averages.away, averages.home, "xgFor", "xgAgainst", fixture.away.name, fixture.home.name,
  );
  const homeXG = actualHome ?? homeProjection.value;
  const awayXG = actualAway ?? awayProjection.value;
  const homeSource = actualHome !== null ? "bzzoiro-match" : homeProjection.value !== null ? "bzzoiro-team-avg" : null;
  const awaySource = actualAway !== null ? "bzzoiro-match" : awayProjection.value !== null ? "bzzoiro-team-avg" : null;

  const rollingDetail =
    `rolling xG projection home=${homeProjection.value ?? "n/a"} ` +
    `(n=${homeProjection.samples ?? 0}; ${rollingProjectionTrace(homeProjection)}), ` +
    `away=${awayProjection.value ?? "n/a"} ` +
    `(n=${awayProjection.samples ?? 0}; ${rollingProjectionTrace(awayProjection)}); ` +
    `minimum ${MIN_BZZOIRO_XG_SAMPLES} finished matches per contributing average`;
  if (homeProjection.value !== null || awayProjection.value !== null) {
    sourceAttempts.push({ source: "Bzzoiro", status: "used", detail: rollingDetail });
  } else {
    sourceAttempts.push({ source: "Bzzoiro", status: "no-data", detail: `rolling xG unavailable: ${rollingDetail}` });
  }

  return {
    data: { homeXG, awayXG },
    source: homeSource && awaySource && homeSource !== awaySource ? "mixed" : homeSource ?? awaySource,
    homeSource,
    awaySource,
    homeSamples: actualHome !== null ? 1 : homeProjection.samples ?? undefined,
    awaySamples: actualAway !== null ? 1 : awayProjection.samples ?? undefined,
    sourceAttempts,
  };
}

/**
 * Run market-data fallbacks for the standard real-data engine. The stats
 * aggregator remains the canonical source for team stats/xG; this coordinator
 * connects the separate odds feeds and Bzzoiro's pre-match rolling xG API.
 */
export async function fetchRealMatchEnrichment(
  fixture: FixtureLite,
  initialOdds: OddsInfo | null,
  options: RealMatchEnrichmentOptions,
): Promise<RealMatchEnrichment> {
  const attempts: MatchDataAttempt[] = [];
  const marketPrices: RealMarketPrice[] = options.includeMarketPrices
    ? marketPricesFromOddsInfo(initialOdds, initialOdds?.provider ?? "Fixture odds (provider unspecified)")
    : [];
  let odds = initialOdds;
  let xg: XgEnrichmentLike | null = null;
  const record = (attempt: MatchDataAttempt): void => {
    attempts.push(attempt);
    console.log(`[engine][source] ${attempt.field} ${attempt.source}: ${attempt.status} — ${attempt.detail}`);
  };

  if (options.signal?.aborted) return { odds, xg, marketPrices, attempts };

  if (options.pointInTime) {
    if (options.needXg) record({
      field: "xg", source: "Bzzoiro", status: "skipped",
      detail: "current provider data is excluded from point-in-time runs",
    });
    if (options.needOdds || options.includeMarketPrices) {
      for (const source of ["The Odds API", "API-Football", "Bzzoiro"]) {
        record({
          field: "odds", source, status: "skipped",
          detail: "current market prices are excluded from point-in-time runs",
        });
      }
    }
    // Even caller-supplied quotes have no as-of timestamp here, so they cannot
    // be trusted for a historical cutoff. Point-in-time mode drops them too.
    return { odds: null, xg: null, marketPrices: [], attempts };
  }

  if (options.needOdds || options.includeMarketPrices) {
    let needed = missingOddsSides(odds);
    if (needed.length > 0 || options.includeMarketPrices) {
      const sportKey = sportKeyForLeague(fixture.leagueSlug);
      if (!getOddsApiKey()) {
        record({ field: "odds", source: "The Odds API", status: "skipped", detail: "THE_ODDS_API_KEY (or legacy ODDS_API_KEY) is not configured" });
      } else if (!sportKey) {
        record({ field: "odds", source: "The Odds API", status: "skipped", detail: `no sport key mapped for ${fixture.leagueSlug}` });
      } else {
        try {
          const rows = await fetchTheOddsLeagueRows(fixture, options.signal);
          if (options.signal?.aborted) return { odds, xg, marketPrices, attempts };
          const matchedPrices = marketPricesFromTheOddsApi(rows, fixture);
          marketPrices.push(...matchedPrices);
          const quotes = decimalOddsFromTheOddsApi(rows, fixture, needed);
          if (quotes) odds = mergeMarketOdds(odds, quotes);
          if (quotes || matchedPrices.length > 0) {
            record({
              field: "odds", source: "The Odds API", status: "used",
              detail: `matched ${matchedPrices.length} actual market quote(s) from ${rows.length} league rows to ${fixture.home.name} vs ${fixture.away.name}`,
            });
          } else {
            record({
              field: "odds", source: "The Odds API", status: "no-data",
              detail: `no usable market quotes for ${fixture.home.name} vs ${fixture.away.name} in ${rows.length} returned rows`,
            });
          }
        } catch (error) {
          record({
            field: "odds", source: "The Odds API", status: "error",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }

      needed = missingOddsSides(odds);
      // With marketPrices enabled, request the provider even when another feed
      // already filled 1X2: its per-bookmaker quotes still matter for choosing
      // the best actual price and preserving provenance.
      if (needed.length > 0 || options.includeMarketPrices) {
        if (!(process.env.API_FOOTBALL_KEY ?? process.env.FOOTBALL_API_KEY ?? "").trim()) {
          record({ field: "odds", source: "API-Football", status: "skipped", detail: "API_FOOTBALL_KEY / FOOTBALL_API_KEY is not configured" });
        } else {
          try {
            const response = await fetchApiFootballOddsWithPricesForMatch(
              queryForFixture(fixture),
              apiFootballContext(options.signal),
            );
            if (options.signal?.aborted) return { odds, xg, marketPrices, attempts };
            if (response.odds) odds = mergeMarketOdds(odds, response.odds);
            marketPrices.push(...response.marketPrices.map((price) => ({
              source: "API-Football",
              ...price,
            })));
            if (response.odds || response.marketPrices.length > 0) {
              record({
                field: "odds", source: "API-Football", status: "used",
                detail: `returned ${response.marketPrices.length} actual 1X2 bookmaker quote(s) for ${fixture.home.name} vs ${fixture.away.name}`,
              });
            } else {
              record({
                field: "odds", source: "API-Football", status: "no-data",
                detail: `no usable 1X2 price for ${fixture.home.name} vs ${fixture.away.name}`,
              });
            }
          } catch (error) {
            record({
              field: "odds", source: "API-Football", status: "error",
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
  }

  const oddsRequested = options.needOdds || options.includeMarketPrices === true;
  const needBzzoiro = options.needXg || (oddsRequested && (missingOddsSides(odds).length > 0 || options.includeMarketPrices));
  if (needBzzoiro) {
    const needsBzzXg = options.needXg;
    const needsBzzOdds = oddsRequested && (missingOddsSides(odds).length > 0 || options.includeMarketPrices);
    if (!isBzzoiroConfigured()) {
      if (needsBzzXg) {
        const detail = "BZOOIRO_KEY is not configured";
        record({ field: "xg", source: "Bzzoiro", status: "skipped", detail });
        xg = emptyXgEnrichment([{ source: "Bzzoiro", status: "skipped", detail }]);
      }
      if (needsBzzOdds) {
        record({ field: "odds", source: "Bzzoiro", status: "skipped", detail: "BZOOIRO_KEY is not configured" });
      }
    } else {
      try {
        const resolution = await resolveBzzoiroEvent({
          date: fixture.date,
          home: { name: fixture.home.name },
          away: { name: fixture.away.name },
        }, options.signal);
        if (options.signal?.aborted) return { odds, xg, marketPrices, attempts };
        console.log(
          `[engine][source] Bzzoiro event lookup ${fixture.home.name} vs ${fixture.away.name}: ` +
          `${resolution.status}${resolution.eventId ? ` (${resolution.eventId})` : ""}, ` +
          `${resolution.eventsInRange} event(s), ±${resolution.toleranceDays} days`,
        );
        if (!resolution.eventId) {
          if (needsBzzXg) {
            const detail = `event lookup ${resolution.status}; no fixture id in ${resolution.eventsInRange} events`;
            record({ field: "xg", source: "Bzzoiro", status: "no-data", detail });
            xg = emptyXgEnrichment([{ source: "Bzzoiro", status: "no-data", detail }]);
          }
          if (needsBzzOdds) {
            record({
              field: "odds", source: "Bzzoiro", status: "no-data",
              detail: `event lookup ${resolution.status}; no odds event id resolved`,
            });
          }
        } else {
          const tasks: Array<Promise<void>> = [];
          if (needsBzzXg) {
            tasks.push(fetchBzzoiroXg(fixture, resolution.eventId, options.signal).then((value) => {
              xg = value;
              for (const sourceAttempt of value.sourceAttempts ?? []) {
                record({ field: "xg", ...sourceAttempt });
              }
            }).catch((error: unknown) => {
              const detail = error instanceof Error ? error.message : String(error);
              const sourceAttempt: XgSourceAttempt = { source: "Bzzoiro", status: "error", detail };
              xg = emptyXgEnrichment([sourceAttempt]);
              record({ field: "xg", ...sourceAttempt });
            }));
          }
          if (needsBzzOdds) {
            tasks.push(fetchOddsForEvent(resolution.eventId, options.signal).then((rows) => {
              const matchedPrices = marketPricesFromBzzoiro(rows, fixture);
              marketPrices.push(...matchedPrices);
              const quotes = bzzoiroDecimalOdds(rows, fixture, missingOddsSides(odds));
              if (quotes) odds = mergeMarketOdds(odds, quotes);
              if (quotes || matchedPrices.length > 0) {
                record({
                  field: "odds", source: "Bzzoiro", status: "used",
                  detail: `${matchedPrices.length} actual market quote(s) from ${rows.length} event-odds rows for ${fixture.home.name} vs ${fixture.away.name}`,
                });
              } else {
                record({
                  field: "odds", source: "Bzzoiro", status: "no-data",
                  detail: `no usable market prices in ${rows.length} event-odds rows`,
                });
              }
            }).catch((error: unknown) => {
              record({
                field: "odds", source: "Bzzoiro", status: "error",
                detail: error instanceof Error ? error.message : String(error),
              });
            }));
          }
          await Promise.all(tasks);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (needsBzzXg) {
          const sourceAttempt: XgSourceAttempt = { source: "Bzzoiro", status: "error", detail };
          xg = emptyXgEnrichment([sourceAttempt]);
          record({ field: "xg", ...sourceAttempt });
        }
        if (needsBzzOdds) record({ field: "odds", source: "Bzzoiro", status: "error", detail });
      }
    }
  }

  return { odds, xg, marketPrices, attempts };
}
