// ĞIGI GIVØ — Daily all-league picks cron.
//
// Walks the live fixture-feed catalogue (ESPN / SportScore / OpenLigaDB /
// TheSportsDB / API-Football — never a hardcoded league list) so a single
// cron tick produces picks for every competition that has a fixture in the
// window. Every fixture is processed through the prediction engine
// (multi-source aggregator + confidence gate). A/B/C/D snapshots are written
// only before kickoff; the settlement cron later updates those stored picks.
//
// Behaviour:
//   • fail-soft per league — one broken league never stops the sweep
//   • idempotent — skips matches already recorded
//   • low-confidence matches ARE recorded and flagged lowConfidence: true
//   • progress logs: [Cron] Processing Champions League: 15 matches
//
// Scheduling: configured in vercel.json (default 4 AM UTC). Override the
// cadence per-environment with CRON_DAILY_PICKS_SCHEDULE (e.g. "0 4 * * *");
// limit scope with CRON_DAILY_PICKS_LEAGUES (comma-separated slugs) and bound
// wall-time with CRON_DAILY_PICKS_TIME_BUDGET_MS.

import { db } from "@/db";
import {
  dailyPicks,
  savedSlips,
  valueBetLog,
} from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { fetchScoreboard, type FixtureLite } from "@/lib/espn";
import { runOracleAllModesWithStandings, type OracleResult } from "@/lib/engine/oracle";
import { type RankingMode } from "@/lib/engine/selector";
import { requireCronAuth } from "@/lib/apiAuth";
import { commonBookmakerName } from "@/lib/engine/accumulatorPricing";
import { findValueBets, type BookmakerOdds } from "@/lib/engine/value";
import { isDoubleChanceMarket } from "@/lib/engine/unsupportedMarkets";
import { evaluateLeg, type MatchResult } from "@/lib/settlement/evaluate";
import { LEAGUES, LEAGUE_MAP } from "@/lib/leagues";
import { canonicalLeagueSlug } from "@/lib/leaguePriority";
import { resilientJson } from "@/lib/httpClient";
import { fetchOracleStats } from "@/lib/data/oracleStatsService";
import { canonicalStatsAdvancedEvidence } from "@/lib/engine/advancedEvidence";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { captureRankingForecast } from "@/lib/performance/forecastCapture";
import type { CanonicalMatchStats, TeamStats } from "@/lib/data/types";
import { GET as fixturesGET } from "@/app/api/fixtures/core";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// ─── Config (env-overridable) ────────────────────────────────────────────────

const env = (name: string): string => (process.env[name] ?? "").trim();

/** Cron expression this route expects to be called on (documentation + health payload). */
export const CRON_DAILY_PICKS_SCHEDULE = () => env("CRON_DAILY_PICKS_SCHEDULE") || "0 4 * * *";

const TIME_BUDGET_MS = () => {
  const raw = Number(env("CRON_DAILY_PICKS_TIME_BUDGET_MS"));
  return Number.isFinite(raw) && raw > 0 ? raw : 240_000; // stop starting new work after 4 minutes
};

/** Optional allow-list of league slugs (comma-separated) — defaults to ALL. */
const LEAGUE_ALLOWLIST = () =>
  env("CRON_DAILY_PICKS_LEAGUES")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** When true (default), pre-kickoff A/B/C/D snapshots are written for later settlement. */
const VERIFY_FINISHED = () => env("CRON_DAILY_PICKS_VERIFY_FINISHED").toLowerCase() !== "false";

// ─── Shared types & lookups (reused by /api/cron/settle and /api/backfill/performance) ──

export type FixtureSource = "ESPN" | "SportScore" | "OpenLigaDB" | "TheSportsDB" | "ApiFootball";

export interface AggregatedFixture {
  fixture: FixtureLite;
  source:  FixtureSource;
}

export interface CompetitionFixtures {
  leagueSlug:      string;
  competitionName: string;
  fixtures:        AggregatedFixture[];
}

/** Normalise a name for fuzzy matching (lowercase, punctuation-stripped). */
function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

/** kebab-case slug for leagues without a catalog entry. */
export function kebabSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolve a foreign competition name to a catalog slug. Falls back to a
 * namespaced kebab slug (e.g. "tsdb:english-premier-league") so every
 * competition still gets a stable identity even when the catalog has no entry.
 */
export function resolveLeagueSlug(name: string, namespace: FixtureSource): string {
  const target = norm(name);
  if (!target) return `${namespace.toLowerCase()}:unknown`;
  for (const l of LEAGUES) {
    const candidate = norm(l.name);
    if (candidate === target || candidate.includes(target) || target.includes(candidate)) {
      return canonicalLeagueSlug(l.slug);
    }
  }
  return `${namespace.toLowerCase()}:${kebabSlug(name)}`;
}

/** Human-readable competition name + slug for any slug (catalog or namespaced). */
export function competitionInfo(slug: string | null | undefined, fallbackName?: string | null) {
  const def = slug ? LEAGUE_MAP[slug] : undefined;
  const name = def?.name ?? fallbackName ?? slug ?? "Unknown Competition";
  return { leagueSlug: slug ?? "unknown", competitionName: name };
}

/** Build a FixtureLite from raw parts (used by every non-ESPN normaliser). */
function buildFixture(params: {
  id: string;
  leagueSlug: string;
  leagueName: string;
  date: string;
  state: FixtureLite["state"];
  statusDetail: string;
  homeName: string;
  awayName: string;
  homeScore: string | null;
  awayScore: string | null;
}): FixtureLite {
  return {
    id:           params.id,
    leagueSlug:   params.leagueSlug,
    leagueName:   params.leagueName,
    date:         params.date,
    state:        params.state,
    statusDetail: params.statusDetail,
    venue:        null,
    neutralSite:  false,
    home: {
      id:        "",
      name:      params.homeName,
      shortName: params.homeName,
      abbrev:    params.homeName.slice(0, 3),
      logo:      null,
      color:     null,
      score:     params.homeScore,
      homeAway:  "home",
    },
    away: {
      id:        "",
      name:      params.awayName,
      shortName: params.awayName,
      abbrev:    params.awayName.slice(0, 3),
      logo:      null,
      color:     null,
      score:     params.awayScore,
      homeAway:  "away",
    },
    odds: null,
  };
}

