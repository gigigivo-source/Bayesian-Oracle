// ─── Team crest resolution ────────────────────────────────────────────────────
//
// OpenFootball fixtures have no images, while ESPN fixtures usually include
// provider-hosted logos. For fixtures without one, use real provider responses
// (API-Football's league map, then TheSportsDB's league roster or team search).
// Never synthesize a CDN path from a team name: TheSportsDB badge URLs contain
// provider asset IDs, not stable team-name slugs.
//
// Provider results, including negative results, are memoised. TheSportsDB
// lookups are capped and rate-limited so a cold feed can return partial crests
// without turning a cosmetic lookup into a long fixture-page stall.

import type { FixtureLite } from "./espn";
import { resilientJson } from "./httpClient";

const TSDB_BASE = () => (process.env.THESPORTSDB_BASE ?? "https://www.thesportsdb.com").replace(/\/$/, "");
const TSDB_KEY = () => (process.env.THESPORTSDB_KEY ?? "3").trim() || "3";

export type CrestSource = "api-football" | "thesportsdb" | "none";

export interface CrestResult {
  url: string | null;
  source: CrestSource;
}

function externalLogoUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.protocol = "https:";
    return url.toString();
  } catch {
    return null;
  }
}

// ─── Team-name normalization ────────────────────────────────────────────────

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

// ─── Level 1: API-Football, one call per league ──────────────────────────────

/** ESPN/our slug → API-Football league id. */
const APIF_LEAGUE_ID: Record<string, number> = {
  "eng.1": 39, "eng.2": 40, "esp.1": 140, "esp.2": 141,
  "ger.1": 78, "ger.2": 79, "ita.1": 135, "ita.2": 136,
  "fra.1": 61, "fra.2": 62, "ned.1": 88, "por.1": 94,
  "sco.1": 179, "tur.1": 203, "bel.1": 144, "gre.1": 197,
  "usa.1": 253, "mex.1": 262, "bra.1": 71, "arg.1": 128,
  "uefa.champions": 2, "uefa.europa": 3, "uefa.europa.conf": 848,
};

/** ESPN slug → TheSportsDB league id, for a single roster-and-badge request. */
const TSDB_LEAGUE_ID: Record<string, string> = {
  "eng.1": "4328",
  "esp.1": "4335",
  "ger.1": "4331",
  "ita.1": "4332",
  "fra.1": "4334",
  "ned.1": "4336",
  "por.1": "4344",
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
    const logo = externalLogoUrl(row.team?.logo?.trim());
    if (name && logo) map.set(normaliseTeamName(name), logo);
  }

  if (map.size > 0) leagueCrestCache.set(leagueSlug, { at: Date.now(), map });
  return map;
}

// ─── Level 2: TheSportsDB, rate-limited by construction ──────────────────────

/** Keep a rolling-window cap below TheSportsDB's published free-tier limit. */
const TSDB_WINDOW_MS = 60_000;
const TSDB_MAX_REQUESTS_PER_WINDOW = 20;
const tsdbRequestTimes: number[] = [];

const tsdbCache = new Map<string, { at: number; url: string | null }>();
const tsdbInFlight = new Map<string, Promise<string | null>>();
const tsdbLeagueCache = new Map<string, { at: number; map: Map<string, string> }>();
const tsdbLeagueInFlight = new Map<string, Promise<Map<string, string>>>();
const TSDB_TTL_MS = 7 * 24 * 60 * 60_000;
const TSDB_LEAGUE_TTL_MS = 24 * 60 * 60_000;

interface TsdbTeamSearch {
  teams?: Array<{ strTeam?: string; strBadge?: string; strTeamBadge?: string }> | null;
}

