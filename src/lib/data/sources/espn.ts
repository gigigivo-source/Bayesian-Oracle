// ESPN canonical match-stats normaliser.
//
// ESPN is already used elsewhere for fixtures and post-match boxscores. This
// handler brings its match-summary boxscore into the shared canonical stats
// provider walk so prediction, cache/backfill and settlement consumers can use
// the same field-level provenance. It only accepts ESPN-native event IDs and
// never treats another provider's ID as an ESPN ID.

import type { SourceContext, SourceHandler } from "./context";
import { reportSourceHttpFailure } from "./httpDiagnostics";
import { asRecord, teamNamesMatch } from "./shared";
import { parseNonNegativeIntegerScore } from "../../performance/resultState";
import type {
  MatchStatsQuery,
  PartialTeamStats,
  SourcePayload,
  StatField,
  StatsFieldSampleSizes,
} from "../types";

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

interface EspnPreMatchAverage {
  goals: number;
  goalsConceded: number;
  sampleSize: number;
}

interface EspnPreMatchGame {
  gameMs: number;
  goalsFor: number;
  goalsAgainst: number;
}

const ESPN_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ESPN_TIMESTAMP_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function espnGameTime(value: unknown, cutoffMs: number): number | null {
  if (typeof value !== "string" || !Number.isFinite(cutoffMs)) return null;
  const raw = value.trim();
  if (ESPN_DATE_ONLY.test(raw)) {
    const parsed = new Date(`${raw}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) return null;
    // A calendar day does not prove that a result was available at the cutoff.
    return raw < new Date(cutoffMs).toISOString().slice(0, 10) ? parsed.getTime() : null;
  }
  if (!ESPN_TIMESTAMP_WITH_ZONE.test(raw)) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed < cutoffMs ? parsed : null;
}

function textId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function normalizedText(value: unknown): string {
  return typeof value === "string"
    ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "")
    : "";
}

/** A form row is eligible only when ESPN identifies it as completed. */
function espnFormEventIsCompleted(event: Record<string, unknown>): boolean {
  const status = asRecord(event.status);
  const statusType = asRecord(status?.type);
  const rawStatus = statusType?.state ?? statusType?.name ??
    (typeof event.status === "string" ? event.status : status?.name ?? status?.state);
  const statusValue = normalizedText(rawStatus);
  if (statusValue) {
    return new Set([
      "post", "finished", "completed", "complete", "fulltime", "ft", "final",
      "statusfulltime", "statusfinished",
    ]).has(statusValue);
  }
  // ESPN's form payload normally includes gameResult. Do not infer completion
  // from a scheduled 0-0 score when neither result nor status is present.
  return new Set(["w", "l", "d", "win", "loss", "draw"]).has(normalizedText(event.gameResult));
}

/**
 * Read one ESPN lastFiveGames entry without assuming that a score belongs to
 * the current fixture's home/away side. Only completed games available before
 * the forecast cutoff can contribute; the latest five valid games are used.
 */
function preMatchAverage(
  entry: unknown,
  expectedTeamName: string,
  availableBeforeMs: number,
): EspnPreMatchAverage | null {
  const record = asRecord(entry);
  const team = asRecord(record?.team);
  const teamId = textId(team?.id);
  const teamName = typeof team?.displayName === "string" ? team.displayName.trim() : "";
  if (!teamId || (teamName && !teamNamesMatch(teamName, expectedTeamName))) return null;
  const events = Array.isArray(record?.events) ? record.events : [];
  const games: EspnPreMatchGame[] = [];

  for (const raw of events) {
    const event = asRecord(raw);
    if (!event) continue;
    const homeTeamId = textId(event.homeTeamId);
    const awayTeamId = textId(event.awayTeamId);
    const isHome = homeTeamId === teamId;
    const isAway = awayTeamId === teamId;
    // If ESPN omits IDs, do not guess orientation. This is deliberately stricter
    // than the display-only form parser used by the UI.
    if (isHome === isAway || !espnFormEventIsCompleted(event)) continue;
    const gameMs = espnGameTime(event.gameDate, availableBeforeMs);
    if (gameMs === null) continue;
    const homeScore = parseNonNegativeIntegerScore(event.homeTeamScore);
    const awayScore = parseNonNegativeIntegerScore(event.awayTeamScore);
    if (homeScore === null || awayScore === null) continue;
    games.push({
      gameMs,
      goalsFor: isHome ? homeScore : awayScore,
      goalsAgainst: isHome ? awayScore : homeScore,
    });
  }

  const latest = games.sort((left, right) => right.gameMs - left.gameMs).slice(0, 5);
  const goals = average(latest.map((game) => game.goalsFor));
  const goalsConceded = average(latest.map((game) => game.goalsAgainst));
  if (goals === null || goalsConceded === null) return null;
  return { goals, goalsConceded, sampleSize: latest.length };
}

/**
 * Normalise ESPN's pre-match last-five form into real rolling goal averages.
 * The payload is intentionally only goals/goalsConceded: ESPN's summary does
 * not supply canonical xG/xGA or a historical corner average here.
 */
export function normaliseEspnPreMatchForm(
  data: unknown,
  match: Pick<MatchStatsQuery, "homeTeam" | "awayTeam" | "date">,
  availableBeforeMs?: number,
): { payload: SourcePayload; sampleSizes: StatsFieldSampleSizes } | null {
  const kickoffMs = Date.parse(match.date);
  const cutoffMs = availableBeforeMs === undefined
    ? kickoffMs
    : Math.min(kickoffMs, availableBeforeMs);
  if (!Number.isFinite(kickoffMs) || !Number.isFinite(cutoffMs)) return null;
  const root = asRecord(data);
  const entries = Array.isArray(root?.lastFiveGames) ? root.lastFiveGames : [];
  if (entries.length < 2) return null;

  // ESPN's summary contract places home then away in lastFiveGames. Validate
  // the displayed club name when present; never silently swap the two sides.
  const home = preMatchAverage(entries[0], match.homeTeam, cutoffMs);
  const away = preMatchAverage(entries[1], match.awayTeam, cutoffMs);
  if (!home && !away) return null;
  const payload: SourcePayload = { home: {}, away: {} };
  const sampleSizes: StatsFieldSampleSizes = { home: {}, away: {} };
  if (home) {
    payload.home.goals = home.goals;
    payload.home.goalsConceded = home.goalsConceded;
    sampleSizes.home.goals = home.sampleSize;
    sampleSizes.home.goalsConceded = home.sampleSize;
  }
  if (away) {
    payload.away.goals = away.goals;
    payload.away.goalsConceded = away.goalsConceded;
    sampleSizes.away.goals = away.sampleSize;
    sampleSizes.away.goalsConceded = away.sampleSize;
  }
  return { payload, sampleSizes };
}

export const espnSource: SourceHandler = {
  name: "ESPN",
  capabilities: ESPN_CAPABILITIES,

  available(match, context): boolean {
    if (eventIdForEspn(match.eventId) === null ||
        !/^[a-z0-9.:-]+$/i.test(match.leagueSlug.trim())) return false;
    if (match.state !== "pre") return true;
    const kickoffMs = Date.parse(match.date);
    return Number.isFinite(kickoffMs) && kickoffMs > context.now();
  },

  async fetch(match, ctx: SourceContext): Promise<SourcePayload | null> {
    const eventId = eventIdForEspn(match.eventId);
    if (!eventId) return null;
    let preMatchCutoffMs: number | undefined;
    if (match.state === "pre") {
      const kickoffMs = Date.parse(match.date);
      const nowMs = ctx.now();
      if (!Number.isFinite(kickoffMs) || !Number.isFinite(nowMs) || kickoffMs <= nowMs) return null;
      preMatchCutoffMs = Math.min(kickoffMs, nowMs);
    }
    const slug = match.leagueSlug.trim();
    const url = `${ESPN_BASE}/${encodeURIComponent(slug)}/summary?event=${encodeURIComponent(eventId)}`;
    const response = await ctx.http(url, { timeoutMs: ctx.timeoutMs });
    if (response.status !== "ok") {
      reportSourceHttpFailure(ctx, "ESPN", "match summary", response);
      return null;
    }
    if (match.state === "pre") {
      const preMatch = normaliseEspnPreMatchForm(response.data, match, preMatchCutoffMs);
      if (!preMatch) return null;
      ctx.reportMeasurementBasis?.("rolling_average");
      ctx.reportFieldSampleSizes?.(preMatch.sampleSizes);
      return preMatch.payload;
    }
    return normaliseEspnSummary(response.data);
  },
};
