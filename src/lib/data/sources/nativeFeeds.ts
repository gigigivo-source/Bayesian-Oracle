// Native feed handlers for the public/free context and market sources.
// These are direct provider calls, not generic operator-sidecar adapters.

import { diagnosticCacheMap, isDiagnosticReadOnly } from "@/lib/diagnosticReadOnly";
import { fetchLeagueRealOdds, getOddsApiKey } from "@/lib/va/realOddsFetcher";
import { fetchOddsForEvent, isBzzoiroConfigured, resolveBzzoiroEvent } from "@/lib/va/oddsFetcher";
import { fetchWithTimeout, type HttpResult } from "../http";
import { teamNamesMatch } from "./shared";
import type { OracleCanonicalSourceRequest, OracleCanonicalSourceResult } from "./canonical";

const OPEN_METEO_FORECAST = "https://api.open-meteo.com/v1/forecast";
const OPEN_METEO_ARCHIVE = "https://archive-api.open-meteo.com/v1/archive";
const FPL_BASE = "https://fantasy.premierleague.com/api";
const ESPN_SOCCER_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";
const FEED_TIMEOUT_MS = 3_000;
const FPL_CACHE_TTL_MS = 5 * 60_000;
const WEATHER_CACHE_TTL_MS = 15 * 60_000;

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const fplCache = diagnosticCacheMap<string, CacheEntry<unknown>>();
const fplPending = diagnosticCacheMap<string, Promise<HttpResult>>();
const weatherCache = diagnosticCacheMap<string, CacheEntry<OracleCanonicalSourceResult>>();
const weatherPending = diagnosticCacheMap<string, Promise<OracleCanonicalSourceResult>>();

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const result = value.trim();
  return result ? result : null;
}

