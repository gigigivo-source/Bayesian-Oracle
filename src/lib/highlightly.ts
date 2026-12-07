/**
 * Highlightly API client — match highlights & video clips.
 * Official docs: https://highlightly.net/football-api/documentation/
 *
 * Requires HIGHLIGHTLY_KEY. The official Highlightly host uses `x-rapidapi-key`,
 * and every highlights query must contain a primary
 * filter such as `date`, `homeTeamName`, `awayTeamName`, or `leagueName`.
 */

const BASE = "https://soccer.highlightly.net";
const API_KEY = (process.env.HIGHLIGHTLY_KEY ?? "").trim();
const HEADERS = { "x-rapidapi-key": API_KEY, Accept: "application/json" };
const MAX_PAGE_SIZE = 40;

async function hlFetch<T>(path: string, revalidate = 3600): Promise<T | null> {
  if (!API_KEY) return null;
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: HEADERS,
      next: { revalidate },
    });
    if (!res.ok) return null;
    return await res.json() as T;
  } catch {
    return null;
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Highlight {
  id:          string;
  title:       string;
  embed:       string;
  url:         string;
  thumbnail?:  string;
  date:        string;
  competition: string;
  homeTeam:    string;
  awayTeam:    string;
  score?:      string;
}

interface HlTeamRaw {
  id?: number | string;
  name?: string;
}

interface HlMatchRaw {
  id?: number | string;
  date?: string;
  league?: { name?: string } | string;
  homeTeam?: HlTeamRaw | string;
  awayTeam?: HlTeamRaw | string;
  state?: { score?: { current?: string; penalties?: string } };
}

interface HlHighlightRaw {
  id?:          string | number;
  title?:       string;
  embedUrl?:    string;
  embed?:       string;
  url?:         string;
  imgUrl?:      string;
  thumbnail?:   string;
  date?:        string;
  league?:      { name?: string } | string;
  competition?: { name?: string } | string;
  homeTeam?:    HlTeamRaw | string;
  awayTeam?:    HlTeamRaw | string;
  match?:       HlMatchRaw;
  score?:       string;
}

interface HlResponse {
  data?: HlHighlightRaw[];
  pagination?: { totalCount?: number; offset?: number; limit?: number };
}

function teamName(team: HlTeamRaw | string | undefined): string {
  return typeof team === "object" && team !== null
    ? team.name ?? ""
    : String(team ?? "");
}

function competitionName(value: { name?: string } | string | undefined): string {
  return typeof value === "object" && value !== null
    ? value.name ?? ""
    : String(value ?? "");
}

function parseHighlight(raw: HlHighlightRaw): Highlight {
  const match = raw.match;
  const homeTeam = teamName(raw.homeTeam ?? match?.homeTeam);
  const awayTeam = teamName(raw.awayTeam ?? match?.awayTeam);
  const league = raw.league ?? raw.competition ?? match?.league;
  const score = raw.score ?? match?.state?.score?.current;

  return {
    id:          String(raw.id ?? ""),
    title:       raw.title ?? `${homeTeam} vs ${awayTeam}`,
    embed:       raw.embedUrl ?? raw.embed ?? "",
    url:         raw.url ?? "",
    thumbnail:   raw.imgUrl ?? raw.thumbnail,
    date:        raw.date ?? match?.date ?? new Date().toISOString(),
    competition: competitionName(league),
    homeTeam,
    awayTeam,
    ...(score ? { score } : {}),
  };
}

function limitValue(limit: number): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 20)));
}

async function highlightsBy(params: Record<string, string>, limit: number): Promise<Highlight[]> {
  const search = new URLSearchParams({ ...params, limit: String(limitValue(limit)) });
  const data = await hlFetch<HlResponse>(`/highlights?${search.toString()}`);
  return (data?.data ?? []).map(parseHighlight).slice(0, limitValue(limit));
}

function dedupeHighlights(lists: Highlight[][], limit: number): Highlight[] {
  const unique = new Map<string, Highlight>();
  for (const list of lists) {
    for (const highlight of list) {
      const key = highlight.id || `${highlight.date}|${highlight.title}|${highlight.url}`;
      if (!unique.has(key)) unique.set(key, highlight);
      if (unique.size >= limitValue(limit)) return [...unique.values()];
    }
  }
  return [...unique.values()];
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Fetch today's highlights. The API requires a primary filter; `date` is one. */
export async function getLatestHighlights(limit = 20): Promise<Highlight[]> {
  const today = new Date().toISOString().slice(0, 10);
  return highlightsBy({ date: today }, limit);
}

/**
 * Search by likely team or competition name. The API has no free-text `search`
 * parameter, so query the documented home-team, away-team and league filters
 * separately, then deduplicate the provider-native highlight IDs.
 */
export async function searchHighlights(query: string, limit = 10): Promise<Highlight[]> {
  const term = query.trim();
  if (!term) return [];
  const requested = limitValue(limit);
  const lists = await Promise.all([
    highlightsBy({ homeTeamName: term }, requested),
    highlightsBy({ awayTeamName: term }, requested),
    highlightsBy({ leagueName: term }, requested),
  ]);
  return dedupeHighlights(lists, requested);
}

/** Fetch highlights for one fixture using Highlightly's native team-name filters. */
export async function getMatchHighlights(homeTeam: string, awayTeam: string): Promise<Highlight[]> {
  const home = homeTeam.trim();
  const away = awayTeam.trim();
  if (!home || !away) return [];
  return highlightsBy({ homeTeamName: home, awayTeamName: away }, 5);
}

/** Fetch highlights for a specific competition by its documented league-name filter. */
export async function getCompetitionHighlights(
  competition: string,
  limit = 15,
): Promise<Highlight[]> {
  const leagueName = competition.trim();
  if (!leagueName) return [];
  return highlightsBy({ leagueName }, limit);
}
