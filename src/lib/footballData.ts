// football-data.org integration — 13 competitions, match results, standings
const BASE = "https://api.football-data.org/v4";

function getKey(): string {
  return process.env.FOOTBALL_DATA_KEY ?? "";
}

/**
 * Why this returns a discriminated result instead of `T | null`.
 *
 * The previous version swallowed every failure — bad key, rate limit, wrong
 * season, network error — into the same `null`, so /api/standings could only
 * report "the season may not have started" no matter what actually happened.
 * The user had no way to tell a dead key from an empty table. Rule 4: never
 * fake it. The caller gets the real reason and can show it.
 */
export type FdResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      /** HTTP status when we got a response, 0 for network/timeout. */
      status: number;
      /** Upstream's own explanation, when it gave us one. */
      upstreamMessage: string | null;
      /** Human-readable cause, always populated. */
      reason: string;
    };

async function fdFetch<T>(path: string): Promise<FdResult<T>> {
  const key = getKey();
  if (!key) {
    return {
      ok: false,
      status: 0,
      upstreamMessage: null,
      reason: "FOOTBALL_DATA_KEY is not set.",
    };
  }

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      headers: { "X-Auth-Token": key },
      next: { revalidate: 600 },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 0,
      upstreamMessage: null,
      reason: `Could not reach api.football-data.org (${message}).`,
    };
  }

  if (!res.ok) {
    // football-data.org returns { message, errorCode } on 4xx/5xx. Surface it
    // verbatim rather than guessing — an expired token and a rate limit read
    // completely differently once you can see the upstream text.
    let upstreamMessage: string | null = null;
    try {
      const body = (await res.json()) as { message?: string; errorCode?: number };
      if (body?.message) upstreamMessage = String(body.message);
    } catch {
      /* non-JSON error body — status alone still tells the story */
    }

    let reason: string;
    switch (res.status) {
      case 400:
        reason = "football-data.org rejected the request (400).";
        break;
      case 401:
        reason = "FOOTBALL_DATA_KEY was rejected — the token is invalid or expired (401).";
        break;
      case 403:
        reason =
          "FOOTBALL_DATA_KEY is valid but this competition is not in your plan (403).";
        break;
      case 429:
        reason =
          "football-data.org rate limit hit (429) — the free tier allows 10 requests/minute.";
        break;
      default:
        reason = `football-data.org returned HTTP ${res.status}.`;
    }
    return { ok: false, status: res.status, upstreamMessage, reason };
  }

  try {
    return { ok: true, data: (await res.json()) as T };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: res.status,
      upstreamMessage: null,
      reason: `football-data.org sent a response that was not valid JSON (${message}).`,
    };
  }
}

// ── ESPN slug → football-data.org competition code ────────────────────────────
const COMP_MAP: Record<string, string> = {
  "eng.1":          "PL",
  "esp.1":          "PD",
  "ger.1":          "BL1",
  "ita.1":          "SA",
  "fra.1":          "FL1",
  "ned.1":          "DED",
  "por.1":          "PPL",
  "eng.2":          "ELC",
  "bra.1":          "BSA",
  "uefa.champions": "CL",
  "uefa.euro":      "EC",
  "fifa.world":     "WC",
};

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FdMatch {
  homeTeam:    string;
  awayTeam:    string;
  homeScore:   number | null;
  awayScore:   number | null;
  date:        string;
  status:      string;
  competition: string;
}

// ─── Internal ESPN shapes ─────────────────────────────────────────────────────

interface FdRawMatch {
  homeTeam:    { name: string };
  awayTeam:    { name: string };
  score:       { fullTime: { home: number | null; away: number | null } };
  utcDate:     string;
  status:      string;
  competition: { name: string };
}

