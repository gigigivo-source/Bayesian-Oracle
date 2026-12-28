// ĞIGI GIVØ — SportScore normaliser (no key, CORS-open public API).
//
// Primary endpoint (existing integration):  /api/widget/match/?sport=football&slug=…
// Spec alternative:                          https://sportscore.io/api/v1/matches/{eventId}
// Fallback when the event id cannot be used: search by homeTeam + awayTeam + date.
//
// SportScore's widget payload nests per-team stat blocks under home/away keys.
// The shape varies across sports and releases, so the normaliser walks the
// payload defensively and only keeps fields it can positively identify.

import type { SourceContext, SourceHandler } from "./context";
import { reportSourceHttpFailure } from "./httpDiagnostics";
import {
  asArray, asNumberLoose, asRecord, asString, namesMatch, roundTo,
} from "./shared";
import type { MatchStatsQuery, PartialTeamStats, SourcePayload, StatKey } from "../types";

const BASE = "https://sportscore.com";

export const SPORTSCORE_CAPABILITIES: StatKey[] = [
  "goals", "xg", "xgPerShot", "shots", "shotsOnTarget", "corners", "yellowCards", "redCards",
  "fouls", "possession", "passes", "saves", "throwIns", "offsides", "dribbling",
  "aerialBattlesWon", "interceptions",
];

/** key aliases (normalised, punctuation stripped) → TeamStats field. */
const KEY_ALIASES: Record<string, StatKey> = {
  goals: "goals",
  goalscored: "goals",
  homegoals: "goals",
  awaygoals: "goals",
  xg: "xg",
  expectedgoals: "xg",
  shots: "shots",
  totalshots: "shots",
  shotsontarget: "shotsOnTarget",
  ontarget: "shotsOnTarget",
  corner: "corners",
  corners: "corners",
  woncorners: "corners",
  cornerkicks: "corners",
  yellowcards: "yellowCards",
  yellowcard: "yellowCards",
  redcards: "redCards",
  redcard: "redCards",
  cards: "yellowCards",
  fouls: "fouls",
  foulscommitted: "fouls",
  possession: "possession",
  possessionpct: "possession",
  ballpossession: "possession",
  passes: "passes",
  totalpasses: "passes",
  saves: "saves",
  goalkeepersaves: "saves",
  throwins: "throwIns",
  offsides: "offsides",
  offside: "offsides",
  dribbles: "dribbling",
  successfuldribbles: "dribbling",
  aerials: "aerialBattlesWon",
  aerialbattleswon: "aerialBattlesWon",
  aerialswon: "aerialBattlesWon",
  interceptions: "interceptions",
};

const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function kebab(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Defensively walk a subtree and collect any recognisable stat fields. */
function collectStats(node: unknown, out: PartialTeamStats, depth = 0): void {
  if (depth > 6 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) collectStats(item, out, depth + 1);
    return;
  }
  const rec = asRecord(node);
  if (!rec) return;

  for (const [key, value] of Object.entries(rec)) {
    const field = KEY_ALIASES[normKey(key)];
    if (field) {
      const n = asNumberLoose(value);
      if (n !== null && out[field] === undefined) out[field] = n;
      continue;
    }
    // Descend only into object-like values (avoid re-interpreting scalars).
    if (typeof value === "object" && value !== null) {
      collectStats(value, out, depth + 1);
    }
  }
}

const MATCH_DATE_KEYS = new Set([
  "date", "dateutc", "eventdate", "eventdateutc", "matchdate", "matchdateutc",
  "datetime", "datestart", "startdate", "starttime", "startat", "scheduledat",
  "kickoff", "kickoffat", "timestamp",
]);

function utcCalendarDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = Math.abs(value) < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDate) {
    const date = new Date(`${raw}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw ? raw : null;
  }
  const dmy = raw.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\b|$)/);
  if (dmy) {
    const first = Number(dmy[1]);
    const second = Number(dmy[2]);
    const year = Number(dmy[3]);
    // Accept only unambiguous day-first/month-first dates; do not guess when
    // both leading components could be either month or day.
    const day = first > 12 ? first : second > 12 ? second : null;
    const month = first > 12 ? second : second > 12 ? first : null;
    if (day === null || month === null || day > 31 || month > 12) return null;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? date.toISOString().slice(0, 10)
      : null;
  }
  const milliseconds = Date.parse(raw);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString().slice(0, 10) : null;
}

function eventCalendarDate(record: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(record)) {
    const normalized = normKey(key);
    if (!MATCH_DATE_KEYS.has(normalized)) continue;
    const date = utcCalendarDate(value);
    if (date) return date;
  }
  return null;
}

async function findSlug(match: MatchStatsQuery, ctx: SourceContext): Promise<string | null> {
  const namespaced = match.eventId.match(/^sportscore:(.+)$/i);
  if (namespaced) return namespaced[1];

  const targetDate = utcCalendarDate(match.date);
  if (!targetDate) return null;

  const res = await ctx.http(`${BASE}/api/widget/matches/?sport=football&limit=50`, {
    timeoutMs: ctx.timeoutMs,
  });
  if (res.status !== "ok") {
    reportSourceHttpFailure(ctx, "SportScore", "fixture lookup", res);
    return null;
  }

  const walk = (node: unknown, depth = 0): string | null => {
    if (depth > 5) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const rec = asRecord(item);
        const home = asString(rec?.home ?? rec?.home_name ?? rec?.homeName);
        const away = asString(rec?.away ?? rec?.away_name ?? rec?.awayName);
        const slug = asString(rec?.slug);
        const eventDate = rec ? eventCalendarDate(rec) : null;
        if (
          home && away && slug && eventDate === targetDate &&
          namesMatch(home, match.homeTeam) && namesMatch(away, match.awayTeam)
        ) {
          return slug;
        }
        const found = walk(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const rec = asRecord(node);
    if (rec) {
      for (const v of Object.values(rec)) {
        const found = walk(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(res.data);
}

export const sportscoreSource: SourceHandler = {
  name: "SportScore",
  capabilities: SPORTSCORE_CAPABILITIES,

  available: () => true,

  async fetch(match, ctx): Promise<SourcePayload | null> {
    const slug = await findSlug(match, ctx);
    if (!slug) return null;

    const res = await ctx.http(`${BASE}/api/widget/match/?sport=football&slug=${encodeURIComponent(slug)}`, {
      timeoutMs: ctx.timeoutMs,
    });
    if (res.status !== "ok") {
      reportSourceHttpFailure(ctx, "SportScore", "match statistics", res);
      return null;
    }

    // Split the payload into home/away subtrees when the shape allows it.
    const root = asRecord(res.data);
    const matchBlock = root
      ? (asRecord(root.match) ?? asRecord(root.data) ?? root)
      : null;
    if (!matchBlock) return null;

    const homeRaw = matchBlock.home ?? matchBlock.home_team ?? matchBlock.team_home ?? matchBlock.team1;
    const awayRaw = matchBlock.away ?? matchBlock.away_team ?? matchBlock.team_away ?? matchBlock.team2;

    const home: PartialTeamStats = {};
    const away: PartialTeamStats = {};

    if (homeRaw != null && awayRaw != null) {
      collectStats(homeRaw, home);
      collectStats(awayRaw, away);
    } else {
      // No clear home/away split — walk the whole payload and accept the
      // fields only if we can attribute them (home/away unknown → skip).
      return null;
    }

    // Shot quality is derived only from total shots, never shots on target.
    if (home.xg != null && home.shots != null && home.shots > 0) {
      home.xgPerShot = roundTo(home.xg / home.shots, 3);
    }
    if (away.xg != null && away.shots != null && away.shots > 0) {
      away.xgPerShot = roundTo(away.xg / away.shots, 3);
    }

    const hasAny =
      Object.values(home).some((v) => v !== null) ||
      Object.values(away).some((v) => v !== null);
    return hasAny ? { home, away } : null;
  },
};
