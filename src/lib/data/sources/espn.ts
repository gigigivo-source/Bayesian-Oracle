// ESPN canonical match-stats normaliser.
//
// ESPN is already used elsewhere for fixtures and post-match boxscores. This
// handler brings its match-summary boxscore into the shared canonical stats
// provider walk so prediction, cache/backfill and settlement consumers can use
// the same field-level provenance. It only accepts ESPN-native event IDs and
// never treats another provider's ID as an ESPN ID.

import type { SourceContext, SourceHandler } from "./context";
import { asRecord } from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type { PartialTeamStats, SourcePayload, StatField } from "../types";

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";

interface EspnStatistic {
  name?: unknown;
  displayValue?: unknown;
  value?: unknown;
}

interface EspnTeamBoxscore {
  homeAway?: unknown;
  team?: { displayName?: unknown };
  statistics?: unknown;
}

interface EspnCompetitor {
  homeAway?: unknown;
  score?: unknown;
}

type EspnNumericStatField = Exclude<keyof PartialTeamStats, "cleanSheet">;

/**
 * Normalised ESPN boxscore statistic name → canonical numeric stat field.
 *
 * SINGLE SOURCE OF TRUTH for both consumers of ESPN's boxscore:
 *   · this handler's normaliser (`normaliseEspnSummary`), and
 *   · the settlement boxscore gap-filler (`settlement/results.ts`), which
 *     fills whatever the registered 14-source chain left null.
 * Both sides must resolve names through `espnStatField` so the two maps can
 * never drift (a capability the handler declares but the gap-filler cannot
 * read — or vice versa — silently widens the no-data window before the 24h
 * stats-void grace).
 */
export const ESPN_STAT_NAME_FIELDS: Readonly<Record<string, EspnNumericStatField>> = {
  totalshots: "shots",
  shots: "shots",
  shotsontarget: "shotsOnTarget",
  shotsofftarget: "shotsOffTarget",
  blockedshots: "blockedShots",
  woncorners: "corners",
  cornerkicks: "corners",
  corners: "corners",
  yellowcards: "yellowCards",
  redcards: "redCards",
  fouls: "fouls",
  foulscommitted: "fouls",
  offsides: "offsides",
  possession: "possession",
  possessionpct: "possession",
  ballpossession: "possession",
  totalpasses: "passes",
  passes: "passes",
  passaccuracy: "passAccuracy",
  passingaccuracy: "passAccuracy",
  saves: "saves",
  goalkeepersaves: "saves",
  wontackles: "tackles",
  tackleswon: "tackles",
  tackles: "tackles",
  clearances: "clearances",
  interceptions: "interceptions",
};

function normalizedKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Resolve an ESPN boxscore statistic name (any casing/punctuation) to its canonical field. */
export function espnStatField(name: string): EspnNumericStatField | undefined {
  return ESPN_STAT_NAME_FIELDS[normalizedKey(name)];
}

/** Fields synthesised from the match header score, not from `boxscore.teams[].statistics`. */
const ESPN_SCORE_DERIVED_FIELDS: readonly StatField[] = ["goals", "goalsConceded", "cleanSheet"];

/**
 * Declared capabilities = every field the shared stat-name map can fill plus
 * the score-derived trio. DERIVED (never hand-listed) so `ESPN_CAPABILITIES`
 * and `ESPN_STAT_NAME_FIELDS` cannot drift apart.
 */
export const ESPN_CAPABILITIES: StatField[] = [
  ...new Set<EspnNumericStatField>(Object.values(ESPN_STAT_NAME_FIELDS)),
  ...ESPN_SCORE_DERIVED_FIELDS,
];

/** Accept scalar counts/percentages only; blank and compound display strings stay missing. */
function statNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d+(?:[.,]\d+)?)\s*%?$/);
  if (!match) return null;
  const parsed = Number(match[1].replace(",", "."));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function eventIdForEspn(matchEventId: string): string | null {
  const value = matchEventId.trim();
  const match = value.match(/^(?:espn:)?(\d+)$/i);
  return match?.[1] ?? null;
}