// ─── Provider 1: ESPN (primary) — every competition in the catalog ────────────

export async function fetchEspnFixtures(
  slug: string,
  dates?: string,
): Promise<AggregatedFixture[]> {
  try {
    const fixtures = await fetchScoreboard(slug, dates);
    return fixtures.map((fixture) => ({ fixture, source: "ESPN" as const }));
  } catch {
    return [];
  }
}

// ─── Provider 2: TheSportsDB (all competitions, free tier) ────────────────────

const TSDB_BASE = () => env("THESPORTSDB_BASE") || "https://www.thesportsdb.com";
const TSDB_KEY  = () => env("THESPORTSDB_KEY") || "3"; // free public test key (repo convention)

interface TsdbEvent {
  idEvent?:      string;
  strEvent?:     string;
  strHomeTeam?:  string;
  strAwayTeam?:  string;
  dateEvent?:    string;
  strTime?:      string;
  strStatus?:    string;
  strLeague?:    string;
  idLeague?:     string;
  intHomeScore?: string | null;
  intAwayScore?: string | null;
}

export async function fetchTheSportsDbFixtures(dates: string[]): Promise<AggregatedFixture[]> {
  const out: AggregatedFixture[] = [];
  for (const d of dates) {
    const url = `${TSDB_BASE()}/api/v1/json/${TSDB_KEY()}/eventsday.php?d=${d}&s=Soccer`;
    const data = await resilientJson<{ event?: TsdbEvent[] }>(url, { revalidate: 300, cacheTtlMs: 5 * 60_000 });
    for (const ev of data?.event ?? []) {
      const homeName = ev.strHomeTeam?.trim();
      const awayName = ev.strAwayTeam?.trim();
      if (!homeName || !awayName || !ev.dateEvent) continue;
      const leagueName = ev.strLeague?.trim() || "Unknown Competition";
      const slug = resolveLeagueSlug(leagueName, "TheSportsDB");
      const status = (ev.strStatus ?? "").toLowerCase();
      const state: FixtureLite["state"] =
        status.includes("not started") ? "pre" : status.includes("finished") ? "post" : "in";
      out.push({
        fixture: buildFixture({
          id: `tsdb:${ev.idEvent ?? `${d}-${homeName}-${awayName}`}`,
          leagueSlug: slug,
          leagueName,
          date: `${ev.dateEvent}T${ev.strTime?.trim() || "00:00:00"}Z`,
          state,
          statusDetail: ev.strStatus ?? "",
          homeName,
          awayName,
          homeScore: state === "post" ? ev.intHomeScore ?? null : null,
          awayScore: state === "post" ? ev.intAwayScore ?? null : null,
        }),
        source: "TheSportsDB",
      });
    }
  }
  return out;
}

// ─── Provider 3: OpenLigaDB (German leagues — bl1/bl2/bl3) ────────────────────

const OPENLIGADB_BASE = () => env("OPENLIGADB_BASE") || "https://api.openligadb.de";

const OPENLIGADB_LEAGUES: Array<{ shortcut: string; slug: string; name: string }> = [
  { shortcut: "bl1", slug: "ger.1", name: "Bundesliga" },
  { shortcut: "bl2", slug: "ger.2", name: "2. Bundesliga" },
  { shortcut: "bl3", slug: "ger.3", name: "3. Liga" },
];

interface OlDbMatch {
  matchID?:       number;
  matchDateTime?: string;
  team1?:         { teamName?: string };
  team2?:         { teamName?: string };
  matchResults?:  Array<{ resultTypeID?: number; pointsTeam1?: number; pointsTeam2?: number }>;
  matchIsFinished?: boolean;
}

export async function fetchOpenLigaDbFixtures(from: Date, to: Date): Promise<AggregatedFixture[]> {
  const season = String(from.getUTCFullYear());
  const out: AggregatedFixture[] = [];
  const fromMs = from.getTime() - 12 * 3600_000;
  const toMs   = to.getTime() + 36 * 3600_000;

  for (const lg of OPENLIGADB_LEAGUES) {
    const data = await resilientJson<OlDbMatch[]>(
      `${OPENLIGADB_BASE()}/getmatchdata/${lg.shortcut}/${season}`,
      { revalidate: 600, cacheTtlMs: 10 * 60_000 },
    );
    for (const m of data ?? []) {
      const homeName = m.team1?.teamName?.trim();
      const awayName = m.team2?.teamName?.trim();
      if (!homeName || !awayName || !m.matchDateTime) continue;
      const when = new Date(m.matchDateTime).getTime();
      if (!Number.isFinite(when) || when < fromMs || when > toMs) continue;
      const finalResult = (m.matchResults ?? []).find((r) => r.resultTypeID === 2);
      const finished = m.matchIsFinished === true || finalResult != null;
      out.push({
        fixture: buildFixture({
          id: `oligadb:${m.matchID ?? `${when}-${homeName}`}`,
          leagueSlug: lg.slug,
          leagueName: lg.name,
          date: m.matchDateTime,
          state: finished ? "post" : "pre",
          statusDetail: finished ? "Match Finished" : "Not Started",
          homeName,
          awayName,
          homeScore: finished && typeof finalResult?.pointsTeam1 === "number" ? String(finalResult.pointsTeam1) : null,
          awayScore: finished && typeof finalResult?.pointsTeam2 === "number" ? String(finalResult.pointsTeam2) : null,
        }),
        source: "OpenLigaDB",
      });
    }
  }
  return out;
}

// ─── Provider 4: SportScore (no API key — smaller-league fallback) ────────────

const SPORTSCORE_BASE = () => env("SPORTSCORE_BASE") || "https://sportscore.com";

