// Bzzoiro canonical xG source.
//
// Completed fixtures use the event's own /stats/ xG as a match observation.
// Pre-match fixtures use only xG from dated, finished events strictly before
// the target kickoff, averaged from each team's perspective. The target event
// is never allowed to contribute its own (not-yet-populated) stats.

import { diagnosticCacheMap, isDiagnosticReadOnly, suppressDiagnosticWrite } from "../../diagnosticReadOnly";
import type { SourceContext, SourceHandler } from "./context";
import { asArray, asNumber, asRecord, asString, teamNamesMatch } from "./shared";
import type {
  MatchStatsQuery,
  PartialTeamStats,
  SourcePayload,
  StatField,
  StatsFieldSampleSizes,
} from "../types";

const DEFAULT_BASE = "https://sports.bzzoiro.com/api/v2";
const EVENT_CACHE_TTL_MS = 15 * 60_000;
const XG_CACHE_TTL_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_REQUEST_TIMEOUT_MS = 30_000;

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
  home_team_id?: unknown;
  away_team_id?: unknown;
  status?: unknown;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const eventCache = diagnosticCacheMap<string, CacheEntry<BzzoiroEvent[]>>();
const xgCache = diagnosticCacheMap<string, CacheEntry<{ homeXg: number | null; awayXg: number | null } | null>>();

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

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