function teamRows(data: unknown): { home: EspnTeamBoxscore | null; away: EspnTeamBoxscore | null } {
  const root = asRecord(data);
  const boxscore = asRecord(root?.boxscore);
  const rawTeams = Array.isArray(boxscore?.teams) ? boxscore.teams : [];
  const teams = rawTeams.map((item) => asRecord(item) as EspnTeamBoxscore | null).filter(Boolean) as EspnTeamBoxscore[];
  if (teams.length < 2) return { home: null, away: null };
  const home = teams.find((team) => String(team.homeAway ?? "").toLowerCase() === "home") ?? teams[0];
  const away = teams.find((team) => String(team.homeAway ?? "").toLowerCase() === "away") ?? teams[1];
  return { home, away };
}

function statsForTeam(team: EspnTeamBoxscore | null): PartialTeamStats {
  const out: PartialTeamStats = {};
  if (!team || !Array.isArray(team.statistics)) return out;
  for (const raw of team.statistics) {
    const item = asRecord(raw) as EspnStatistic | null;
    if (!item || typeof item.name !== "string") continue;
    const field = espnStatField(item.name);
    if (!field || out[field] !== undefined) continue;
    const value = statNumber(item.displayValue) ?? statNumber(item.value);
    // Zero is a real observation. Only absent/unparseable values remain missing.
    if (value !== null) out[field] = value;
  }
  return out;
}

function competitors(data: unknown): { home: EspnCompetitor | null; away: EspnCompetitor | null } {
  const root = asRecord(data);
  const header = asRecord(root?.header);
  const firstCompetition = Array.isArray(header?.competitions)
    ? asRecord(header.competitions[0])
    : null;
  const rawCompetitors = Array.isArray(firstCompetition?.competitors)
    ? firstCompetition.competitors
    : [];
  const list = rawCompetitors.map((item) => asRecord(item) as EspnCompetitor | null).filter(Boolean) as EspnCompetitor[];
  if (list.length < 2) return { home: null, away: null };
  const home = list.find((item) => String(item.homeAway ?? "").toLowerCase() === "home") ?? list[0];
  const away = list.find((item) => String(item.homeAway ?? "").toLowerCase() === "away") ?? list[1];
  return { home, away };
}

function isPregame(data: unknown): boolean {
  const root = asRecord(data);
  const header = asRecord(root?.header);
  const firstCompetition = Array.isArray(header?.competitions)
    ? asRecord(header.competitions[0])
    : null;
  const status = asRecord(firstCompetition?.status);
  const type = asRecord(status?.type);
  return String(type?.state ?? "").toLowerCase() === "pre";
}

/** Pure payload normaliser, exported for provider-fixture tests. */
export function normaliseEspnSummary(data: unknown): SourcePayload | null {
  if (isPregame(data)) return null;
  const rows = teamRows(data);
  const home: PartialTeamStats = statsForTeam(rows.home);
  const away: PartialTeamStats = statsForTeam(rows.away);

  const scoreRows = competitors(data);
  const homeGoals = parseNonNegativeIntegerScore(scoreRows.home?.score);
  const awayGoals = parseNonNegativeIntegerScore(scoreRows.away?.score);
  if (homeGoals !== null) home.goals = homeGoals;
  if (awayGoals !== null) away.goals = awayGoals;
  if (awayGoals !== null) home.goalsConceded = awayGoals;
  if (homeGoals !== null) away.goalsConceded = homeGoals;
  if (awayGoals !== null) home.cleanSheet = awayGoals === 0;
  if (homeGoals !== null) away.cleanSheet = homeGoals === 0;

  const hasValues = (team: PartialTeamStats) =>
    Object.values(team).some((value) => value !== null && value !== undefined);
  if (!hasValues(home) && !hasValues(away)) return null;
  return { home, away };
}

export const espnSource: SourceHandler = {
  name: "ESPN",
  capabilities: ESPN_CAPABILITIES,

  available(match): boolean {
    return match.state !== "pre" &&
      eventIdForEspn(match.eventId) !== null &&
      /^[a-z0-9.:-]+$/i.test(match.leagueSlug.trim());
  },

  async fetch(match, ctx: SourceContext): Promise<SourcePayload | null> {
    const eventId = eventIdForEspn(match.eventId);
    if (!eventId) return null;
    const slug = match.leagueSlug.trim();
    const url = `${ESPN_BASE}/${encodeURIComponent(slug)}/summary?event=${encodeURIComponent(eventId)}`;
    const response = await ctx.http(url, { timeoutMs: ctx.timeoutMs });
    if (response.status !== "ok") return null;
    return normaliseEspnSummary(response.data);
  },
};