export async function fetchSportScoreFixtures(): Promise<AggregatedFixture[]> {
  const url = `${SPORTSCORE_BASE()}/api/widget/matches/?sport=football&limit=50`;
  const root = await resilientJson<unknown>(url, { revalidate: 300, cacheTtlMs: 5 * 60_000 });
  const out: AggregatedFixture[] = [];

  const asRecord = (v: unknown): Record<string, unknown> | null =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

  // The widget payload varies; defensively walk for match-like records.
  const visited = new Set<unknown>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        const rec = asRecord(item);
        if (!rec) continue;
        const home = str(rec.home ?? rec.home_name ?? rec.homeName ?? rec.team_home);
        const away = str(rec.away ?? rec.away_name ?? rec.awayName ?? rec.team_away);
        if (home && away) {
          const time = str(rec.time ?? rec.date ?? rec.kickoff ?? rec.match_time);
          const status = (str(rec.status) ?? "").toLowerCase();
          const hs = rec.home_score ?? rec.homeScore;
          const as = rec.away_score ?? rec.awayScore;
          const finished = status.includes("finish") || (hs !== null && hs !== undefined && hs !== "");
          const competition = str(rec.competition ?? rec.league ?? rec.tournament) ?? "Unknown Competition";
          out.push({
            fixture: buildFixture({
              id: `sportscore:${str(rec.slug) ?? `${home}-${away}-${time ?? ""}`}`,
              leagueSlug: resolveLeagueSlug(competition, "SportScore"),
              leagueName: competition,
              date: time && /^\d{4}-\d{2}-\d{2}T/.test(time) ? time : new Date().toISOString(),
              state: finished ? "post" : status.includes("live") || status.includes("in progress") ? "in" : "pre",
              statusDetail: str(rec.status) ?? "",
              homeName: home,
              awayName: away,
              homeScore: finished && hs !== null && hs !== undefined && hs !== "" ? String(hs) : null,
              awayScore: finished && as !== null && as !== undefined && as !== "" ? String(as) : null,
            }),
            source: "SportScore",
          });
        }
        if (!visited.has(rec)) {
          visited.add(rec);
          for (const v of Object.values(rec)) if (typeof v === "object" && v !== null) walk(v);
        }
      }
      return;
    }
    const rec = asRecord(node);
    if (rec && !visited.has(rec)) {
      visited.add(rec);
      for (const v of Object.values(rec)) if (typeof v === "object" && v !== null) walk(v);
    }
  };
  walk(root);
  return out;
}

// ─── Provider 5: API-Football (free tier — requires key) ──────────────────────

const APIF_BASE = () => env("API_FOOTBALL_BASE") || "https://api-football-v1.p.rapidapi.com/v3";
const APIF_KEY  = () => env("RAPIDAPI_KEY") || env("API_FOOTBALL_KEY") || env("FOOTBALL_API_KEY");
const APIF_HEADERS = () => {
  let host = "api-football-v1.p.rapidapi.com";
  try { host = new URL(APIF_BASE()).host; } catch { /* retain standard RapidAPI host */ }
  return { "x-rapidapi-key": APIF_KEY(), "x-rapidapi-host": host };
};

/** API-Football league id → catalog slug (free tier coverage map). */
const APIF_LEAGUE_IDS: Record<number, string> = {
  2: "uefa.champions", 3: "uefa.europa", 4: "uefa.euro", 9: "uefa.nations",
  39: "eng.1", 40: "eng.2", 41: "eng.3", 45: "eng.fa",
  140: "esp.1", 141: "esp.2",
  78: "ger.1", 79: "ger.2", 81: "ger.dfb_pokal",
  135: "ita.1", 136: "ita.2", 137: "ita.coppa_italia",
  61: "fra.1", 62: "fra.2", 65: "fra.coupe_de_france",
  88: "ned.1", 94: "por.1", 144: "bel.1", 203: "tur.1",
  71: "bra.1", 72: "bra.2", 128: "arg.1", 262: "mex.1", 253: "usa.1",
  98: "jpn.1", 292: "kor.1", 169: "chn.1", 323: "ind.1", 307: "ksa.1",
  33: "aus.1", 1: "fifa.world", 5: "fifa.friendly",
};

interface ApiFFixture {
  fixture: { id: number; date: string; status?: { short?: string; long?: string } };
  teams:   { home: { name: string } | null; away: { name: string } | null };
  league:  { id: number; name: string };
  goals?:  { home: number | null; away: number | null };
}

export async function fetchApiFootballFixtures(dates: string[]): Promise<AggregatedFixture[]> {
  if (!APIF_KEY()) return [];
  const out: AggregatedFixture[] = [];
  for (const d of dates) {
    const data = await resilientJson<{ response?: ApiFFixture[] }>(
      `${APIF_BASE()}/fixtures?date=${d}`,
      { headers: APIF_HEADERS(), revalidate: 300, cacheTtlMs: 5 * 60_000 },
    );
    for (const f of data?.response ?? []) {
      const homeName = f.teams?.home?.name?.trim();
      const awayName = f.teams?.away?.name?.trim();
      if (!homeName || !awayName) continue;
      const leagueName = f.league?.name?.trim() || "Unknown Competition";
      const slug = APIF_LEAGUE_IDS[f.league?.id] ?? resolveLeagueSlug(leagueName, "ApiFootball");
      const short = f.fixture?.status?.short ?? "";
      const state: FixtureLite["state"] =
        short === "FT" || short === "AET" || short === "PEN" ? "post"
        : short === "NS" || short === "TBD" || short === "" ? "pre"
        : "in";
      out.push({
        fixture: buildFixture({
          id: `apif:${f.fixture?.id}`,
          leagueSlug: slug,
          leagueName,
          date: f.fixture?.date ?? `${d}T00:00:00Z`,
          state,
          statusDetail: f.fixture?.status?.long ?? short,
          homeName,
          awayName,
          homeScore: state === "post" && f.goals?.home != null ? String(f.goals.home) : null,
          awayScore: state === "post" && f.goals?.away != null ? String(f.goals.away) : null,
        }),
        source: "ApiFootball",
      });
    }
  }
  return out;
}

