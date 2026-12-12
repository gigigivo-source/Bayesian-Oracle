// Bzzoiro canonical xG source for completed fixtures.
//
// Bzzoiro's xG endpoint is populated after full time. This handler therefore
// contributes match-observation xG/xGA only for post-match fixtures; it never
// substitutes rolling averages into the finished-match record. The existing
// VA and First-5 paths continue to use Bzzoiro's separate rolling-xG helpers.

import type { SourceContext, SourceHandler } from "./context";
import { asArray, asNumber, asRecord, asString, teamNamesMatch } from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatField } from "../types";

const DEFAULT_BASE = "https://sports.bzzoiro.com/api/v2";
const EVENT_CACHE_TTL_MS = 15 * 60_000;
const XG_CACHE_TTL_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

interface BzzoiroEvent {
  id?: unknown;
  event_id?: unknown;
  event_date?: unknown;
  date?: unknown;
  start_time?: unknown;
  home_team?: unknown;
  away_team?: unknown;
  home?: unknown;
  away?: unknown;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const eventCache = new Map<string, CacheEntry<BzzoiroEvent[]>>();
const xgCache = new Map<string, CacheEntry<{ homeXg: number | null; awayXg: number | null } | null>>();

/** Reset the bounded provider-response caches for isolated tests. */
export function resetBzzoiroSourceStateForTests(): void {
  eventCache.clear();
  xgCache.clear();
}

function baseFor(context: SourceContext): string {
  const configured = context.env("BZOOIRO_BASE");
  const raw = configured || DEFAULT_BASE;
  return raw.replace(/\/+$/, "");
}

function dateKey(date: string): string | null {
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : null;
}

function shiftDay(day: string, amount: number): string {
  const timestamp = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(timestamp)
    ? new Date(timestamp + amount * DAY_MS).toISOString().slice(0, 10)
    : day;
}

function eventTeamName(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const row = asRecord(value);
  return asString(row?.name) ?? "";
}

function eventHome(event: BzzoiroEvent): string {
  return eventTeamName(event.home_team ?? event.home);
}

function eventAway(event: BzzoiroEvent): string {
  return eventTeamName(event.away_team ?? event.away);
}

function eventId(event: BzzoiroEvent): string | null {
  const value = asNumber(event.event_id) ?? asNumber(event.id);
  return value !== null && Number.isInteger(value) && value > 0 ? String(value) : null;
}

function eventDate(event: BzzoiroEvent): string {
  return asString(event.event_date) ?? asString(event.date) ?? asString(event.start_time) ?? "";
}

function eventDistanceDays(event: BzzoiroEvent, kickoffMs: number): number | null {
  const raw = eventDate(event);
  if (!raw) return null;
  const timestamp = Date.parse(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
  return Number.isFinite(timestamp) ? Math.abs(timestamp - kickoffMs) / DAY_MS : null;
}

function rowsFrom(data: unknown): BzzoiroEvent[] {
  if (Array.isArray(data)) return data.map(asRecord).filter(Boolean) as BzzoiroEvent[];
  const rows = asArray(asRecord(data)?.results);
  return rows.map(asRecord).filter(Boolean) as BzzoiroEvent[];
}

async function fetchEvents(
  context: SourceContext,
  base: string,
  key: string,
  from: string,
  to: string,
): Promise<BzzoiroEvent[] | null> {
  const cacheKey = `${base}|${from}|${to}`;
  const now = context.now();
  const cached = eventCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) eventCache.delete(cacheKey);

  const query = new URLSearchParams({ date_from: from, date_to: to, limit: "200", offset: "0" });
  const response = await context.http(`${base}/events/?${query.toString()}`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: context.timeoutMs,
  });
  if (response.status !== "ok") {
    if (response.status === "rate-limited") context.reportRateLimit?.("Bzzoiro rate limit");
    context.log(`[Bzzoiro] event lookup failed (${response.status}).`);
    return null;
  }

  const rows = rowsFrom(response.data);
  eventCache.set(cacheKey, { value: rows, expiresAt: now + EVENT_CACHE_TTL_MS });
  return rows;
}

