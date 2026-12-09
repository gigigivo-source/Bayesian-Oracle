// API-Football (api-sports.io) integration — 11 bookmaker odds + match stats
const BASE = "https://v3.football.api-sports.io";

function getKey(): string {
  return process.env.API_FOOTBALL_KEY ?? process.env.FOOTBALL_API_KEY ?? "";
}

async function apiFetch<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  if (signal?.aborted) return null;
  const key = getKey();
  if (!key) return null; // no API-Football key configured → skip (fail-soft)
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: { "x-apisports-key": key },
      next: { revalidate: 300 },
      signal,
    });
    if (!res.ok) return null;
    return await res.json() as T;
  } catch {
    return null;
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MultiBookOdds {
  bookmaker: string;
  homeOdds:  number;
  drawOdds:  number;
  awayOdds:  number;
}

export interface OverUnderLine {
  bookmaker: string;
  line:      string;
  over:      number;
  under:     number;
}

export interface ApiFootballOddsResult {
  fixtureId:      number;
  bookmakers:     MultiBookOdds[];
  bestHome:       number;
  bestDraw:       number;
  bestAway:       number;
  overUnderLines: OverUnderLine[];
}

// ─── Internal ESPN response shapes ───────────────────────────────────────────

interface AfFixtureResponse {
  response: Array<{
    fixture: { id: number; date: string; status: { short: string } };
    teams:   { home: { name: string }; away: { name: string } };
    league:  { name: string };
  }>;
}

interface AfOddsValue  { value: string; odd: string }
interface AfBet        { name: string; values: AfOddsValue[] }
interface AfBookmaker  { name: string; bets: AfBet[] }
interface AfOddsResponse {
  response: Array<{ bookmakers: AfBookmaker[] }>;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Cache of one date's full fixture list.
 *
 * Why: `searchFixture` used to fetch `/fixtures?date=X` once PER MATCH. A scan
 * over 40 matches on three kickoff dates therefore made 40 requests for the
 * same three payloads — roughly 40 of API-Football's 100/requests-per-day
 * quota, and 40 round-trips inside a 30-second scan budget. Fetching each date
 * once and matching locally costs 3 requests instead.
 *
 * Keyed by date; a scan touches a handful of dates so the map stays small.
 */
const dateIndexCache = new Map<string, { at: number; fixtures: AfFixtureResponse["response"] }>();
const DATE_INDEX_TTL_MS = 10 * 60_000;

async function fixturesOnDate(date: string, signal?: AbortSignal): Promise<AfFixtureResponse["response"]> {
  if (signal?.aborted) return [];
  const hit = dateIndexCache.get(date);
  if (hit && Date.now() - hit.at < DATE_INDEX_TTL_MS) return hit.fixtures;

  const data = await apiFetch<AfFixtureResponse>(`/fixtures?date=${date}`, signal);
  if (signal?.aborted) return [];
  const fixtures = data?.response ?? [];
  if (fixtures.length > 0) dateIndexCache.set(date, { at: Date.now(), fixtures });
  return fixtures;
}

function normaliseTeamName(name: string | null | undefined): string {
  return typeof name === "string" ? name.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

/** Search API-Football for an unambiguous, correctly oriented fixture. */
export async function searchFixture(
  home: string,
  away: string,
  date: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const wantedHome = normaliseTeamName(home);
  const wantedAway = normaliseTeamName(away);
  if (!wantedHome || !wantedAway || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;

  // The API request is already date-scoped. Require both full team names in
  // the expected home/away orientation; if the provider's spelling differs or
  // the date contains duplicate candidates, fail closed rather than borrowing
  // odds from a plausible-looking but different fixture.
  const fixtures = await fixturesOnDate(date, signal);
  const matches = fixtures.filter(
    (fixture) =>
      normaliseTeamName(fixture.teams.home.name) === wantedHome &&
      normaliseTeamName(fixture.teams.away.name) === wantedAway,
  );
  return matches.length === 1 ? matches[0].fixture.id : null;
}

/** Get multi-bookmaker odds for a fixture */
export async function getMultiBookOdds(
  fixtureId: number,
  signal?: AbortSignal,
): Promise<ApiFootballOddsResult | null> {
  const data = await apiFetch<AfOddsResponse>(`/odds?fixture=${fixtureId}`, signal);
  if (!data?.response?.[0]?.bookmakers) return null;

  const bookmakers: MultiBookOdds[]  = [];
  const ouLines:    OverUnderLine[] = [];

  for (const bm of data.response[0].bookmakers) {
    // ── 1X2 ──────────────────────────────────────────────────────────────────
    const mw = bm.bets.find((b) => b.name === "Match Winner");
    if (mw) {
      const h = parseFloat(mw.values.find((v) => v.value === "Home")?.odd ?? "0");
      const d = parseFloat(mw.values.find((v) => v.value === "Draw")?.odd ?? "0");
      const a = parseFloat(mw.values.find((v) => v.value === "Away")?.odd ?? "0");
      if (h > 0) bookmakers.push({ bookmaker: bm.name, homeOdds: h, drawOdds: d, awayOdds: a });
    }

    // ── Goals O/U ─────────────────────────────────────────────────────────────
    const goals = bm.bets.find((b) => b.name?.includes("Goals Over/Under"));
    if (goals) {
      for (const v of goals.values) {
        const [direction, line] = v.value.split(" ");
        if (direction === "Over" && line) {
          const under = goals.values.find((uv) => uv.value === `Under ${line}`);
          if (under) {
            ouLines.push({
              bookmaker: bm.name,
              line,
              over:  parseFloat(v.odd),
              under: parseFloat(under.odd),
            });
          }
        }
      }
    }
  }

  return {
    fixtureId,
    bookmakers,
    bestHome: bookmakers.length > 0 ? Math.max(...bookmakers.map((b) => b.homeOdds)) : 0,
    bestDraw: bookmakers.length > 0 ? Math.max(...bookmakers.map((b) => b.drawOdds)) : 0,
    bestAway: bookmakers.length > 0 ? Math.max(...bookmakers.map((b) => b.awayOdds)) : 0,
    overUnderLines: ouLines,
  };
}

/** Get today's fixtures from API-Football */
export async function getTodayFixtures(): Promise<
  Array<{ id: number; home: string; away: string; league: string; date: string; status: string }>
> {
  const today = new Date().toISOString().slice(0, 10);
  const data  = await apiFetch<AfFixtureResponse>(`/fixtures?date=${today}`);
  if (!data?.response) return [];
  return data.response.map((f) => ({
    id:     f.fixture.id,
    home:   f.teams.home.name,
    away:   f.teams.away.name,
    league: f.league.name,
    date:   f.fixture.date,
    status: f.fixture.status.short,
  }));
}