// ─── Aggregation: live fixture-feed catalogue → per-competition lists ─────────

/**
 * Fetch fixtures for every competition from the shared fixture feed
 * (live data-source catalogue + fallbacks). Deduplicated across providers
 * and grouped by league slug. Does not walk a hardcoded league list.
 */
export async function aggregateAllCompetitions(opts?: {
  leagueSlugs?: string[];
  dates?: string[];
  now?: Date;
  days?: number;
}): Promise<CompetitionFixtures[]> {
  const days = opts?.days ?? (opts?.dates?.length ? opts.dates.length : 14);
  const allow = opts?.leagueSlugs?.length
    ? opts.leagueSlugs.map(canonicalLeagueSlug)
    : undefined;

  const url = new URL("http://gigi.local/api/fixtures");
  url.searchParams.set("days", String(days));
  url.searchParams.set("stats", "0");
  const res = await fixturesGET(new Request(url));
  const payload = (await res.json()) as {
    fixtures?: Array<FixtureLite & { leagueSlug: string; leagueName: string }>;
  };

  const allowSet = allow ? new Set(allow) : null;
  const groups = new Map<string, CompetitionFixtures>();
  const sourceOf = (id: string): FixtureSource =>
    id.startsWith("tsdb:")
      ? "TheSportsDB"
      : id.startsWith("oligadb:")
        ? "OpenLigaDB"
        : id.startsWith("sportscore:")
          ? "SportScore"
          : id.startsWith("apif:")
            ? "ApiFootball"
            : "ESPN";

  for (const fx of payload.fixtures ?? []) {
    const slug = canonicalLeagueSlug(fx.leagueSlug);
    if (allowSet && !allowSet.has(slug)) continue;
    let group = groups.get(slug);
    if (!group) {
      group = {
        leagueSlug: slug,
        competitionName: fx.leagueName || LEAGUE_MAP[slug]?.name || slug,
        fixtures: [],
      };
      groups.set(slug, group);
    }
    group.fixtures.push({ fixture: fx, source: sourceOf(fx.id) });
  }

  return [...groups.values()]
    .filter((g) => g.fixtures.length > 0)
    .sort((a, b) => {
      const ta = LEAGUE_MAP[a.leagueSlug]?.tier ?? 9;
      const tb = LEAGUE_MAP[b.leagueSlug]?.tier ?? 9;
      if (ta !== tb) return ta - tb;
      return a.competitionName.localeCompare(b.competitionName);
    });
}

// ─── Boxscore (ESPN events only — stat markets need it) ───────────────────────

interface EspnStatEntry { name: string; displayValue: string }
interface EspnBoxscoreResponse {
  header?: { competitions?: Array<{
    status?: { type?: { state?: string } };
    competitors?: Array<{ homeAway?: string; score?: string | number }>;
  }> };
  boxscore?: { teams?: Array<{ statistics?: EspnStatEntry[] }> };
}

export async function fetchEspnBoxscore(slug: string, eventId: string): Promise<Record<string, number> | null> {
  if (!slug || slug.includes(":")) return null; // non-ESPN events have no boxscore endpoint
  const data = await resilientJson<EspnBoxscoreResponse>(
    `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${eventId}`,
    { revalidate: 600 },
  );
  const teams = data?.boxscore?.teams;
  if (!teams || teams.length < 2) return null;
  const parse = (stats: EspnStatEntry[]) => {
    const m: Record<string, number> = {};
    for (const s of stats) {
      const value = Number.parseFloat(s.displayValue);
      if (Number.isFinite(value) && value >= 0) m[s.name] = value;
    }
    return m;
  };
  const h = parse(teams[0]?.statistics ?? []);
  const a = parse(teams[1]?.statistics ?? []);
  const fields: Array<[string, number | undefined]> = [
    ["homeShots", h.totalShots], ["awayShots", a.totalShots],
    ["homeSot", h.shotsOnTarget], ["awaySot", a.shotsOnTarget],
    ["homeCorners", h.wonCorners], ["awayCorners", a.wonCorners],
    ["homeCards", h.yellowCards], ["awayCards", a.yellowCards],
    ["homeOffsides", h.offsides], ["awayOffsides", a.offsides],
    ["homeSaves", h.saves], ["awaySaves", a.saves],
    ["homeInterceptions", h.interceptions], ["awayInterceptions", a.interceptions],
    ["homeFouls", h.foulsCommitted], ["awayFouls", a.foulsCommitted],
    ["homeRedCards", h.redCards], ["awayRedCards", a.redCards],
  ];
  const boxscore: Record<string, number> = {};
  for (const [key, value] of fields) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) boxscore[key] = value;
  }
  return Object.keys(boxscore).length > 0 ? boxscore : null;
}

// ─── Result resolution helpers (shared with settle + backfill) ────────────────

/** MatchResult from a finished FixtureLite (any source). */
function parseFinishedScore(value: string | number | null | undefined): number | null {
  return parseNonNegativeIntegerScore(value);
}

export function resultFromFixture(fx: FixtureLite): MatchResult | null {
  if (fx.state !== "post") return null;
  const hs = parseFinishedScore(fx.home.score);
  const as = parseFinishedScore(fx.away.score);
  if (hs === null || as === null) return null;
  return {
    eventId:    fx.id,
    leagueSlug: fx.leagueSlug,
    date:       fx.date.slice(0, 10),
    homeName:   fx.home.name,
    awayName:   fx.away.name,
    homeScore:  hs,
    awayScore:  as,
    resultSource: "fixture-feed",
  };
}

/**
 * Multi-source result lookup for a tracked row (used by the settle route).
 * Tries ESPN summary first, then TheSportsDB / OpenLigaDB / API-Football by
 * team names + date. Returns null while a match has no final result anywhere.
 */
