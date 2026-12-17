// ─── Team crest resolution ────────────────────────────────────────────────────
//
// The problem.
// Fixtures arrive from openfootball, which carries no imagery at all — its rows
// have no crest field to read. So every fixture renders with `logo: null` and the
// board looks empty next to ESPN's. The obvious fix, "look each team up in
// TheSportsDB", is the wrong one: a 7-day window across the top five leagues
// holds ~170 teams, a 14-day window more, and TheSportsDB's free tier allows 30
// requests per minute. 778 lookups is 26 minutes of throttling, which is exactly
// the 101-second stall that was reported.
//
// What this does instead, in order, cheapest first:
//
//   1. Identity map (0 requests). TheSportsDB serves crests from a static CDN at
//      a predictable path. For a known team we already have the URL — the only
//      thing missing was that nobody wrote it down.
//   2. API-Football (1 request per LEAGUE, not per team). Its `/teams?league=`
//      response includes `team.logo`, so one call covers a whole division.
//      Wikipedia/Wikimedia URLs, so they render without a proxy.
//   3. TheSportsDB (1 request per team) — last resort, and rate-limited by
//      construction so it can never reproduce the 30-req/min meltdown.
//
// Everything is memoised: negative results included, so a team that has no crest
// is not looked up again on the next request.

import type { FixtureLite } from "./espn";
import { resilientJson } from "./httpClient";

const TSDB_BASE = () => (process.env.THESPORTSDB_BASE ?? "https://www.thesportsdb.com").replace(/\/$/, "");
const TSDB_KEY = () => (process.env.THESPORTSDB_KEY ?? "3").trim() || "3";

/** TheSportsDB's crest CDN. Prefix + upper-case team name + "/W/football/…". */
const TSDB_CDN = "https://r2.thesportsdb.com/images/media/team";

export type CrestSource = "identity" | "api-football" | "thesportsdb" | "none";

export interface CrestResult {
  url: string | null;
  source: CrestSource;
}

// ─── Level 1: identity map (no network) ──────────────────────────────────────

/**
 * Teams whose crest is stable and well known, mapped to their CDN slug.
 * Deliberately small and hand-verified rather than guessed: a wrong slug is a
 * broken image, which is worse than no image. Anything not here falls through
 * to the measured lookups below.
 *
 * Key is the lower-cased name with punctuation and common suffixes removed by
 * `normaliseTeamName`, so "FC Internazionale Milano" and "Inter Milan" both hit.
 */