function findFixtureEvent(
  events: readonly BzzoiroEvent[],
  match: MatchStatsQuery,
  kickoffMs: number,
  toleranceDays: number,
): BzzoiroEvent | null {
  const candidates = events.flatMap((event) => {
    const id = eventId(event);
    const distance = eventDistanceDays(event, kickoffMs);
    if (!id || distance === null || distance > toleranceDays) return [];
    if (!teamNamesMatch(eventHome(event), match.homeTeam) || !teamNamesMatch(eventAway(event), match.awayTeam)) return [];
    return [{ event, distance }];
  });
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.length > 0 ? candidates[0].event : null;
}

async function resolveFixtureEvent(
  context: SourceContext,
  match: MatchStatsQuery,
  base: string,
  key: string,
): Promise<string | null> {
  const kickoff = Date.parse(match.date);
  const day = dateKey(match.date);
  if (!day || !Number.isFinite(kickoff)) return null;

  for (const tolerance of [2, 5]) {
    const rows = await fetchEvents(
      context,
      base,
      key,
      shiftDay(day, -tolerance),
      shiftDay(day, tolerance),
    );
    if (!rows) return null;
    const found = findFixtureEvent(rows, match, kickoff, tolerance);
    const id = found ? eventId(found) : null;
    if (id) return id;
  }
  return null;
}

function xgValue(value: unknown): number | null {
  const record = asRecord(value);
  if (!record) return null;
  const actual = asNumber(record.actual);
  if (actual !== null && actual >= 0) return actual;
  // Match the existing Bzzoiro xG integration: a numeric `estimated` fallback
  // belongs to this exact finished event's /stats/ payload. It remains a
  // match_observation (not a team rolling/season average); boolean values in
  // this slot are the provider's is-estimated marker, not an xG value.
  const estimated = asNumber(record.estimated);
  return estimated !== null && estimated >= 0 ? estimated : null;
}

async function fetchEventXg(
  context: SourceContext,
  base: string,
  key: string,
  id: string,
): Promise<{ homeXg: number | null; awayXg: number | null } | null> {
  const cacheKey = `${base}|${id}`;
  const now = context.now();
  const cached = xgCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) xgCache.delete(cacheKey);

  const response = await context.http(`${base}/events/${encodeURIComponent(id)}/stats/`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: context.timeoutMs,
  });
  if (response.status !== "ok") {
    if (response.status === "rate-limited") context.reportRateLimit?.("Bzzoiro rate limit");
    context.log(`[Bzzoiro] xG lookup for event ${id} failed (${response.status}).`);
    return null;
  }
  const stats = asRecord(asRecord(response.data)?.stats);
  const home = asRecord(stats?.home);
  const away = asRecord(stats?.away);
  const result = {
    homeXg: xgValue(home?.xg),
    awayXg: xgValue(away?.xg),
  };
  if (result.homeXg === null && result.awayXg === null) return null;
  xgCache.set(cacheKey, { value: result, expiresAt: now + XG_CACHE_TTL_MS });
  return result;
}

export const BZZOIRO_CAPABILITIES: StatField[] = ["xg", "xga"];

export const bzzoiroSource: SourceHandler = {
  name: "Bzzoiro",
  capabilities: BZZOIRO_CAPABILITIES,

  available(match, context): boolean {
    return Boolean(
      context.env("BZOOIRO_KEY") &&
      match.state === "post" &&
      dateKey(match.date) &&
      match.homeTeam.trim() &&
      match.awayTeam.trim(),
    );
  },

  async fetch(match, context): Promise<SourcePayload | null> {
    const key = context.env("BZOOIRO_KEY");
    if (!key || match.state !== "post") return null;
    const base = baseFor(context);
    const id = await resolveFixtureEvent(context, match, base, key);
    if (!id) return null;

    const xg = await fetchEventXg(context, base, key, id);
    if (!xg) return null;
    context.reportMeasurementBasis?.("match_observation");

    const home: PartialTeamStats = {};
    const away: PartialTeamStats = {};
    if (xg.homeXg !== null) {
      home.xg = xg.homeXg;
      away.xga = xg.homeXg;
    }
    if (xg.awayXg !== null) {
      away.xg = xg.awayXg;
      home.xga = xg.awayXg;
    }
    return { home, away };
  },
};