export async function lookupMultiSourceResult(params: {
  eventId?: string | null;
  leagueSlug?: string | null;
  matchLabel?: string | null;
  matchDate?: string | null;
}): Promise<MatchResult | null> {
  const home = params.matchLabel?.split(" vs ")[0]?.trim() ?? "";
  const away = params.matchLabel?.split(" vs ")[1]?.trim() ?? "";
  const day = params.matchDate?.slice(0, 10) ?? "";

  // 1) ESPN summary — the authoritative path for ESPN events.
  if (params.eventId && params.leagueSlug && !params.eventId.includes(":")) {
    const data = await resilientJson<EspnBoxscoreResponse>(
      `https://site.api.espn.com/apis/site/v2/sports/soccer/${params.leagueSlug}/summary?event=${params.eventId}`,
      { revalidate: 600 },
    );
    const comp = data?.header?.competitions?.[0];
    if (comp?.status?.type?.state === "post") {
      const competitors = comp.competitors ?? [];
      const h = competitors.find((c) => c.homeAway === "home");
      const a = competitors.find((c) => c.homeAway === "away");
      const homeScore = parseFinishedScore(h?.score);
      const awayScore = parseFinishedScore(a?.score);
      if (homeScore === null || awayScore === null) return null;
      return {
        eventId:    params.eventId,
        leagueSlug: params.leagueSlug,
        date:       day,
        homeName:   home,
        awayName:   away,
        homeScore,
        awayScore,
        resultSource: "espn-summary",
      };
    }
  }

  // 2) Provider fallbacks (fixture lists filtered to the tracked date + teams).
  if (day && home && away) {
    const [tsdb, oligadb, apif] = await Promise.all([
      fetchTheSportsDbFixtures([day]),
      fetchOpenLigaDbFixtures(new Date(day), new Date(day)),
      fetchApiFootballFixtures([day]),
    ]);
    const targets = [
      ...tsdb.map((entry) => ({ fixture: entry.fixture, source: "thesportsdb" })),
      ...oligadb.map((entry) => ({ fixture: entry.fixture, source: "openligadb" })),
      ...apif.map((entry) => ({ fixture: entry.fixture, source: "api-football" })),
    ];
    const match = targets.find(({ fixture }) => {
      const hn = norm(fixture.home.name);
      const an = norm(fixture.away.name);
      const th = norm(home);
      const ta = norm(away);
      return (
        (hn.includes(th) || th.includes(hn) || hn === th) &&
        (an.includes(ta) || ta.includes(an) || an === ta)
      );
    });
    if (match) {
      const result = resultFromFixture(match.fixture);
      return result ? { ...result, resultSource: match.source } : null;
    }
  }
  return null;
}

// ─── Persistence helpers (shared with settle + backfill) ──────────────────────

export function buildTop10Detail(pred: OracleResult) {
  return pred.top10.filter((market) => !isDoubleChanceMarket(market)).slice(0, 10).map((m) => {
    return {
      name:      m.name,
      selection: m.selection,
      hitRate:   m.hitRate,
      outcome:   m.outcome ?? "PENDING",
      family:    m.family,
      reason:    m.reason,
      odds:      null,
      fairOdds:  m.fairOdds ?? null,
      bookOdds:  null,
      oddsSource: null,
      bookProvider: null,
      ev:        null,
      // Per-pick ranking-factor breakdown (factor label → 0..1 contribution)
      // so the performance dashboard's factor analysis uses REAL weights
      // instead of derived market-family buckets. Absent when the engine
      // never ranked the pick (e.g. registry markets).
      factors:   m.factors ?? null,
    };
  });
}

/**
 * Persist one immutable pre-kickoff ranking snapshot per (eventId, mode).
 * Finished fixtures are deliberately rejected: current match observations
 * cannot reconstruct the inputs that were available before kickoff. The
 * settlement cron later fills outcomes on this original Top-10 snapshot.
 */
export async function savePerformanceLog(
  fx: FixtureLite,
  competitionName: string,
  pred: OracleResult,
  rankingMode: RankingMode = "B",
): Promise<boolean> {
  if (!canCapturePreMatchForecast(fx.state, fx.date)) return false;

  const capture = await captureRankingForecast({
    fixture: {
      state: fx.state,
      eventId: fx.id,
      kickoffAt: fx.date,
      matchLabel: `${fx.home.name} vs ${fx.away.name}`,
      homeTeam: fx.home.name,
      awayTeam: fx.away.name,
      league: competitionName,
      leagueSlug: fx.leagueSlug,
      competitionName,
      matchDate: fx.date.slice(0, 10),
    },
    rankingMode,
    prediction: pred,
  });
  return capture.captured;
}

/**
 * Log value bets only from a pre-kickoff prediction. Outcomes are left pending
 * until the settlement pass; completed fixtures cannot create retrospective
 * bets. One row per (eventId, market, selection, rankingMode).
 */