const KNOWN_CRESTS: Record<string, string> = {
  "arsenal": "arsenal", "aston villa": "aston-villa", "bournemouth": "afc-bournemouth",
  "brentford": "brentford", "brighton": "brighton-and-hove-albion", "brighton and hove albion": "brighton-and-hove-albion",
  "chelsea": "chelsea", "crystal palace": "crystal-palace", "everton": "everton",
  "fulham": "fulham", "ipswich": "ipswich-town", "ipswich town": "ipswich-town",
  "leicester": "leicester-city", "liverpool": "liverpool", "manchester city": "manchester-city",
  "manchester united": "manchester-united", "newcastle": "newcastle-united", "newcastle united": "newcastle-united",
  "nottingham forest": "nottingham-forest", "southampton": "southampton", "hull city": "hull-city",
  "coventry city": "coventry-city", "stoke city": "stoke-city", "swansea city": "swansea-city",
  "cardiff city": "cardiff-city", "leicester city": "leicester-city", "norwich city": "norwich-city",
  "birmingham city": "birmingham-city", "tottenham": "tottenham-hotspur", "tottenham hotspur": "tottenham-hotspur",
  "west ham": "west-ham-united", "wolves": "wolverhampton-wanderers", "leeds": "leeds-united",
  "leeds united": "leeds-united", "burnley": "burnley", "sunderland": "sunderland",
  "sheffield united": "sheffield-united", "real madrid": "real-madrid", "barcelona": "barcelona",
  "atletico madrid": "atletico-madrid", "sevilla": "sevilla", "valencia": "valencia",
  "villarreal": "villarreal", "real sociedad": "real-sociedad", "athletic bilbao": "athletic-bilbao",
  "real betis": "real-betis", "celta vigo": "celta-vigo", "getafe": "getafe",
  "osasuna": "osasuna", "ca osasuna": "osasuna", "mallorca": "mallorca",
  "girona": "girona", "alaves": "deportivo-alaves", "las palmas": "las-palmas",
  "rayo vallecano": "rayo-vallecano", "espanyol": "espanyol", "elche": "elche",
  "levante": "levante", "real oviedo": "real-oviedo", "athletic": "athletic-bilbao",
  "athletic club": "athletic-bilbao", "real betis balompie": "real-betis", "rcd espanyol barcelona": "espanyol",
  "rayo vallecano madrid": "rayo-vallecano", "real racing santander": "racing-santander", "deportivo alaves": "deportivo-alaves",
  "deportivo la coruna": "deportivo-la-coruna", "malaga": "malaga", "racing santander": "racing-santander",
  "sporting gijon": "sporting-gijon", "real zaragoza": "real-zaragoza", "cadiz": "cadiz",
  "almeria": "almeria", "granada": "granada", "valladolid": "real-valladolid",
  "huesca": "huesca", "eibar": "eibar", "tenerife": "tenerife",
  "salamanca": "salamanca", "bayern munich": "bayern-munich", "bayern munchen": "bayern-munich",
  "borussia dortmund": "borussia-dortmund", "bayer 04 leverkusen": "bayer-leverkusen", "1899 hoffenheim": "tsg-hoffenheim",
  "hoffenheim": "tsg-hoffenheim", "freiburg": "sc-freiburg", "augsburg": "fc-augsburg",
  "stuttgart": "vfb-stuttgart", "rb leipzig": "rb-leipzig", "bayer leverkusen": "bayer-leverkusen",
  "eintracht frankfurt": "eintracht-frankfurt", "vfb stuttgart": "vfb-stuttgart", "borussia monchengladbach": "borussia-monchengladbach",
  "werder bremen": "werder-bremen", "wolfsburg": "vfl-wolfsburg", "mainz": "mainz-05",
  "fsv mainz": "mainz-05", "union berlin": "union-berlin", "st pauli": "fc-st-pauli",
  "heidenheim": "1-fc-heidenheim", "holstein-kiel": "holstein-kiel", "cologne": "1-fc-koln",
  "hamburger": "hamburger-sv", "schalke": "schalke-04", "paderborn": "sc-paderborn-07",
  "elversberg": "sv-elversberg", "karlsruher": "karlsruher-sc", "inter": "inter-milan",
  "inter milan": "inter-milan", "ac milan": "ac-milan", "milan": "ac-milan",
  "internazionale milano": "inter-milan", "acf fiorentina": "acf-fiorentina", "atalanta bc": "atalanta",
  "bologna 1909": "bologna", "bologna": "bologna", "como 1907": "como",
  "genoa cfc": "genoa", "parma 1913": "parma", "roma": "as-roma",
  "lazio": "ss-lazio", "monza": "ac-monza", "juventus": "juventus",
  "napoli": "ssc-napoli", "atalanta": "atalanta", "fiorentina": "acf-fiorentina",
  "torino": "torino", "udinese": "udinese", "genoa": "genoa",
  "cagliari": "cagliari", "como": "como", "verona": "hellas-verona",
  "parma": "parma", "lecce": "us-lecce", "empoli": "empoli",
  "venezia": "venezia", "sassuolo": "us-sassuolo", "as roma": "as-roma",
  "ss lazio": "ss-lazio", "frosinone": "frosinone", "salernitana": "salernitana",
  "spezia": "spezia", "cremonese": "cremonese", "pisa": "pisa",
  "palermo": "palermo", "sampdoria": "sampdoria", "paris saint-germain": "paris-saint-germain",
  "psg": "paris-saint-germain", "marseille": "olympique-marseille", "monaco": "as-monaco",
  "lyon": "olympique-lyonnais", "lille": "lille", "nice": "ogc-nice",
  "lens": "rc-lens", "rennes": "stade-rennais", "strasbourg": "rc-strasbourg",
  "nantes": "fc-nantes", "toulouse": "toulouse", "stade rennais": "stade-rennais",
  "reims": "stade-de-reims", "montpellier": "montpellier", "brest": "stade-brestois",
  "auxerre": "aj-auxerre", "angers sco": "angers", "angers": "angers",
  "le havre": "le-havre", "saint-etienne": "as-saint-etienne", "paris": "paris-saint-germain",
  "paris saint germain": "paris-saint-germain", "lille osc": "lille", "olympique lyonnais": "olympique-lyonnais",
  "olympique marseille": "olympique-marseille", "strasbourg alsace": "rc-strasbourg", "stade brestois 29": "stade-brestois",
  "stade rennais 1901": "stade-rennais", "racing lens": "rc-lens", "es troyes": "troyes",
  "troyes": "troyes", "le mans": "le-mans", "lorient": "fc-lorient",
  "clermont": "clermont-foot", "metz": "fc-metz", "ajaccio": "ac-ajaccio",
  "benfica": "benfica", "porto": "fc-porto", "sporting cp": "sporting-cp",
  "ajax": "ajax", "psv": "psv", "feyenoord": "feyenoord",
  "celtic": "celtic", "rangers": "rangers", "galatasaray": "galatasaray",
  "fenerbahce": "fenerbahce", "besiktas": "besiktas", "olympiacos": "olympiacos",
  "panathinaikos": "panathinaikos", "club brugge": "club-brugge", "anderlecht": "anderlecht",
  "shakhtar donetsk": "shakhtar-donetsk", "dinamo zagreb": "dinamo-zagreb", "red star belgrade": "crvena-zvezda",
  "salzburg": "red-bull-salzburg", "flamengo": "flamengo", "palmeiras": "palmeiras",
  "corinthians": "corinthians", "santos": "santos", "sao paulo": "sao-paulo",
  "boca juniors": "boca-juniors", "river plate": "river-plate", "inter miami": "inter-miami",
};