interface FdStandingsEntry {
  position:       number;
  team:           { name: string; crest?: string | null };
  form?:          string;
  playedGames:    number;
  won:            number;
  draw:           number;
  lost:           number;
  goalsFor:       number;
  goalsAgainst:   number;
  goalDifference: number;
  points:         number;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Get recent finished matches from football-data.org */
export async function getFinishedMatches(
  leagueSlug: string,
  limit = 10,
): Promise<FdMatch[]> {
  const comp = COMP_MAP[leagueSlug];
  if (!comp) return [];

  const result = await fdFetch<{ matches: FdRawMatch[] }>(
    `/competitions/${comp}/matches?status=FINISHED&limit=${limit}`,
  );
  if (!result.ok) {
    console.warn(`[football-data] ${comp} matches failed: ${result.reason}`);
    return [];
  }
  const data = result.data;
  if (!data?.matches) return [];

  return data.matches.map((m) => ({
    homeTeam:    m.homeTeam.name,
    awayTeam:    m.awayTeam.name,
    homeScore:   m.score?.fullTime?.home ?? null,
    awayScore:   m.score?.fullTime?.away ?? null,
    date:        m.utcDate?.slice(0, 10) ?? "",
    status:      m.status,
    competition: m.competition?.name ?? "",
  }));
}

/**
 * Array-shaped convenience wrapper for fail-soft callers (the engine's
 * match-importance step). Loses the failure reason by design — use
 * `getStandingsResult` when you need to tell the user WHY it was empty.
 */
export async function getStandings(leagueSlug: string): Promise<FdStandingRow[]> {
  const result = await getStandingsResult(leagueSlug);
  return result.ok ? result.data : [];
}

export interface FdStandingRow {
  position:       number;
  team:           string;
  teamLogo:       string | null;
  played:         number;
  won:            number;
  draw:           number;
  lost:           number;
  goalsFor:       number;
  goalsAgainst:   number;
  goalDifference: number;
  points:         number;
  form:           string;
}

/**
 * football-data.org returns crest URLs on `team.crest`, so no second lookup is
 * needed. They are served from crests.football-data.org; we pass them straight
 * through and let <Image unoptimized> take them as-is.
 */
function crestOf(team: { name: string; crest?: string | null }): string | null {
  const crest = team?.crest;
  if (typeof crest === "string" && /^https?:\/\//.test(crest)) return crest;
  return null;
}

/** True when the competition slug has a football-data.org mapping. */
export function hasFootballDataCompetition(leagueSlug: string): boolean {
  return Boolean(COMP_MAP[leagueSlug]);
}

/**
 * Get standings from football-data.org.
 *
 * Returns the failure reason rather than an empty array, so /api/standings can
 * tell "your key is dead" apart from "the table is genuinely empty".
 *
 * No `season` parameter is sent. football-data.org defaults to the CURRENT
 * season for a competition, and passing an explicit season is what breaks this
 * — a hardcoded `season=2024` stops working the moment the season rolls over.
 */
export async function getStandingsResult(
  leagueSlug: string,
): Promise<FdResult<FdStandingRow[]>> {
  const comp = COMP_MAP[leagueSlug];
  if (!comp) {
    return {
      ok: false,
      status: 0,
      upstreamMessage: null,
      reason: `No football-data.org competition is mapped for "${leagueSlug}".`,
    };
  }

  const result = await fdFetch<{
    standings?: Array<{ type?: string; table?: FdStandingsEntry[] }>;
  }>(`/competitions/${comp}/standings`);

  if (!result.ok) return result;

  // TOTAL is the overall table. GROUP_STAGE tables are per-group and would
  // silently merge (e.g. World Cup groups A–H) if we just took standings[0].
  const all = result.data?.standings ?? [];
  const total = all.find((s) => s.type === "TOTAL") ?? all[0];
  const table = total?.table ?? [];

  return {
    ok: true,
    data: table.map((t) => ({
      position:       t.position,
      team:           t.team.name,
      teamLogo:       crestOf(t.team),
      played:         t.playedGames,
      won:            t.won,
      draw:           t.draw,
      lost:           t.lost,
      goalsFor:       t.goalsFor,
      goalsAgainst:   t.goalsAgainst,
      goalDifference: t.goalDifference,
      points:         t.points,
      form:           t.form ?? "",
    })),
  };
}