export async function saveValueBets(
  fx: FixtureLite,
  competitionName: string,
  pred: OracleResult,
  odds: BookmakerOdds | null,
  rankingMode: RankingMode = "B",
  bettingEvidenceQualified = false,
): Promise<number> {
  if (!canCapturePreMatchForecast(fx.state, fx.date) || !bettingEvidenceQualified || !odds) return 0;
  const valueBets = findValueBets(pred.markets, odds, fx.home.name, fx.away.name)
    .filter((v) => !isDoubleChanceMarket(v.market) && v.valueEdge > 0.02 && v.bookDecimalOdds > 1.01);
  const result = resultFromFixture(fx);
  let saved = 0;

  for (const vb of valueBets.slice(0, 5)) {
    const exists = await db
      .select({ id: valueBetLog.id })
      .from(valueBetLog)
      .where(and(
        eq(valueBetLog.eventId, fx.id),
        eq(valueBetLog.marketName, vb.market.name),
        eq(valueBetLog.selection, vb.market.selection),
        eq(valueBetLog.rankingMode, rankingMode),
        eq(valueBetLog.isPreMatch, true),
      ))
      .limit(1);
    if (exists[0]) continue;

    const stake = 10;
    const outcome = result
      ? evaluateLeg({ marketName: vb.market.name, selection: vb.market.selection }, result)
      : "pending";
    const actualReturn =
      outcome === "won" ? stake * vb.bookDecimalOdds : outcome === "void" ? stake : null;

    const inserted = await db.insert(valueBetLog).values({
      eventId:         fx.id,
      leagueSlug:      fx.leagueSlug,
      competitionName,
      match:           `${fx.home.name} vs ${fx.away.name}`,
      matchDate:       fx.date.slice(0, 10),
      marketName:      vb.market.name,
      selection:       vb.market.selection,
      oracleProb:      vb.oracleProbability,
      bookOdds:        vb.bookDecimalOdds,
      bookProvider:    vb.provider,
      valueEdge:       vb.valueEdge,
      kellyStake:      vb.kellyStake,
      stake,
      potentialReturn: stake * vb.bookDecimalOdds,
      outcome,
      actualReturn,
      pnl:             actualReturn !== null ? actualReturn - stake : null,
      lowConfidence:   pred.lowConfidence ?? false,
      rankingMode,
      isPreMatch:      true,
    }).onConflictDoNothing().returning({ id: valueBetLog.id });
    // The verified partial unique index is the atomic idempotency guard.
    // A concurrent writer may win after the read above.
    // Count only rows PostgreSQL confirms were inserted.
    if (inserted[0]) saved += 1;
  }
  return saved;
}

/** Track an upcoming match's picks in daily_picks (idempotent per event). */
export async function saveDailyPickRow(
  fx: FixtureLite,
  competitionName: string,
  pred: OracleResult,
): Promise<boolean> {
  const existing = await db
    .select({ id: dailyPicks.id })
    .from(dailyPicks)
    .where(eq(dailyPicks.eventId, fx.id))
    .limit(1);
  if (existing[0]) return false;

  const picks = pred.top10.filter((market) => !isDoubleChanceMarket(market)).slice(0, 10).map((m) => ({
    name:      m.name,
    selection: m.selection,
    hitRate:   m.hitRate,
    outcome:   "PENDING",
    family:    m.family,
  }));

  await db.insert(dailyPicks).values({
    pickDate:   new Date().toISOString().slice(0, 10),
    match:      `${fx.home.name} vs ${fx.away.name}`,
    league:     competitionName,
    leagueSlug: fx.leagueSlug,
    eventId:    fx.id,
    picks,
    hits:    0,
    misses:  0,
    pending: picks.length,
    status:  picks.length === 0 ? "settled" : "pending",
  });
  return true;
}

/** Build BookmakerOdds from a fixture's own direct odds payload. */
export function oddsFromFixture(fx: FixtureLite): BookmakerOdds | null {
  const o = fx.odds;
  if (!o) return null;
  const hasAmericanPrice = [o.homeML, o.drawML, o.awayML, o.overOdds, o.underOdds]
    .some((value) => typeof value === "number" && Number.isFinite(value) && value !== 0);
  const hasDirectDoubleChancePrice = Object.values(o.doubleChance ?? {})
    .some((value) => typeof value === "number" && Number.isFinite(value) && value > 1);
  if (!hasAmericanPrice && !hasDirectDoubleChancePrice) return null;
  return {
    provider:   o.provider ?? "",
    homeML:     o.homeML ?? undefined,
    drawML:     o.drawML ?? undefined,
    awayML:     o.awayML ?? undefined,
    overUnder:  o.overUnder ?? undefined,
    overOdds:   o.overOdds ?? undefined,
    underOdds:  o.underOdds ?? undefined,
    doubleChance: o.doubleChance,
    doubleChanceProvider: o.doubleChanceProvider,
  };
}

/**
 * Auto-save a daily value slip for a competition (idempotent per day+competition).
 * `rankingMode` is stamped on the row AND embedded in each leg's JSON so the
 * ranking-mode dashboard can attribute the slip even on deployments where the
 * saved_slips.ranking_mode column is still absent.
 */
export async function saveAutoSlip(
  competitionName: string,
  leagueSlug: string,
  legs: Array<{
    fixtureId: string;
    matchLabel: string;
    marketName: string;
    selection: string;
    odds: number;
    prob: number;
    bookProvider: string;
  }>,
  rankingMode: RankingMode = "B",
): Promise<boolean> {
  if (
    legs.length < 3 ||
    commonBookmakerName(legs.map((leg) => leg.bookProvider)) === null ||
    legs.some((leg) =>
      !Number.isFinite(leg.odds) || leg.odds <= 1 ||
      !Number.isFinite(leg.prob) || leg.prob <= 0 || leg.prob > 1,
    )
  ) return false;
  const combinedOdds = legs.reduce((acc, leg) => acc * leg.odds, 1);
  const combinedProb = legs.reduce((acc, leg) => acc * leg.prob, 1);
  if (!Number.isFinite(combinedOdds) || !Number.isFinite(combinedProb) || combinedProb <= 0) return false;

  const today = new Date().toISOString().slice(0, 10);
  const name = `Auto ${today} · ${competitionName}`;
  const trackingKey = `daily-value:${today}:${leagueSlug}:${rankingMode}`;
  const inserted = await db.insert(savedSlips).values({
    name,
    trackingKey,
    isPreMatch: true,
    slipType:        "value",
    leagueSlug,
    competitionName,
    picks:           legs.map((l) => ({
      fixtureId: l.fixtureId,
      leagueSlug,
      matchLabel: l.matchLabel,
      marketName:  l.marketName,
      selection:   l.selection,
      odds:        l.odds,
      bookOdds:    l.odds,
      oddsSource:  "book",
      bookProvider: l.bookProvider.trim(),
      rankingMode,
    })),
    combinedOdds,
    combinedProb,
    stake:           10,
    status:          "pending",
    rankingMode,
  }).onConflictDoNothing().returning({ id: savedSlips.id });
  return Boolean(inserted[0]);
}