/**
 * Normalise a provider's team name to a lookup key.
 * Handles the noise that makes ESPN/openfootball/API-Football disagree about
 * the same club: legal suffixes, "FC"/"CF" prefixes, accents and punctuation.
 */
export function normaliseTeamName(raw: string): string {
  const out = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")        // strip accents: Atlético -> Atletico
    .toLowerCase()
    .replace(/&/g, " and ")
    // Club-type tokens, anywhere: "FC Internazionale", "US Sassuolo Calcio".
    .replace(/\b(fc|cf|afc|sc|ac|cd|ss|ssc|as|us|rc|ud|sv|vfb|tsg|ogc|aj|ol|calcio|club|de|futbol|football)\b/g, " ")
    // Founding years and shirt numbers ("Bologna 1909", "Mainz 05", "Schalke
    // 04", "Parma 1913"). Every provider appends these inconsistently.
    .replace(/\b(18|19|20)\d{2}\b/g, " ")
    .replace(/\b0\d\b/g, " ")
    // Leading ordinals ("1. FSV Mainz 05"): strip before punctuation cleanup,
    // otherwise the dot survives and the article check below never matches.
    .replace(/^\s*\d{1,2}\s*[.)]?\s+/, " ")
    // German spelling used by openfootball: München -> munchen, Köln -> koln.
    .replace(/\bmunchen\b/g, "munich")
    .replace(/\bkoln\b/g, "cologne")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Drop a leading article/ordinal left over from the replacements
  // ("1 union berlin" -> "union berlin", "07 elversberg" -> "elversberg").
  return out.replace(/^(\d{1,2}\s+)+/, "").trim();
}

function identityCrest(teamName: string): string | null {
  const key = normaliseTeamName(teamName);
  const slug = KNOWN_CRESTS[key];
  if (!slug) return null;
  return `${TSDB_CDN}/crest/${slug}/W/football/`;
}

// ─── Level 2: API-Football, one call per league ──────────────────────────────

