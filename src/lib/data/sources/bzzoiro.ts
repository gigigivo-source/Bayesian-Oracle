// Bzzoiro xG stats adapter. This reuses the documented event/date/team contract
// already exercised by the Value Accumulator, but goes through SourceContext so
// Oracle attempts retain the shared timeout and HTTP trace. Only completed-match
// observations are normalized here; pre-match rolling estimates stay in the
// separate enrichment path with their existing sample-count provenance.

import { asArray, asNumberLoose, asRecord, asString, teamNamesMatch } from "./shared";
import { createHttpSourceAdapter } from "./types";
import type { SourceContext } from "./context";
import type { MatchStatsQuery, SourcePayload, StatField } from "../types";

const DEFAULT_BASE = "https://sports.bzzoiro.com/api/v2";
const PAGE_LIMIT = 200;
const MAX_PAGES = 5;
const DAY_MS = 24 * 60 * 60_000;

export const BZZOIRO_CAPABILITIES: StatField[] = ["xg"];

function baseUrl(ctx: SourceContext): string {
  return (ctx.env("BZOOIRO_BASE") || DEFAULT_BASE).replace(/\/+$/, "");
}

function teamName(value: unknown): string | null {
  if (typeof value === "string") return asString(value);
  const rec = asRecord(value);
  return asString(rec?.name ?? rec?.team_name ?? rec?.display_name ?? rec?.short_name);
}

function eventHome(event: Record<string, unknown>): string | null {
  return teamName(event.home_team ?? event.home ?? event.home_team_name);
}

function eventAway(event: Record<string, unknown>): string | null {
  return teamName(event.away_team ?? event.away ?? event.away_team_name);
}

function eventDate(event: Record<string, unknown>): string | null {
  return asString(event.event_date ?? event.date ?? event.start_time);
}

function eventId(event: Record<string, unknown>): string | null {
  const id = asString(event.event_id ?? event.id);
  return id && /^\d+$/.test(id) ? id : null;
}

function rowsFrom(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  return asArray(asRecord(data)?.results);
}

function addDays(dateKey: string, days: number): string {
  const time = Date.parse(`${dateKey}T00:00:00Z`);
  return Number.isFinite(time)
    ? new Date(time + days * DAY_MS).toISOString().slice(0, 10)
    : dateKey;
}

function kickoffTime(match: MatchStatsQuery): number | null {
  const time = Date.parse(match.date);
  return Number.isFinite(time) ? time : null;
}

/** Resolve a provider-native event id by ordered team identity and kickoff proximity. */
async function resolveEventId(
  match: MatchStatsQuery,
  ctx: SourceContext,
  headers: Record<string, string>,
): Promise<string | null> {
  const namespacedId = match.eventId.match(/^bzzoiro:(\d+)$/i)?.[1];
  if (namespacedId) return namespacedId;

  const kickoff = kickoffTime(match);
  const dateKey = match.date.slice(0, 10);
  if (kickoff === null || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;

  for (const toleranceDays of [2, 5]) {
    const dateFrom = addDays(dateKey, -toleranceDays);
    const dateTo = addDays(dateKey, toleranceDays);
    const candidates: Array<{ id: string; distance: number }> = [];
    let offset = 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `${baseUrl(ctx)}/events/?date_from=${dateFrom}&date_to=${dateTo}` +
        `&limit=${PAGE_LIMIT}&offset=${offset}`;
      const result = await ctx.http(url, { timeoutMs: ctx.timeoutMs, headers });
      if (result.status !== "ok") return null;
      const data = result.data;
      const batch = rowsFrom(data);
      for (const item of batch) {
        const event = asRecord(item);
        const id = event ? eventId(event) : null;
        const home = event ? eventHome(event) : null;
        const away = event ? eventAway(event) : null;
        const date = event ? eventDate(event) : null;
        if (!event || !id || !home || !away || !date) continue;
        if (!teamNamesMatch(home, match.homeTeam) || !teamNamesMatch(away, match.awayTeam)) continue;
        const eventTime = Date.parse(date);
        if (!Number.isFinite(eventTime)) continue;
        const distance = Math.abs(eventTime - kickoff);
        if (distance <= toleranceDays * DAY_MS) candidates.push({ id, distance });
      }

      const response = asRecord(data);
      const hasNext = Boolean(asString(response?.next));
      if (!hasNext || batch.length === 0) break;
      offset += batch.length;
    }

    candidates.sort((first, second) => first.distance - second.distance);
    if (candidates.length === 0) continue;
    // Do not pick arbitrarily when two distinct fixtures are equally close.
    if (candidates[1]?.distance === candidates[0]?.distance && candidates[1]?.id !== candidates[0]?.id) {
      ctx.log(`[Bzzoiro] ambiguous event resolution for ${match.homeTeam} vs ${match.awayTeam}; skipping.`);
      return null;
    }
    return candidates[0].id;
  }

  ctx.log(`[Bzzoiro] no event resolved for ${match.homeTeam} vs ${match.awayTeam}; skipping.`);
  return null;
}

async function loadMatchStats(match: MatchStatsQuery, ctx: SourceContext): Promise<unknown | null> {
  const key = ctx.env("BZOOIRO_KEY");
  if (!key) return null;
  const headers = { Authorization: `Token ${key}` };
  const id = await resolveEventId(match, ctx, headers);
  if (!id) return null;

  const result = await ctx.http(
    `${baseUrl(ctx)}/events/${encodeURIComponent(id)}/stats/`,
    { timeoutMs: ctx.timeoutMs, headers },
  );
  return result.status === "ok" ? result.data : null;
}

function sideXg(side: unknown): number | null {
  const xg = asRecord(asRecord(side)?.xg);
  const value = asNumberLoose(xg?.actual) ?? asNumberLoose(xg?.estimated);
  return value !== null && value >= 0 ? value : null;
}

function normalizeBzzoiro(raw: unknown): SourcePayload | null {
  const stats = asRecord(asRecord(raw)?.stats);
  if (!stats) return null;
  const homeXg = sideXg(stats.home);
  const awayXg = sideXg(stats.away);
  if (homeXg === null && awayXg === null) return null;
  return {
    home: homeXg === null ? {} : { xg: homeXg },
    away: awayXg === null ? {} : { xg: awayXg },
  };
}

export const bzzoiroSource = createHttpSourceAdapter({
  name: "Bzzoiro",
  capabilities: BZZOIRO_CAPABILITIES,
  available: (match, ctx) => match.state === "post" && Boolean(ctx.env("BZOOIRO_KEY")),
  load: loadMatchStats,
  normalize: (raw) => normalizeBzzoiro(raw),
});