// ─── Canonical stats pre-fetch (Part 5) ───────────────────────────────────────
//
// Before a match's picks are persisted, its canonical stats are pulled into the
// aggregator's shared cache so the settlement engine finds them instantly when
// the match finishes. Fail-soft: a null result (no source has stats yet, e.g.
// pre-kickoff) simply means settlement will re-fetch later.

/** Build a MatchStatsQuery for a fixture (any source / namespace). */
function statsQueryForFixture(fx: FixtureLite) {
  return {
    leagueSlug: fx.leagueSlug,
    eventId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    date: fx.date,
    // Upcoming picks have no match statistics yet — sources use historical
    // team stats for them; settlement re-fetches post-match real stats.
    state: fx.state,
  };
}

async function prefetchStats(fx: FixtureLite): Promise<CanonicalMatchStats | null> {
  return fetchOracleStats(statsQueryForFixture(fx))
    .then((result) => result.stats)
    .catch(() => null);
}

/**
 * Map canonical stats onto the ESPN-boxscore key space consumed by
 * evaluateFinishedMatch. Only PRESENT fields are emitted — a null stat is
 * omitted (never coerced to 0), so the evaluator keeps the market PENDING
 * rather than fabricating a value.
 */
export function statsToBoxscore(stats: CanonicalMatchStats | null): Record<string, number> | null {
  if (!stats) return null;
  const out: Record<string, number> = {};
  const add = (key: string, value: number | null) => {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = value;
  };
  const team = (s: TeamStats, prefix: "home" | "away") => {
    add(`${prefix}Shots`, s.shots);
    add(`${prefix}Sot`, s.shotsOnTarget);
    add(`${prefix}Corners`, s.corners);
    add(`${prefix}Cards`, s.yellowCards);
    add(`${prefix}Fouls`, s.fouls);
    add(`${prefix}Offsides`, s.offsides);
    add(`${prefix}Saves`, s.saves);
    add(`${prefix}Interceptions`, s.interceptions);
    add(`${prefix}RedCards`, s.redCards);
  };
  team(stats.home, "home");
  team(stats.away, "away");
  return Object.keys(out).length > 0 ? out : null;
}

// ─── Per-competition processing ───────────────────────────────────────────────

interface ProcessOutcome {
  matches: number;
  performanceSnapshots: number;
  tracked: number;
  valueBets: number;
  skipped: number;
  lowConfidence: number;
  evidenceRejectedMatches: number;
  errors: string[];
}