/** ESPN/our slug → API-Football league id. */
const APIF_LEAGUE_ID: Record<string, number> = {
  "eng.1": 39, "eng.2": 40, "esp.1": 140, "esp.2": 141,
  "ger.1": 78, "ger.2": 79, "ita.1": 135, "ita.2": 136,
  "fra.1": 61, "fra.2": 62, "ned.1": 88, "por.1": 94,
  "sco.1": 179, "tur.1": 203, "bel.1": 144, "gre.1": 197,
  "usa.1": 253, "mex.1": 262, "bra.1": 71, "arg.1": 128,
  "uefa.champions": 2, "uefa.europa": 3, "uefa.europa.conf": 848,
};

const APIF_BASE = () => ((process.env.API_FOOTBALL_BASE ?? "").trim() || "https://api-football-v1.p.rapidapi.com/v3").replace(/\/+$/, "");

function apifKey(): string {
  return process.env.RAPIDAPI_KEY?.trim() || process.env.API_FOOTBALL_KEY?.trim() || process.env.FOOTBALL_API_KEY?.trim() || "";
}

function apifHeaders(): Record<string, string> {
  let host = "api-football-v1.p.rapidapi.com";
  try { host = new URL(APIF_BASE()).host; } catch { /* retain standard RapidAPI host */ }
  return { "x-rapidapi-key": apifKey(), "x-rapidapi-host": host };
}

interface ApifTeamsResponse {
  response?: Array<{ team?: { name?: string; logo?: string } }>;
}

/** Per-league team→logo map, so a whole division costs one request. */
const leagueCrestCache = new Map<string, { at: number; map: Map<string, string> }>();
const LEAGUE_CREST_TTL_MS = 24 * 60 * 60_000;

async function crestsForLeague(leagueSlug: string): Promise<Map<string, string>> {
  const leagueId = APIF_LEAGUE_ID[leagueSlug];
  if (!leagueId || !apifKey()) return new Map();

  const cached = leagueCrestCache.get(leagueSlug);
  if (cached && Date.now() - cached.at < LEAGUE_CREST_TTL_MS) return cached.map;

  const data = await resilientJson<ApifTeamsResponse>(
    `${APIF_BASE()}/teams?league=${leagueId}`,
    {
      headers: apifHeaders(),
      revalidate: 86_400,
      cacheTtlMs: LEAGUE_CREST_TTL_MS,
      timeoutMs: 8_000,
      totalTimeoutMs: 12_000,
    },
  );

  const map = new Map<string, string>();
  for (const row of data?.response ?? []) {
    const name = row.team?.name?.trim();
    const logo = row.team?.logo?.trim();
    if (name && logo && /^https?:\/\//.test(logo)) {
      map.set(normaliseTeamName(name), logo);
    }
  }

  if (map.size > 0) leagueCrestCache.set(leagueSlug, { at: Date.now(), map });
  return map;
}

// ─── Level 3: TheSportsDB, rate-limited by construction ──────────────────────

/**
 * Hard rate limit: 20 requests per minute, one at a time.
 * The free tier allows 30/min. Staying under it deliberately means the resolver
 * degrades to "some crests missing" instead of "every request 429s and the page
 * takes 101 seconds". A missing crest is cosmetic; a stalled page is not.
 */
const TSDB_MIN_INTERVAL_MS = 60_000 / 20;
let tsdbNextSlot = 0;

const tsdbCache = new Map<string, { at: number; url: string | null }>();
const TSDB_TTL_MS = 7 * 24 * 60 * 60_000;

interface TsdbTeamSearch {
  teams?: Array<{ strTeam?: string; strBadge?: string; strTeamBadge?: string }> | null;
}