function validCalendarDay(day: string): boolean {
  if (!DATE_ONLY.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

function eventTimestamp(event: BzzoiroEvent): number | null {
  const raw = eventDate(event);
  if (!raw) return null;
  // Provider dates without an offset are interpreted as UTC, never in the
  // server's local timezone. A date-only value is only a calendar day, not a
  // proof that a match finished at midnight.
  const normalized = DATE_ONLY.test(raw)
    ? `${raw}T00:00:00Z`
    : NAIVE_DATETIME.test(raw)
      ? `${raw.replace(" ", "T")}Z`
      : raw;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function eventMatchesTargetDay(event: BzzoiroEvent, targetDate: string): boolean {
  const normalizedTarget = DATE_ONLY.test(targetDate)
    ? `${targetDate}T00:00:00Z`
    : NAIVE_DATETIME.test(targetDate)
      ? `${targetDate.replace(" ", "T")}Z`
      : targetDate;
  const targetMs = Date.parse(normalizedTarget);
  if (!Number.isFinite(targetMs)) return false;
  const targetDay = new Date(targetMs).toISOString().slice(0, 10);
  const raw = eventDate(event);
  const timestamp = eventTimestamp(event);
  if (!raw || timestamp === null) return false;
  // Full offset timestamps use their UTC day. Naive/date-only provider values
  // are already interpreted as UTC above, so their written day is the day.
  const day = DATE_ONLY.test(raw) || NAIVE_DATETIME.test(raw)
    ? raw.slice(0, 10)
    : new Date(timestamp).toISOString().slice(0, 10);
  return validCalendarDay(day) && day === targetDay;
}

function eventAvailableBefore(event: BzzoiroEvent, cutoffMs: number): boolean {
  if (!Number.isFinite(cutoffMs)) return false;
  const raw = eventDate(event);
  const timestamp = eventTimestamp(event);
  if (!raw || timestamp === null) return false;
  if (DATE_ONLY.test(raw)) {
    // Without a time, a match on the cutoff day could have finished after the
    // forecast was made. Only a strictly earlier UTC calendar day is safe.
    return validCalendarDay(raw) && raw < new Date(cutoffMs).toISOString().slice(0, 10);
  }
  return timestamp < cutoffMs;
}

const FINISHED_EVENT_STATUSES = new Set([
  "finished", "played", "completed", "complete", "fulltime", "ft", "final",
]);
const UPCOMING_EVENT_STATUSES = new Set([
  "scheduled", "upcoming", "notstarted", "notplayed", "notfinished", "pre", "prematch", "pending",
]);

function eventStatus(event: BzzoiroEvent): string {
  return (asString(event.status) ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function eventIsUpcoming(event: BzzoiroEvent): boolean {
  return UPCOMING_EVENT_STATUSES.has(eventStatus(event));
}

function eventIsFinished(event: BzzoiroEvent): boolean {
  const status = eventStatus(event);
  // The query's status filter is only a candidate hint. Require the row itself
  // to prove completion before any of its xG can enter a pre-match average.
  return status.length > 0 && FINISHED_EVENT_STATUSES.has(status);
}

function eventTeamId(event: BzzoiroEvent, side: "home" | "away"): number | null {
  const direct = side === "home" ? event.home_team_id : event.away_team_id;
  const directId = asNumber(direct);
  if (directId !== null && Number.isInteger(directId) && directId > 0) return directId;
  const nested = asRecord(side === "home" ? event.home_team : event.away_team);
  const nestedId = asNumber(nested?.id ?? nested?.team_id);
  return nestedId !== null && Number.isInteger(nestedId) && nestedId > 0 ? nestedId : null;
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
  const readOnly = isDiagnosticReadOnly();
  const cached = readOnly ? undefined : eventCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) eventCache.delete(cacheKey);

  const query = new URLSearchParams({ date_from: from, date_to: to, limit: "200", offset: "0" });
  const response = await context.http(`${base}/events/?${query.toString()}`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: Math.min(context.timeoutMs, MAX_REQUEST_TIMEOUT_MS),
  });
  if (response.status !== "ok") {
    if (response.status === "rate-limited") context.reportRateLimit?.("Bzzoiro rate limit");
    context.log(`[Bzzoiro] event lookup failed (${response.status}).`);
    return null;
  }

  const rows = rowsFrom(response.data);
  if (readOnly) {
    suppressDiagnosticWrite("cache", "Bzzoiro.eventCache.set");
  } else {
    eventCache.set(cacheKey, { value: rows, expiresAt: now + EVENT_CACHE_TTL_MS });
  }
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

function findPreMatchFixtureEvent(
  events: readonly BzzoiroEvent[],
  match: MatchStatsQuery,
): BzzoiroEvent | null {
  const found = new Map<string, BzzoiroEvent>();
  for (const event of events) {
    const id = eventId(event);
    if (!id || !eventMatchesTargetDay(event, match.date) || !eventIsUpcoming(event) ||
        !teamNamesMatch(eventHome(event), match.homeTeam) ||
        !teamNamesMatch(eventAway(event), match.awayTeam)) continue;
    // Duplicate rows for one event are harmless; different events for the same
    // ordered clubs/kickoff are ambiguous and must not choose a team-ID mapping.
    found.set(id, event);
  }
  return found.size === 1 ? [...found.values()][0] ?? null : null;
}

async function resolveFixtureEvent(
  context: SourceContext,
  match: MatchStatsQuery,
  base: string,
  key: string,
  preMatch = false,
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
    const found = preMatch
      ? findPreMatchFixtureEvent(rows, match)
      : findFixtureEvent(rows, match, kickoff, tolerance);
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
  const readOnly = isDiagnosticReadOnly();
  const cached = readOnly ? undefined : xgCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) xgCache.delete(cacheKey);

  const response = await context.http(`${base}/events/${encodeURIComponent(id)}/stats/`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: Math.min(context.timeoutMs, MAX_REQUEST_TIMEOUT_MS),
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
  if (readOnly) {
    suppressDiagnosticWrite("cache", "Bzzoiro.xgCache.set");
  } else {
    xgCache.set(cacheKey, { value: result, expiresAt: now + XG_CACHE_TTL_MS });
  }
  return result;
}

interface EventTeamIds {
  homeTeamId: number;
  awayTeamId: number;
}

interface RollingTeamXg {
  xgFor: number;
  xgAgainst: number;
  samples: number;
}

async function fetchEventTeamIds(
  context: SourceContext,
  base: string,
  key: string,
  id: string,
  expectedFixture?: MatchStatsQuery,
): Promise<EventTeamIds | null> {
  const response = await context.http(`${base}/events/${encodeURIComponent(id)}/`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: Math.min(context.timeoutMs, MAX_REQUEST_TIMEOUT_MS),
  });
  if (response.status !== "ok") {
    if (response.status === "rate-limited") context.reportRateLimit?.("Bzzoiro rate limit");
    return null;
  }
  const event = asRecord(response.data) as BzzoiroEvent | null;
  if (!event) return null;
  if (expectedFixture) {
    const homeName = eventHome(event);
    const awayName = eventAway(event);
    // The exact list lookup already identifies the event. Detail responses may
    // omit repeated metadata, but any metadata they do return must agree.
    if ((eventDate(event) && !eventMatchesTargetDay(event, expectedFixture.date)) ||
        (eventStatus(event) && !eventIsUpcoming(event)) ||
        (homeName && !teamNamesMatch(homeName, expectedFixture.homeTeam)) ||
        (awayName && !teamNamesMatch(awayName, expectedFixture.awayTeam))) return null;
  }
  const homeTeamId = eventTeamId(event, "home");
  const awayTeamId = eventTeamId(event, "away");
  return homeTeamId !== null && awayTeamId !== null ? { homeTeamId, awayTeamId } : null;
}

/**
 * Average xG for/against over at most five finished events available before
 * the forecast cutoff. The provider's team-events query is only a candidate list: every event date,
 * team orientation, and xG pair is checked again before it enters the average.
 */
async function fetchRollingTeamXg(
  context: SourceContext,
  base: string,
  key: string,
  teamId: number,
  availableBeforeMs: number,
): Promise<RollingTeamXg | null> {
  const query = new URLSearchParams({
    team_id: String(teamId),
    status: "finished",
    limit: "10",
  });
  const response = await context.http(`${base}/events/?${query.toString()}`, {
    headers: { Authorization: `Token ${key}` },
    timeoutMs: Math.min(context.timeoutMs, MAX_REQUEST_TIMEOUT_MS),
  });
  if (response.status !== "ok") {
    if (response.status === "rate-limited") context.reportRateLimit?.("Bzzoiro rate limit");
    return null;
  }
  const candidates = rowsFrom(response.data)
    .map((event) => ({
      event,
      id: eventId(event),
      timestamp: eventTimestamp(event),
      homeTeamId: eventTeamId(event, "home"),
      awayTeamId: eventTeamId(event, "away"),
    }))
    .filter((row): row is typeof row & {
      id: string;
      timestamp: number;
      homeTeamId: number;
      awayTeamId: number;
    } => Boolean(
      row.id && eventIsFinished(row.event) && row.timestamp !== null &&
      eventAvailableBefore(row.event, availableBeforeMs) &&
      row.homeTeamId !== null && row.awayTeamId !== null &&
      (row.homeTeamId === teamId || row.awayTeamId === teamId),
    ))
    .sort((left, right) => right.timestamp - left.timestamp)
    .slice(0, 10);
  if (candidates.length === 0) return null;

  const usable: Array<{ xgFor: number; xgAgainst: number }> = [];
  // Fetch in ordered batches. This keeps the "last five usable events" rule
  // deterministic even when individual HTTP responses arrive out of order.
  for (let start = 0; start < candidates.length && usable.length < 5; start += 4) {
    const batch = candidates.slice(start, start + 4);
    const fetched = await Promise.all(batch.map(async (row) => ({
      row,
      xg: await fetchEventXg(context, base, key, row.id),
    })));
    for (const { row, xg } of fetched) {
      if (!xg) continue;
      const isHome = row.homeTeamId === teamId;
      const xgFor = isHome ? xg.homeXg : xg.awayXg;
      const xgAgainst = isHome ? xg.awayXg : xg.homeXg;
      if (xgFor === null || xgAgainst === null) continue;
      usable.push({ xgFor, xgAgainst });
      if (usable.length >= 5) break;
    }
  }
  if (usable.length === 0) return null;
  const forSum = usable.reduce((sum, row) => sum + row.xgFor, 0);
  const againstSum = usable.reduce((sum, row) => sum + row.xgAgainst, 0);
  return {
    xgFor: Math.round((forSum / usable.length) * 1000) / 1000,
    xgAgainst: Math.round((againstSum / usable.length) * 1000) / 1000,
    samples: usable.length,
  };
}

async function fetchPreMatchRollingXg(
  context: SourceContext,
  match: MatchStatsQuery,
  base: string,
  key: string,
): Promise<{ payload: SourcePayload; sampleSizes: StatsFieldSampleSizes } | null> {
  const kickoffMs = Date.parse(match.date);
  const nowMs = context.now();
  if (!Number.isFinite(kickoffMs) || !Number.isFinite(nowMs) || kickoffMs <= nowMs) return null;
  const availableBeforeMs = Math.min(kickoffMs, nowMs);
  const eventId = await resolveFixtureEvent(context, match, base, key, true);
  if (!eventId) return null;
  const teamIds = await fetchEventTeamIds(context, base, key, eventId, match);
  if (!teamIds) return null;
  const [home, away] = await Promise.all([
    fetchRollingTeamXg(context, base, key, teamIds.homeTeamId, availableBeforeMs),
    fetchRollingTeamXg(context, base, key, teamIds.awayTeamId, availableBeforeMs),
  ]);
  if (!home && !away) return null;

  const payload: SourcePayload = { home: {}, away: {} };
  const sampleSizes: StatsFieldSampleSizes = { home: {}, away: {} };
  if (home) {
    payload.home.xg = home.xgFor;
    payload.home.xga = home.xgAgainst;
    sampleSizes.home.xg = home.samples;
    sampleSizes.home.xga = home.samples;
  }
  if (away) {
    payload.away.xg = away.xgFor;
    payload.away.xga = away.xgAgainst;
    sampleSizes.away.xg = away.samples;
    sampleSizes.away.xga = away.samples;
  }
  context.reportMeasurementBasis?.("rolling_average");
  context.reportFieldSampleSizes?.(sampleSizes);
  return { payload, sampleSizes };
}

export const BZZOIRO_CAPABILITIES: StatField[] = ["xg", "xga"];

export const bzzoiroSource: SourceHandler = {
  name: "Bzzoiro",
  capabilities: BZZOIRO_CAPABILITIES,

  available(match, context): boolean {
    if (!context.env("BZOOIRO_KEY") || !dateKey(match.date) ||
        !match.homeTeam.trim() || !match.awayTeam.trim()) return false;
    if (match.state === "pre") {
      const kickoffMs = Date.parse(match.date);
      return Number.isFinite(kickoffMs) && kickoffMs > context.now();
    }
    return match.state === "post";
  },

  async fetch(match, context): Promise<SourcePayload | null> {
    const key = context.env("BZOOIRO_KEY");
    if (!key) return null;
    const base = baseFor(context);
    if (match.state === "pre") {
      const kickoffMs = Date.parse(match.date);
      if (!Number.isFinite(kickoffMs) || kickoffMs <= context.now()) return null;
      return (await fetchPreMatchRollingXg(context, match, base, key))?.payload ?? null;
    }
    if (match.state !== "post") return null;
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