function number(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function httpError(sourceId: string, feed: OracleCanonicalSourceRequest["feed"], result: HttpResult): OracleCanonicalSourceResult {
  if (result.status === "empty" || result.status === "not-found") {
    return { status: "no-data", source_id: sourceId, feed };
  }
  const reason = result.status === "rate-limited"
    ? "provider free-tier rate limit reached"
    : result.status === "timeout"
      ? "provider request timed out"
      : result.status === "network-error"
        ? "provider could not be reached"
        : result.status === "invalid-json"
          ? "provider returned invalid JSON"
          : result.status === "http-error"
            ? `provider rejected the request (HTTP ${result.httpStatus})`
            : result.status === "server-error"
              ? `provider returned a server error (HTTP ${result.httpStatus})`
              : "provider request failed";
  return {
    status: "upstream-error",
    source_id: sourceId,
    feed,
    reason,
    ...(result.httpStatus !== null ? { http_status: result.httpStatus } : {}),
  };
}

function validFeedRequest(
  request: OracleCanonicalSourceRequest,
  sourceId: string,
  feeds: readonly OracleCanonicalSourceRequest["feed"][],
): OracleCanonicalSourceResult | null {
  if (!feeds.includes(request.feed)) {
    return { status: "not-applicable", source_id: sourceId, feed: request.feed, reason: "source is not assigned to this feed" };
  }
  if (!request.match) {
    return { status: "invalid-request", source_id: sourceId, feed: request.feed, reason: "a fixture query is required" };
  }
  return null;
}

function matchTimestamp(date: string): number | null {
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function weatherDay(date: string): string | null {
  const key = date.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const parsed = new Date(`${key}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === key ? key : null;
}

/** Open-Meteo stadium weather. Coordinates must come from a trusted venue lookup. */
export async function fetchOpenMeteo(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult> {
  const sourceId = "open-meteo";
  const feedError = validFeedRequest(request, sourceId, ["match-context"]);
  if (feedError) return feedError;

  const match = request.match!;
  const latitude = number(request.query?.latitude);
  const longitude = number(request.query?.longitude);
  if (latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return {
      status: "invalid-request",
      source_id: sourceId,
      feed: request.feed,
      reason: "valid venue latitude and longitude are required; no location is guessed from team names",
    };
  }
  const targetTimestamp = matchTimestamp(match.date);
  const targetDay = weatherDay(match.date);
  if (targetTimestamp === null || !targetDay || !/[T ]\d{2}:\d{2}/.test(match.date)) {
    return { status: "invalid-request", source_id: sourceId, feed: request.feed, reason: "a fixture kickoff timestamp is required" };
  }

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const daysFromToday = Math.floor((Date.parse(`${targetDay}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  const isHistorical = daysFromToday < 0;
  if (!isHistorical && daysFromToday > 15) {
    return { status: "no-data", source_id: sourceId, feed: request.feed };
  }

  const cacheKey = `${isHistorical ? "archive" : "forecast"}|${latitude.toFixed(4)}|${longitude.toFixed(4)}|${targetDay}`;
  const cached = isDiagnosticReadOnly() ? undefined : weatherCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) weatherCache.delete(cacheKey);
  const pending = isDiagnosticReadOnly() ? undefined : weatherPending.get(cacheKey);
  if (pending) return pending;

  const weatherRequest = (async (): Promise<OracleCanonicalSourceResult> => {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    hourly: "temperature_2m,precipitation,wind_speed_10m,weather_code",
    timezone: "UTC",
    wind_speed_unit: "kmh",
  });
  const endpoint = isHistorical ? OPEN_METEO_ARCHIVE : OPEN_METEO_FORECAST;
  if (isHistorical) {
    params.set("start_date", targetDay);
    params.set("end_date", targetDay);
  } else {
    params.set("forecast_days", "16");
  }

  const response = await fetchWithTimeout(`${endpoint}?${params.toString()}`, { timeoutMs: FEED_TIMEOUT_MS });
  if (response.status !== "ok") return httpError(sourceId, request.feed, response);
  const body = record(response.data);
  const hourly = record(body?.hourly);
  const times = list(hourly?.time).map(text);
  if (!times.length) return { status: "no-data", source_id: sourceId, feed: request.feed };

  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < times.length; index++) {
    const value = times[index];
    if (!value || value.slice(0, 10) !== targetDay) continue;
    const timestamp = Date.parse(value.endsWith("Z") ? value : `${value}Z`);
    const distance = Math.abs(timestamp - targetTimestamp);
    if (Number.isFinite(distance) && distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  // Never silently attach a distant forecast hour to the match.
  if (bestIndex < 0 || bestDistance > 90 * 60_000) {
    return { status: "no-data", source_id: sourceId, feed: request.feed };
  }

  const valueAt = (key: string): number | null => {
    const values = list(hourly?.[key]);
    return number(values[bestIndex]);
  };
  const weather = {
    venue: text(request.query?.venue),
    latitude,
    longitude,
    kickoff_time_utc: times[bestIndex],
    basis: isHistorical ? "archive-observation" : "forecast",
    temperature_c: valueAt("temperature_2m"),
    precipitation_mm: valueAt("precipitation"),
    wind_speed_kmh: valueAt("wind_speed_10m"),
    weather_code: valueAt("weather_code"),
  };
  const result: OracleCanonicalSourceResult = {
    status: "ok",
    source_id: sourceId,
    feed: request.feed,
    data: weather,
    http_status: response.httpStatus,
  };
  weatherCache.set(cacheKey, { expiresAt: Date.now() + WEATHER_CACHE_TTL_MS, value: result });
  return result;
  })();
  weatherPending.set(cacheKey, weatherRequest);
  try {
    return await weatherRequest;
  } finally {
    weatherPending.delete(cacheKey);
  }
}

async function cachedFplJson(url: string): Promise<HttpResult> {
  const now = Date.now();
  const cached = isDiagnosticReadOnly() ? undefined : fplCache.get(url);
  if (cached && cached.expiresAt > now) return { status: "ok", data: cached.value, httpStatus: 200 };
  if (cached) fplCache.delete(url);

  const pending = isDiagnosticReadOnly() ? undefined : fplPending.get(url);
  if (pending) return pending;
  const request = fetchWithTimeout(url, { timeoutMs: FEED_TIMEOUT_MS });
  fplPending.set(url, request);
  try {
    const result = await request;
    if (result.status === "ok") fplCache.set(url, { expiresAt: Date.now() + FPL_CACHE_TTL_MS, value: result.data });
    return result;
  } finally {
    fplPending.delete(url);
  }
}

/** Clear the public FPL cache for tests and manual refresh flows. */
export function clearFplCacheForTests(): void {
  fplCache.clear();
  fplPending.clear();
  weatherCache.clear();
  weatherPending.clear();
}

interface FplTeam {
  id: number;
  name: string;
  short_name: string;
  strength?: number;
  strength_overall_home?: number;
  strength_overall_away?: number;
  strength_attack_home?: number;
  strength_attack_away?: number;
  strength_defence_home?: number;
  strength_defence_away?: number;
}

interface FplFixture {
  id: number;
  event?: number | null;
  kickoff_time?: string | null;
  team_h: number;
  team_a: number;
  team_h_difficulty?: number;
  team_a_difficulty?: number;
  finished?: boolean;
}

interface FplElement {
  id: number;
  web_name: string;
  team: number;
  form?: string;
  minutes?: number;
  total_points?: number;
  element_type?: number;
  expected_goals?: string;
  expected_assists?: string;
  expected_goal_involvements?: string;
  expected_goals_conceded?: string;
  ict_index?: string;
  threat?: string;
}

function fplTeam(value: unknown): FplTeam | null {
  const row = record(value);
  const id = number(row?.id);
  const name = text(row?.name);
  const shortName = text(row?.short_name);
  if (id === null || !name || !shortName) return null;
  return {
    id,
    name,
    short_name: shortName,
    strength: number(row?.strength) ?? undefined,
    strength_overall_home: number(row?.strength_overall_home) ?? undefined,
    strength_overall_away: number(row?.strength_overall_away) ?? undefined,
    strength_attack_home: number(row?.strength_attack_home) ?? undefined,
    strength_attack_away: number(row?.strength_attack_away) ?? undefined,
    strength_defence_home: number(row?.strength_defence_home) ?? undefined,
    strength_defence_away: number(row?.strength_defence_away) ?? undefined,
  };
}

function fplPlayer(value: unknown): FplElement | null {
  const row = record(value);
  const id = number(row?.id);
  const name = text(row?.web_name);
  const team = number(row?.team);
  if (id === null || team === null || !name) return null;
  return {
    id,
    web_name: name,
    team,
    form: text(row?.form) ?? undefined,
    minutes: number(row?.minutes) ?? undefined,
    total_points: number(row?.total_points) ?? undefined,
    element_type: number(row?.element_type) ?? undefined,
    expected_goals: text(row?.expected_goals) ?? undefined,
    expected_assists: text(row?.expected_assists) ?? undefined,
    expected_goal_involvements: text(row?.expected_goal_involvements) ?? undefined,
    expected_goals_conceded: text(row?.expected_goals_conceded) ?? undefined,
    ict_index: text(row?.ict_index) ?? undefined,
    threat: text(row?.threat) ?? undefined,
  };
}

function fplFixture(value: unknown): FplFixture | null {
  const row = record(value);
  const id = number(row?.id);
  const home = number(row?.team_h);
  const away = number(row?.team_a);
  if (id === null || home === null || away === null) return null;
  return {
    id,
    event: number(row?.event),
    kickoff_time: text(row?.kickoff_time),
    team_h: home,
    team_a: away,
    team_h_difficulty: number(row?.team_h_difficulty) ?? undefined,
    team_a_difficulty: number(row?.team_a_difficulty) ?? undefined,
    finished: typeof row?.finished === "boolean" ? row.finished : undefined,
  };
}

function playerStats(player: FplElement) {
  return {
    id: player.id,
    name: player.web_name,
    form: number(player.form) ?? null,
    minutes: player.minutes ?? 0,
    total_points: player.total_points ?? 0,
    expected_goals: number(player.expected_goals) ?? null,
    expected_assists: number(player.expected_assists) ?? null,
    expected_goal_involvements: number(player.expected_goal_involvements) ?? null,
    expected_goals_conceded: number(player.expected_goals_conceded) ?? null,
    ict_index: number(player.ict_index) ?? null,
    threat: number(player.threat) ?? null,
  };
}

/** Official Premier League Fantasy API context: fixture difficulty and player form. */
export async function fetchFplContext(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult> {
  const sourceId = "fpl-api";
  const feedError = validFeedRequest(request, sourceId, ["player-scouting", "match-context"]);
  if (feedError) return feedError;
  const match = request.match!;
  if (match.leagueSlug !== "eng.1") {
    return { status: "not-applicable", source_id: sourceId, feed: request.feed, reason: "FPL covers the English Premier League only" };
  }

  const [bootstrapResult, fixturesResult] = await Promise.all([
    cachedFplJson(`${FPL_BASE}/bootstrap-static/`),
    cachedFplJson(`${FPL_BASE}/fixtures/`),
  ]);
  if (bootstrapResult.status !== "ok") return httpError(sourceId, request.feed, bootstrapResult);
  if (fixturesResult.status !== "ok") return httpError(sourceId, request.feed, fixturesResult);

  const bootstrap = record(bootstrapResult.data);
  const teams = list(bootstrap?.teams).map(fplTeam).filter((team): team is FplTeam => team !== null);
  const players = list(bootstrap?.elements).map(fplPlayer).filter((player): player is FplElement => player !== null);
  const homeTeam = teams.find((team) => teamNamesMatch(team.name, match.homeTeam) || teamNamesMatch(team.short_name, match.homeTeam));
  const awayTeam = teams.find((team) => teamNamesMatch(team.name, match.awayTeam) || teamNamesMatch(team.short_name, match.awayTeam));
  if (!homeTeam || !awayTeam) {
    return { status: "not-applicable", source_id: sourceId, feed: request.feed, reason: "one or both fixture teams are not in the current FPL team list" };
  }

  const targetTimestamp = matchTimestamp(match.date);
  if (targetTimestamp === null) {
    return { status: "invalid-request", source_id: sourceId, feed: request.feed, reason: "a parseable fixture date is required" };
  }
  const fixtureRows = list(fixturesResult.data).map(fplFixture).filter((fixture): fixture is FplFixture => fixture !== null);
  const candidates = fixtureRows.filter((fixture) =>
    fixture.team_h === homeTeam.id && fixture.team_a === awayTeam.id && fixture.kickoff_time &&
    Math.abs(Date.parse(fixture.kickoff_time) - targetTimestamp) <= 36 * 60 * 60_000,
  );
  const uniqueCandidates = [...new Map(candidates.map((fixture) => [fixture.id, fixture])).values()];
  if (uniqueCandidates.length !== 1) {
    return uniqueCandidates.length > 1
      ? { status: "invalid-request", source_id: sourceId, feed: request.feed, reason: "multiple FPL fixtures matched this team pair and date" }
      : { status: "no-data", source_id: sourceId, feed: request.feed };
  }

  const fixture = uniqueCandidates[0];
  const homePlayers = players.filter((player) => player.team === homeTeam.id && (player.minutes ?? 0) > 0)
    .sort((left, right) => (number(right.form) ?? 0) - (number(left.form) ?? 0))
    .slice(0, 5)
    .map(playerStats);
  const awayPlayers = players.filter((player) => player.team === awayTeam.id && (player.minutes ?? 0) > 0)
    .sort((left, right) => (number(right.form) ?? 0) - (number(left.form) ?? 0))
    .slice(0, 5)
    .map(playerStats);

  return {
    status: "ok",
    source_id: sourceId,
    feed: request.feed,
    data: {
      fixture: {
        fpl_fixture_id: fixture.id,
        gameweek: fixture.event ?? null,
        kickoff_time: fixture.kickoff_time,
        finished: fixture.finished ?? false,
      },
      home_team: {
        id: homeTeam.id,
        name: homeTeam.name,
        short_name: homeTeam.short_name,
        fixture_difficulty: fixture.team_h_difficulty ?? null,
        strength: homeTeam.strength ?? null,
        strength_attack: homeTeam.strength_attack_home ?? null,
        strength_defence: homeTeam.strength_defence_home ?? null,
        top_players_by_form: homePlayers,
      },
      away_team: {
        id: awayTeam.id,
        name: awayTeam.name,
        short_name: awayTeam.short_name,
        fixture_difficulty: fixture.team_a_difficulty ?? null,
        strength: awayTeam.strength ?? null,
        strength_attack: awayTeam.strength_attack_away ?? null,
        strength_defence: awayTeam.strength_defence_away ?? null,
        top_players_by_form: awayPlayers,
      },
      stats_basis: "FPL season-to-date player aggregates; not a match xG/xGA/shots observation",
    },
    http_status: 200,
  };
}

function americanToDecimal(value: unknown): number | null {
  const raw = number(value);
  if (raw === null || raw === 0) return null;
  const decimal = raw > 0 ? 1 + raw / 100 : 1 + 100 / Math.abs(raw);
  return Number.isFinite(decimal) && decimal > 1 ? decimal : null;
}

function espnEventId(value: string): string | null {
  const candidate = value.trim().replace(/^espn:/i, "");
  return /^\d+$/.test(candidate) ? candidate : null;
}

/** ESPN's public pickcenter prices for an ESPN-native event. */
export async function fetchEspnMarketOdds(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult> {
  const sourceId = "espn";
  const feedError = validFeedRequest(request, sourceId, ["market-odds"]);
  if (feedError) return feedError;

  const match = request.match!;
  const eventId = espnEventId(match.eventId);
  if (!eventId) {
    return {
      status: "not-applicable",
      source_id: sourceId,
      feed: request.feed,
      reason: "fixture identifier is not an ESPN-native numeric event ID",
    };
  }
  const leagueSlug = match.leagueSlug.trim();
  if (!/^[a-z0-9.:-]+$/i.test(leagueSlug)) {
    return { status: "invalid-request", source_id: sourceId, feed: request.feed, reason: "invalid ESPN league slug" };
  }

  const endpoint = `${ESPN_SOCCER_BASE}/${encodeURIComponent(leagueSlug)}/summary?event=${encodeURIComponent(eventId)}`;
  const response = await fetchWithTimeout(endpoint, { timeoutMs: FEED_TIMEOUT_MS });
  if (response.status !== "ok") return httpError(sourceId, request.feed, response);

  const summary = record(response.data);
  const pickcenter = list(summary?.pickcenter);
  const quotes: Array<{
    provider: "ESPN";
    provider_name: string | null;
    attribution: "espn-pickcenter";
    marketLabel: "h2h";
    line: null;
    selection: "Home" | "Draw" | "Away";
    odds: number;
    odds_format: "decimal";
  }> = [];
  const selections = [
    ["Home", "home"],
    ["Draw", "draw"],
    ["Away", "away"],
  ] as const;

  for (const rawPick of pickcenter) {
    const pick = record(rawPick);
    const moneyline = record(pick?.moneyline);
    if (!moneyline) continue;
    const providerName = text(record(pick?.provider)?.name);
    for (const [selection, side] of selections) {
      const close = record(record(moneyline[side])?.close);
      const odds = americanToDecimal(close?.odds);
      if (odds === null) continue;
      quotes.push({
        provider: "ESPN",
        provider_name: providerName,
        attribution: "espn-pickcenter",
        marketLabel: "h2h",
        line: null,
        selection,
        odds,
        odds_format: "decimal",
      });
    }
  }

  return quotes.length
    ? {
        status: "ok",
        source_id: sourceId,
        feed: request.feed,
        data: { event_id: eventId, quotes },
        http_status: response.httpStatus,
      }
    : { status: "no-data", source_id: sourceId, feed: request.feed };
}

/** The Odds API free-tier market prices for the exact fixture. */
export async function fetchTheOddsApi(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult> {
  const sourceId = "the-odds-api";
  const feedError = validFeedRequest(request, sourceId, ["market-odds"]);
  if (feedError) return feedError;
  const match = request.match!;
  if (!getOddsApiKey()) {
    return { status: "not-configured", source_id: sourceId, feed: request.feed, required_env: "THE_ODDS_API_KEY" };
  }
  try {
    const rows = await fetchLeagueRealOdds(match.leagueSlug, new Date(match.date), false, { usePersistentCache: true });
    const fixtureRows = rows.filter((row) =>
      teamNamesMatch(row.fixtureHome, match.homeTeam) && teamNamesMatch(row.fixtureAway, match.awayTeam),
    );
    return fixtureRows.length
      ? { status: "ok", source_id: sourceId, feed: request.feed, data: fixtureRows }
      : { status: "no-data", source_id: sourceId, feed: request.feed };
  } catch {
    return { status: "upstream-error", source_id: sourceId, feed: request.feed, reason: "The Odds API request or cache failed" };
  }
}

/** Bzzoiro 1X2/market prices; consensus rows keep an explicit consensus label. */
export async function fetchBzzoiroOdds(request: OracleCanonicalSourceRequest): Promise<OracleCanonicalSourceResult> {
  const sourceId = "bzzoiro";
  const feedError = validFeedRequest(request, sourceId, ["market-odds"]);
  if (feedError) return feedError;
  if (!isBzzoiroConfigured()) {
    return { status: "not-configured", source_id: sourceId, feed: request.feed, required_env: "BZOOIRO_KEY" };
  }

  const match = request.match!;
  try {
    const resolution = await resolveBzzoiroEvent({
      date: match.date,
      home: { name: match.homeTeam },
      away: { name: match.awayTeam },
    });
    if (!resolution.eventId) return { status: "no-data", source_id: sourceId, feed: request.feed };
    const rows = await fetchOddsForEvent(resolution.eventId);
    if (rows.length === 0) return { status: "no-data", source_id: sourceId, feed: request.feed };
    return {
      status: "ok",
      source_id: sourceId,
      feed: request.feed,
      data: {
        event_id: resolution.eventId,
        quotes: rows.map((row) => ({
          ...row,
          provider: "Bzzoiro",
          attribution: row.bookmaker.trim().toLowerCase() === "consensus"
            ? "provider-consensus"
            : "named-bookmaker",
        })),
      },
    };
  } catch {
    return { status: "upstream-error", source_id: sourceId, feed: request.feed, reason: "Bzzoiro odds lookup failed" };
  }
}

export const NATIVE_FEED_HANDLERS: Readonly<Partial<Record<string, (request: OracleCanonicalSourceRequest) => Promise<OracleCanonicalSourceResult>>>> = {
  "open-meteo": fetchOpenMeteo,
  "fpl-api": fetchFplContext,
  "the-odds-api": fetchTheOddsApi,
  bzzoiro: fetchBzzoiroOdds,
  espn: fetchEspnMarketOdds,
};