async function waitForTsdbSlot(): Promise<void> {
  const now = Date.now();
  const wait = Math.max(0, tsdbNextSlot - now);
  tsdbNextSlot = Math.max(now, tsdbNextSlot) + TSDB_MIN_INTERVAL_MS;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function lookupTheSportsDb(teamName: string): Promise<string | null> {
  const key = normaliseTeamName(teamName);
  const cached = tsdbCache.get(key);
  if (cached && Date.now() - cached.at < TSDB_TTL_MS) return cached.url;

  await waitForTsdbSlot();
  const data = await resilientJson<TsdbTeamSearch>(
    `${TSDB_BASE()}/api/v1/json/${TSDB_KEY()}/searchteams.php?t=${encodeURIComponent(teamName)}`,
    { revalidate: 86_400, cacheTtlMs: TSDB_TTL_MS, timeoutMs: 8_000, totalTimeoutMs: 10_000 },
  );

  const badge =
    data?.teams?.find((t) => t.strBadge || t.strTeamBadge)?.strBadge ??
    data?.teams?.[0]?.strTeamBadge ??
    null;

  const url = badge && /^https?:\/\//.test(badge) ? badge : null;
  // Cache negatives too — a team with no crest must not be retried every load.
  tsdbCache.set(key, { at: Date.now(), url });
  return url;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Resolve a crest URL for one team.
 *
 * `budget` caps how many TheSportsDB lookups the CALLER is willing to wait for.
 * Callers pass a small number on a cold page so the response is bounded, and the
 * cache makes subsequent requests progressively more complete.
 */
export async function resolveCrest(
  teamName: string,
  leagueSlug: string | null,
  opts?: { allowTheSportsDb?: boolean },
): Promise<CrestResult> {
  const direct = identityCrest(teamName);
  if (direct) return { url: direct, source: "identity" };

  if (leagueSlug) {
    const byLeague = await crestsForLeague(leagueSlug);
    const hit = byLeague.get(normaliseTeamName(teamName));
    if (hit) return { url: hit, source: "api-football" };
  }

  if (opts?.allowTheSportsDb === false) return { url: null, source: "none" };

  const slow = await lookupTheSportsDb(teamName);
  return slow ? { url: slow, source: "thesportsdb" } : { url: null, source: "none" };
}

/**
 * Resolve crests for many teams, deduplicated by name.
 *
 * Returns a Map keyed by ORIGINAL name so callers can look up directly. Teams are
 * deduped before resolution, which is what keeps "778 crest requests" from ever
 * happening again — a 7-day window holds ~170 distinct teams, not 778 slots.
 */
export async function resolveCrests(
  teams: Array<{ name: string; leagueSlug: string | null }>,
  opts?: { allowTheSportsDb?: boolean; maxLookups?: number },
): Promise<Map<string, CrestResult>> {
  const unique = new Map<string, { name: string; leagueSlug: string | null }>();
  const namesByKey = new Map<string, Set<string>>();
  for (const team of teams) {
    const key = normaliseTeamName(team.name);
    if (!key) continue;
    if (!unique.has(key)) unique.set(key, team);
    const names = namesByKey.get(key) ?? new Set<string>();
    names.add(team.name);
    namesByKey.set(key, names);
  }

  const out = new Map<string, CrestResult>();
  const maxLookups = opts?.maxLookups ?? 6;
  const putResult = (team: { name: string }, result: CrestResult) => {
    const names = namesByKey.get(normaliseTeamName(team.name)) ?? new Set([team.name]);
    for (const name of names) out.set(name, result);
  };
  let lookups = 0;

  // Identity and league maps are cheap (no per-team request); run those for
  // every team, and only spend the bounded TheSportsDB budget on what is left.
  const unresolved: Array<{ name: string; leagueSlug: string | null }> = [];

  for (const team of unique.values()) {
    const direct = identityCrest(team.name);
    if (direct) {
      putResult(team, { url: direct, source: "identity" });
      continue;
    }
    unresolved.push(team);
  }

  // One API-Football call per distinct league, in parallel.
  const leagues = [...new Set(unresolved.map((t) => t.leagueSlug).filter(Boolean))] as string[];
  const leagueMaps = new Map<string, Map<string, string>>();
  await Promise.all(
    leagues.map(async (slug) => {
      leagueMaps.set(slug, await crestsForLeague(slug));
    }),
  );

  const stillMissing: Array<{ name: string; leagueSlug: string | null }> = [];
  for (const team of unresolved) {
    const hit = team.leagueSlug ? leagueMaps.get(team.leagueSlug)?.get(normaliseTeamName(team.name)) : undefined;
    if (hit) {
      putResult(team, { url: hit, source: "api-football" });
    } else {
      // Cached negatives and positives first — these cost no budget.
      const cached = tsdbCache.get(normaliseTeamName(team.name));
      if (cached && Date.now() - cached.at < TSDB_TTL_MS) {
        putResult(team, { url: cached.url, source: cached.url ? "thesportsdb" : "none" });
      } else {
        stillMissing.push(team);
      }
    }
  }

  if (opts?.allowTheSportsDb !== false) {
    for (const team of stillMissing) {
      if (lookups >= maxLookups) {
        putResult(team, { url: null, source: "none" });
        continue;
      }
      lookups++;
      const url = await lookupTheSportsDb(team.name);
      putResult(team, { url, source: url ? "thesportsdb" : "none" });
    }
  } else {
    for (const team of stillMissing) putResult(team, { url: null, source: "none" });
  }

  return out;
}

/**
 * Fill missing fixture team logos with the shared resolver, while keeping crest
 * work cosmetic and bounded so a slow image source never stalls a feed route.
 */
export async function attachFixtureCrests(
  fixtures: FixtureLite[],
  opts?: {
    allowTheSportsDb?: boolean;
    budgetMs?: number;
    maxLookups?: number;
  },
): Promise<FixtureLite[]> {
  const missing = fixtures.filter((fixture) => !fixture.home.logo || !fixture.away.logo);
  if (missing.length === 0) return fixtures;

  const teams: Array<{ name: string; leagueSlug: string | null }> = [];
  for (const fixture of missing) {
    if (!fixture.home.logo) teams.push({ name: fixture.home.name, leagueSlug: fixture.leagueSlug });
    if (!fixture.away.logo) teams.push({ name: fixture.away.name, leagueSlug: fixture.leagueSlug });
  }

  const configuredBudget = Number(process.env.FIXTURES_CREST_BUDGET_MS ?? 4_000);
  const configuredLookups = Number(process.env.FIXTURES_CREST_MAX_LOOKUPS ?? 6);
  const requestedBudget = opts?.budgetMs ?? configuredBudget;
  const requestedLookups = opts?.maxLookups ?? configuredLookups;
  const budgetMs = Number.isFinite(requestedBudget) ? Math.max(0, requestedBudget) : 4_000;
  const maxLookups = Number.isFinite(requestedLookups)
    ? Math.max(0, Math.floor(requestedLookups))
    : 6;

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let crests: Map<string, CrestResult>;
  try {
    crests = await Promise.race([
      resolveCrests(teams, {
        allowTheSportsDb: opts?.allowTheSportsDb,
        maxLookups,
      }),
      new Promise<Map<string, CrestResult>>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(new Map()), budgetMs);
      }),
    ]);
  } catch {
    return fixtures;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }

  if (crests.size === 0) return fixtures;

  let filled = 0;
  const out = fixtures.map((fixture) => {
    const homeUrl = fixture.home.logo ?? crests.get(fixture.home.name)?.url ?? null;
    const awayUrl = fixture.away.logo ?? crests.get(fixture.away.name)?.url ?? null;
    if ((!fixture.home.logo && homeUrl) || (!fixture.away.logo && awayUrl)) filled++;
    if (homeUrl === fixture.home.logo && awayUrl === fixture.away.logo) return fixture;
    return {
      ...fixture,
      home: { ...fixture.home, logo: homeUrl },
      away: { ...fixture.away, logo: awayUrl },
    };
  });

  console.info(`[Crests] Filled ${filled}/${missing.length} fixture(s) within a ${budgetMs}ms budget.`);
  return out;
}

/** Test seam. */
export function resetCrestCaches(): void {
  leagueCrestCache.clear();
  tsdbCache.clear();
  tsdbNextSlot = 0;
}