/** Run the engine across one competition's fixtures and persist everything. */
export async function processCompetition(
  comp: CompetitionFixtures,
  deadline: number,
  opts?: { verifyFinished?: boolean },
): Promise<ProcessOutcome> {
  const out: ProcessOutcome = {
    matches: 0,
    performanceSnapshots: 0,
    tracked: 0,
    valueBets: 0,
    skipped: 0,
    lowConfidence: 0,
    evidenceRejectedMatches: 0,
    errors: [],
  };
  const verifyFinished = opts?.verifyFinished ?? VERIFY_FINISHED();

  // Auto-slip leg accumulator (high-confidence value legs only).
  const slipLegs: Array<{
    fixtureId: string; matchLabel: string; marketName: string;
    selection: string; odds: number; prob: number; bookProvider: string;
  }> = [];

  for (const { fixture: fx } of comp.fixtures) {
    if (Date.now() > deadline) break;
    out.matches++;
    try {
      // One external-data fetch and one ranking pass per mode. Only pre-match
      // fixtures may create performance snapshots; post-match runs are not
      // retroactively presented as forecasts.
      const preds = await runOracleAllModesWithStandings(fx);
      if (preds.size === 0) { out.skipped++; continue; } // unplayable — integrity over volume

      // Mode B is the canonical run for slip legs + daily picks (single
      // mode-agnostic products keep their historical single-mode semantics).
      const canonical = preds.get("B") ?? preds.values().next().value!;
      const lowConfidence = canonical.lowConfidence ?? false;
      if (lowConfidence) out.lowConfidence++;

      const finished = fx.state === "post" &&
        parseNonNegativeIntegerScore(fx.home.score) !== null &&
        parseNonNegativeIntegerScore(fx.away.score) !== null;

      // Part 5 — warm the shared stats cache before persisting anything, so the
      // settlement engine can resolve stat markets instantly once the match ends.
      // Exact per-field lineage also decides whether this result may enter
      // betting ledgers; rank-only predictions cannot create betting picks,
      // value bets, or auto-slip legs.
      const canonicalStats = await prefetchStats(fx);
      const bettingEvidence = canonicalStatsAdvancedEvidence(canonicalStats);
      if (!bettingEvidence.qualified) {
        out.evidenceRejectedMatches++;
        console.info(
          `[Cron] ${fx.home.name} vs ${fx.away.name}: betting outputs withheld; ` +
          `advanced evidence missing ${bettingEvidence.missing.join(", ") || "field attribution"}.`,
        );
      }

      // Record the ranking before kickoff, not after the match has supplied
      // outcome-only or in-play observations. The settlement cron later updates
      // these immutable Top-10 picks with results.
      if (verifyFinished && canCapturePreMatchForecast(fx.state, fx.date)) {
        for (const [mode, pred] of preds) {
          if (await savePerformanceLog(fx, comp.competitionName, pred, mode)) {
            out.performanceSnapshots++;
          }
        }
      }

      if (!finished && fx.state !== "post" && bettingEvidence.qualified) {
        // Upcoming/live match — daily picks remain a separate tracked product.
        if (await saveDailyPickRow(fx, comp.competitionName, canonical)) out.tracked++;
      }

      // Value bets are captured only from a pre-kickoff prediction; the
      // settlement worker records the result after the fixture finishes.
      const odds = oddsFromFixture(fx);
      if (canCapturePreMatchForecast(fx.state, fx.date) && bettingEvidence.qualified) {
        for (const [mode, pred] of preds) {
          out.valueBets += await saveValueBets(
            fx,
            comp.competitionName,
            pred,
            odds,
            mode,
            bettingEvidence.qualified,
          );
        }
      }

      // High-confidence pre-match value legs feed the competition's auto slip.
      if (canCapturePreMatchForecast(fx.state, fx.date) && bettingEvidence.qualified && !lowConfidence && odds) {
        const vbs = findValueBets(canonical.markets, odds, fx.home.name, fx.away.name)
          .filter((v) => !isDoubleChanceMarket(v.market) && v.valueEdge > 0.02 && v.bookDecimalOdds > 1.01);
        for (const vb of vbs.slice(0, 2)) {
          slipLegs.push({
            fixtureId:   fx.id,
            matchLabel:  `${fx.home.name} vs ${fx.away.name}`,
            marketName:  vb.market.name,
            selection:   vb.market.selection,
            odds:        vb.bookDecimalOdds,
            prob:        vb.oracleProbability,
            bookProvider: vb.provider,
          });
        }
      }
    } catch (err) {
      out.errors.push(`${fx.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (slipLegs.length >= 3) {
    try {
      // Legs come from the canonical (mode B) run — stamp B explicitly.
      await saveAutoSlip(comp.competitionName, comp.leagueSlug, slipLegs.slice(0, 8), "B");
    } catch {
      // slip saving is best-effort
    }
  }

  return out;
}

// ─── Main sweep ───────────────────────────────────────────────────────────────

export interface DailyPicksSweepSummary {
  ok: boolean;
  schedule: string;
  leaguesProcessed: number;
  leaguesFailed: number;
  matchesProcessed: number;
  performanceSnapshotsLogged: number;
  /** @deprecated use performanceSnapshotsLogged; retained for older cron consumers. */
  verifiedLogged: number;
  matchesTracked: number;
  valueBetsLogged: number;
  lowConfidence: number;
  evidenceRejectedMatches: number;
  skippedUnplayable: number;
  failures: Array<{ leagueSlug: string; competitionName: string; error: string }>;
  ranAt: string;
}

export async function runDailyPicksSweep(): Promise<DailyPicksSweepSummary> {
  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_MS();
  const allowlist = LEAGUE_ALLOWLIST();

  console.log(`[Cron] Daily all-league sweep started (${allowlist.length ? `${allowlist.length} league(s) allow-listed` : "ALL competitions"}, budget ${Math.round(TIME_BUDGET_MS() / 1000)}s, schedule ${CRON_DAILY_PICKS_SCHEDULE()})`);

  const competitions = await aggregateAllCompetitions(
    allowlist.length ? { leagueSlugs: allowlist } : undefined,
  );

  console.log(`[Cron] Aggregated ${competitions.length} competitions from the live fixture-feed catalogue`);

  const summary: DailyPicksSweepSummary = {
    ok: true,
    schedule: CRON_DAILY_PICKS_SCHEDULE(),
    leaguesProcessed: 0,
    leaguesFailed: 0,
    matchesProcessed: 0,
    performanceSnapshotsLogged: 0,
    verifiedLogged: 0,
    matchesTracked: 0,
    valueBetsLogged: 0,
    lowConfidence: 0,
    evidenceRejectedMatches: 0,
    skippedUnplayable: 0,
    failures: [],
    ranAt: new Date().toISOString(),
  };

  for (const comp of competitions) {
    if (Date.now() > deadline) {
      console.log(`[Cron] Time budget reached — processed ${summary.leaguesProcessed}/${competitions.length} competitions this run; the rest continue on the next run.`);
      break;
    }
    console.log(`[Cron] Processing ${comp.competitionName}: ${comp.fixtures.length} matches`);
    try {
      const outcome = await processCompetition(comp, deadline);
      summary.leaguesProcessed++;
      summary.matchesProcessed += outcome.matches;
      summary.performanceSnapshotsLogged += outcome.performanceSnapshots;
      summary.verifiedLogged += outcome.performanceSnapshots; // compatibility alias
      summary.matchesTracked += outcome.tracked;
      summary.valueBetsLogged += outcome.valueBets;
      summary.lowConfidence += outcome.lowConfidence;
      summary.evidenceRejectedMatches += outcome.evidenceRejectedMatches;
      summary.skippedUnplayable += outcome.skipped;
      for (const e of outcome.errors) console.error(`[Cron] ${comp.competitionName} — ${e}`);
      if (outcome.matches > 0 && outcome.errors.length === outcome.matches) {
        summary.leaguesFailed++;
        summary.failures.push({
          leagueSlug: comp.leagueSlug,
          competitionName: comp.competitionName,
          error: `all ${outcome.matches} matches failed`,
        });
      }
    } catch (err) {
      // One league failing must never stop the sweep.
      summary.leaguesFailed++;
      const message = err instanceof Error ? err.message : String(err);
      summary.failures.push({ leagueSlug: comp.leagueSlug, competitionName: comp.competitionName, error: message });
      console.error(`[Cron] SKIPPED ${comp.competitionName}: ${message}`);
    }
  }

  console.log(
    `[Cron] Sweep finished: ${summary.leaguesProcessed} competitions, ${summary.matchesProcessed} matches, ` +
    `${summary.performanceSnapshotsLogged} pre-match ranking snapshots, ${summary.matchesTracked} tracked, ${summary.valueBetsLogged} value bets, ` +
    `${summary.evidenceRejectedMatches} betting-evidence gated, ${summary.lowConfidence} low-confidence flagged, ` +
    `${summary.leaguesFailed} failed`,
  );

  return summary;
}

// ─── Auth guard ───────────────────────────────────────────────────────────────

// ─── Route handlers ───────────────────────────────────────────────────────────
// Auth lives in @/lib/apiAuth: bearer header only, constant-time compare, and
// FAIL CLOSED in production when CRON_SECRET is unset.

export async function GET(req: Request) {
  const denied = requireCronAuth(req);
  if (denied) return denied;
  try {
    return Response.json({ ...(await runDailyPicksSweep()) });
  } catch (err) {
    console.error("[Cron] daily-picks failed:", err);
    return Response.json({ ok: false, error: "Daily picks sweep failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return GET(req);
}