async function waitForTsdbSlot(): Promise<void> {
  while (true) {
    const now = Date.now();
    while (tsdbRequestTimes.length > 0 && now - tsdbRequestTimes[0] >= TSDB_WINDOW_MS) {
      tsdbRequestTimes.shift();
    }

    if (tsdbRequestTimes.length < TSDB_MAX_REQUESTS_PER_WINDOW) {
      tsdbRequestTimes.push(now);
      return;
    }

    const wait = Math.max(1, tsdbRequestTimes[0] + TSDB_WINDOW_MS - now + 1);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function lookupTheSportsDb(teamName: string): Promise<string | null> {
  const key = normaliseTeamName(teamName);
  const cached = tsdbCache.get(key);
  if (cached && Date.now() - cached.at < TSDB_TTL_MS) return cached.url;

  const pending = tsdbInFlight.get(key);
  if (pending) return pending;

  const lookup = (async () => {
    await waitForTsdbSlot();
    const data = await resilientJson<TsdbTeamSearch>(
      `${TSDB_BASE()}/api/v1/json/${TSDB_KEY()}/searchteams.php?t=${encodeURIComponent(teamName)}`,
      { revalidate: 86_400, cacheTtlMs: TSDB_TTL_MS, timeoutMs: 8_000, totalTimeoutMs: 10_000 },
    );

    // `searchteams` can return similarly named clubs. Only accept a badge when
    // the provider's team name normalizes to the requested club; never attach a
    // plausible-looking but misattributed crest.
    const match = data?.teams?.find((team) =>
      team.strTeam && normaliseTeamName(team.strTeam) === key && (team.strBadge || team.strTeamBadge),
    );
    const url = externalLogoUrl(match?.strBadge ?? match?.strTeamBadge);
    // Cache negatives too — a team with no exact crest must not be retried every load.
    tsdbCache.set(key, { at: Date.now(), url });
    return url;
  })();
  tsdbInFlight.set(key, lookup);

  try {
    return await lookup;
  } finally {
    if (tsdbInFlight.get(key) === lookup) tsdbInFlight.delete(key);
  }
}

/** One provider request returns the whole team-and-badge roster for a league. */
async function crestsForTsdbLeague(leagueSlug: string): Promise<Map<string, string>> {
  const leagueId = TSDB_LEAGUE_ID[leagueSlug];
  if (!leagueId) return new Map();

  const cached = tsdbLeagueCache.get(leagueSlug);
  if (cached && Date.now() - cached.at < TSDB_LEAGUE_TTL_MS) return cached.map;

  const pending = tsdbLeagueInFlight.get(leagueSlug);
  if (pending) return pending;

  const lookup = (async () => {
    await waitForTsdbSlot();
    const data = await resilientJson<TsdbTeamSearch>(
      `${TSDB_BASE()}/api/v1/json/${TSDB_KEY()}/lookup_all_teams.php?id=${encodeURIComponent(leagueId)}`,
      {
        revalidate: 86_400,
        cacheTtlMs: TSDB_LEAGUE_TTL_MS,
        timeoutMs: 8_000,
        totalTimeoutMs: 10_000,
      },
    );
    const map = new Map<string, string>();
    for (const team of data?.teams ?? []) {
      const name = team.strTeam?.trim();
      const url = externalLogoUrl(team.strBadge ?? team.strTeamBadge);
      if (name && url) map.set(normaliseTeamName(name), url);
    }
    if (map.size > 0) tsdbLeagueCache.set(leagueSlug, { at: Date.now(), map });
    return map;
  })();
  tsdbLeagueInFlight.set(leagueSlug, lookup);

  try {
    return await lookup;
  } finally {
    if (tsdbLeagueInFlight.get(leagueSlug) === lookup) tsdbLeagueInFlight.delete(leagueSlug);
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Resolve a crest URL for one team.
 *
 * Prefer a cached or bulk league-roster badge; use the exact team search only
 * when neither league provider has a match. League and team results are cached
 * so later calls do not repeat provider traffic.
 */
export async function resolveCrest(
  teamName: string,
  leagueSlug: string | null,
  opts?: { allowTheSportsDb?: boolean },
): Promise<CrestResult> {
  if (leagueSlug) {
    try {
      const byLeague = await crestsForLeague(leagueSlug);
      const hit = byLeague.get(normaliseTeamName(teamName));
      if (hit) return { url: hit, source: "api-football" };
    } catch {
      // Try the independent TheSportsDB lookup below.
    }
  }

  if (opts?.allowTheSportsDb === false) return { url: null, source: "none" };

  if (leagueSlug) {
    try {
      const byLeague = await crestsForTsdbLeague(leagueSlug);
      const hit = byLeague.get(normaliseTeamName(teamName));
      if (hit) return { url: hit, source: "thesportsdb" };
    } catch {
      // Fall through to the exact team-name search.
    }
  }

  try {
    const lookup = await lookupTheSportsDb(teamName);
    return lookup ? { url: lookup, source: "thesportsdb" } : { url: null, source: "none" };
  } catch {
    return { url: null, source: "none" };
  }
}

/**
 * Resolve crests for many teams, deduplicated by name.
 *
 * Returns a Map keyed by ORIGINAL name. Team names are deduplicated; supported
 * leagues use one cached roster call each, and `maxLookups` caps the remaining
 * per-team searches so unrelated competitions cannot fan out without bound.
 */
export async function resolveCrests(
  teams: Array<{ name: string; leagueSlug: string | null }>,
  opts?: {
    allowTheSportsDb?: boolean;
    maxLookups?: number;
    onResolved?: (teamName: string, result: CrestResult) => void;
  },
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
  const requestedLookups = opts?.maxLookups ?? 6;
  const maxLookups = Number.isFinite(requestedLookups)
    ? Math.max(0, Math.floor(requestedLookups))
    : 6;
  const putResult = (team: { name: string }, result: CrestResult) => {
    const names = namesByKey.get(normaliseTeamName(team.name)) ?? new Set([team.name]);
    for (const name of names) {
      out.set(name, result);
      opts?.onResolved?.(name, result);
    }
  };

  // Query API-Football once per league when configured, then use TheSportsDB's
  // team roster for known leagues before falling back to exact-name searches.
  const unresolved = [...unique.values()];
  const leagues = [...new Set(unresolved.map((team) => team.leagueSlug).filter(Boolean))] as string[];
  const leagueMaps = new Map<string, Map<string, string>>();
  await Promise.all(leagues.map(async (slug) => {
    try {
      leagueMaps.set(slug, await crestsForLeague(slug));
    } catch {
      leagueMaps.set(slug, new Map());
    }
  }));

  const stillMissing: Array<{ name: string; leagueSlug: string | null }> = [];
  for (const team of unresolved) {
    const hit = team.leagueSlug
      ? leagueMaps.get(team.leagueSlug)?.get(normaliseTeamName(team.name))
      : undefined;
    if (hit) {
      putResult(team, { url: hit, source: "api-football" });
      continue;
    }

    // Cached positives and negatives do not spend the provider request budget.
    const cached = tsdbCache.get(normaliseTeamName(team.name));
    if (cached && Date.now() - cached.at < TSDB_TTL_MS) {
      putResult(team, { url: cached.url, source: cached.url ? "thesportsdb" : "none" });
    } else {
      stillMissing.push(team);
    }
  }

  if (opts?.allowTheSportsDb !== false) {
    const tsdbLeagues = [...new Set(
      stillMissing
        .map((team) => team.leagueSlug)
        .filter((slug): slug is string => Boolean(slug && TSDB_LEAGUE_ID[slug])),
    )];
    const tsdbLeagueMaps = new Map<string, Map<string, string>>();
    await Promise.all(tsdbLeagues.map(async (slug) => {
      try {
        tsdbLeagueMaps.set(slug, await crestsForTsdbLeague(slug));
      } catch {
        tsdbLeagueMaps.set(slug, new Map());
      }
    }));

    const teamSearchFallbacks: Array<{ name: string; leagueSlug: string | null }> = [];
    for (const team of stillMissing) {
      const hit = team.leagueSlug
        ? tsdbLeagueMaps.get(team.leagueSlug)?.get(normaliseTeamName(team.name))
        : undefined;
      if (hit) {
        tsdbCache.set(normaliseTeamName(team.name), { at: Date.now(), url: hit });
        putResult(team, { url: hit, source: "thesportsdb" });
      } else {
        teamSearchFallbacks.push(team);
      }
    }

    const requestedTeams = teamSearchFallbacks.slice(0, maxLookups);
    await Promise.all(requestedTeams.map(async (team) => {
      try {
        const url = await lookupTheSportsDb(team.name);
        putResult(team, { url, source: url ? "thesportsdb" : "none" });
      } catch {
        putResult(team, { url: null, source: "none" });
      }
    }));
    for (const team of teamSearchFallbacks.slice(maxLookups)) putResult(team, { url: null, source: "none" });
  } else {
    for (const team of stillMissing) putResult(team, { url: null, source: "none" });
  }

  return out;
}

/**
 * Fill missing fixture team logos through the shared resolver. A cold feed gets
 * time for real bulk rosters plus bounded team-search fallbacks (8s by default);
 * a slow provider returns the completed badges rather than blocking forever.
 */
export async function attachFixtureCrests(
  fixtures: FixtureLite[],
  opts?: {
    allowTheSportsDb?: boolean;
    budgetMs?: number;
    maxLookups?: number;
  },
): Promise<FixtureLite[]> {
  const normalizedFixtures = fixtures.map((fixture) => {
    const homeLogo = externalLogoUrl(fixture.home.logo);
    const awayLogo = externalLogoUrl(fixture.away.logo);
    if (homeLogo === fixture.home.logo && awayLogo === fixture.away.logo) return fixture;
    return {
      ...fixture,
      home: { ...fixture.home, logo: homeLogo },
      away: { ...fixture.away, logo: awayLogo },
    };
  });
  const missing = normalizedFixtures.filter((fixture) => !fixture.home.logo || !fixture.away.logo);
  if (missing.length === 0) return normalizedFixtures;

  const teams: Array<{ name: string; leagueSlug: string | null }> = [];
  for (const fixture of missing) {
    if (!fixture.home.logo) teams.push({ name: fixture.home.name, leagueSlug: fixture.leagueSlug });
    if (!fixture.away.logo) teams.push({ name: fixture.away.name, leagueSlug: fixture.leagueSlug });
  }

  const configuredBudget = Number(process.env.FIXTURES_CREST_BUDGET_MS ?? 8_000);
  const configuredLookups = Number(process.env.FIXTURES_CREST_MAX_LOOKUPS ?? 12);
  const requestedBudget = opts?.budgetMs ?? configuredBudget;
  const requestedLookups = opts?.maxLookups ?? configuredLookups;
  const budgetMs = Number.isFinite(requestedBudget) ? Math.max(0, requestedBudget) : 8_000;
  const teamLookupCap = Math.max(0, TSDB_MAX_REQUESTS_PER_WINDOW - Object.keys(TSDB_LEAGUE_ID).length);
  const maxLookups = Number.isFinite(requestedLookups)
    ? Math.min(teamLookupCap, Math.max(0, Math.floor(requestedLookups)))
    : teamLookupCap;

  const partialCrests = new Map<string, CrestResult>();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let crests: Map<string, CrestResult>;
  try {
    const resolution = resolveCrests(teams, {
      allowTheSportsDb: opts?.allowTheSportsDb,
      maxLookups,
      onResolved: (teamName, result) => partialCrests.set(teamName, result),
    });
    crests = await Promise.race([
      resolution,
      new Promise<Map<string, CrestResult>>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(new Map(partialCrests)), budgetMs);
      }),
    ]);
  } catch {
    return normalizedFixtures;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }

  let filled = 0;
  const out = normalizedFixtures.map((fixture) => {
    const homeUrl = fixture.home.logo || crests.get(fixture.home.name)?.url || null;
    const awayUrl = fixture.away.logo || crests.get(fixture.away.name)?.url || null;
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
  tsdbInFlight.clear();
  tsdbLeagueCache.clear();
  tsdbLeagueInFlight.clear();
  tsdbRequestTimes.length = 0;
}
