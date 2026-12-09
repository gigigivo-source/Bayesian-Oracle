import {
  loadMatchesFromOpenfootball,
  OPENFOOTBALL_CODES,
  seasonCodes,
  teamsMatch,
  type HistoricalMatch,
} from "../data/historical";
import type { FixtureLite, FormGame, MatchSummary, TeamForm } from "../espn";
import { MIN_FORM_GAMES } from "./realLambdas";

const FORM_GAMES = 5;
const OPENFOOTBALL_FORM_TTL_MS = 30 * 60_000;

const seasonMatchCache = new Map<string, { matches: HistoricalMatch[]; expiresAt: number }>();
const seasonMatchInFlight = new Map<string, Promise<HistoricalMatch[]>>();

function isUsableForm(form: TeamForm | null | undefined): form is TeamForm {
  return Boolean(
    form && Array.isArray(form.games) && form.games.length >= MIN_FORM_GAMES &&
    Number.isFinite(form.gfAvg) && form.gfAvg >= 0 &&
    Number.isFinite(form.gaAvg) && form.gaAvg >= 0,
  );
}

function historicalFormForTeam(
  fixture: FixtureLite,
  team: FixtureLite["home"],
  matches: HistoricalMatch[],
  cutoffDay: string,
): TeamForm | null {
  const teamMatches = matches
    .filter((match) => {
      if (match.leagueSlug !== fixture.leagueSlug || match.matchDate.slice(0, 10) >= cutoffDay) return false;
      const homeMatch = teamsMatch(match.homeTeam, team.name);
      const awayMatch = teamsMatch(match.awayTeam, team.name);
      // Ignore ambiguous name matches rather than attributing the result to the
      // wrong side (for example, two distinct clubs sharing a short alias).
      return homeMatch !== awayMatch;
    })
    .sort((a, b) => Date.parse(b.matchDate) - Date.parse(a.matchDate) || a.id.localeCompare(b.id))
    .slice(0, FORM_GAMES);

  if (teamMatches.length < MIN_FORM_GAMES) return null;

  const games: FormGame[] = teamMatches.map((match) => {
    const isHome = teamsMatch(match.homeTeam, team.name);
    const scoreFor = isHome ? match.homeGoals : match.awayGoals;
    const scoreAgainst = isHome ? match.awayGoals : match.homeGoals;
    const result = scoreFor > scoreAgainst ? "W" : scoreFor < scoreAgainst ? "L" : "D";
    return {
      date: match.matchDate,
      opponent: isHome ? match.awayTeam : match.homeTeam,
      opponentLogo: null,
      result,
      scoreFor,
      scoreAgainst,
      atVs: isHome ? "vs" : "@",
      competition: match.competitionName ?? fixture.leagueName,
    };
  });

  const goalsFor = games.reduce((sum, game) => sum + game.scoreFor, 0);
  const goalsAgainst = games.reduce((sum, game) => sum + game.scoreAgainst, 0);
  const points = games.reduce((sum, game) => sum + (game.result === "W" ? 3 : game.result === "D" ? 1 : 0), 0);

  return {
    teamId: team.id,
    teamName: team.name,
    source: "OpenFootball completed league results",
    games,
    gfAvg: goalsFor / games.length,
    gaAvg: goalsAgainst / games.length,
    points,
  };
}

/**
 * Fill missing/undersampled pre-match form from completed results in the
 * current league season. This is real score history, not a league prior or a
 * generated estimate; results on or after kickoff day are excluded to prevent
 * point-in-time leakage. If either side still lacks the minimum sample, the
 * missing data stays missing and the engine may correctly produce no markets.
 */
export function withOpenFootballRecentForm(
  fixture: FixtureLite,
  summary: MatchSummary | null,
  matches: HistoricalMatch[],
  cutoffDate = fixture.date,
): MatchSummary | null {
  if (
    fixture.state !== "pre" ||
    (isUsableForm(summary?.homeForm) && isUsableForm(summary?.awayForm))
  ) return summary;

  const cutoffDay = cutoffDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDay)) return summary;

  const homeForm = isUsableForm(summary?.homeForm)
    ? summary.homeForm
    : historicalFormForTeam(fixture, fixture.home, matches, cutoffDay);
  const awayForm = isUsableForm(summary?.awayForm)
    ? summary.awayForm
    : historicalFormForTeam(fixture, fixture.away, matches, cutoffDay);

  if (!homeForm && !awayForm) return summary;

  return {
    odds: summary?.odds ?? null,
    homeForm: homeForm ?? summary?.homeForm ?? null,
    awayForm: awayForm ?? summary?.awayForm ?? null,
    h2h: summary?.h2h ?? [],
    homeLineup: summary?.homeLineup ?? [],
    awayLineup: summary?.awayLineup ?? [],
    lineupAvailable: summary?.lineupAvailable ?? false,
    homeFormation: summary?.homeFormation ?? null,
    awayFormation: summary?.awayFormation ?? null,
    venue: summary?.venue ?? null,
    boxscore: summary?.boxscore ?? null,
  };
}

async function loadSeasonMatches(
  leagueSlug: string,
  season: string,
  signal?: AbortSignal,
): Promise<HistoricalMatch[]> {
  if (signal?.aborted) return [];
  const key = `${leagueSlug}|${season}`;
  const now = Date.now();
  const cached = seasonMatchCache.get(key);
  if (cached && cached.expiresAt > now) return cached.matches;

  // Do not let one request's deadline cancel another request's shared fetch.
  const active = signal ? undefined : seasonMatchInFlight.get(key);
  if (active) return active;

  const request = loadMatchesFromOpenfootball(leagueSlug, [season], signal)
    .then(({ matches, notes }) => {
      if (!signal?.aborted) {
        seasonMatchCache.set(key, {
          matches,
          expiresAt: Date.now() + OPENFOOTBALL_FORM_TTL_MS,
        });
      }
      if (!signal?.aborted && matches.length === 0 && notes.length > 0) {
        console.warn(`[engine][form] OpenFootball returned no completed ${leagueSlug} ${season} results: ${notes.join("; ")}`);
      }
      return matches;
    })
    .catch((error: unknown) => {
      if (!signal?.aborted) {
        console.warn(`[engine][form] OpenFootball history unavailable for ${leagueSlug} ${season}: ${String(error)}`);
      }
      return [];
    })
    .finally(() => {
      if (!signal) seasonMatchInFlight.delete(key);
    });
  if (!signal) seasonMatchInFlight.set(key, request);
  return request;
}

/**
 * Fetch current-season results once per league/season and use only games played
 * before the fixture. Existing ESPN form wins whenever it already has the
 * minimum sample size.
 */
export async function loadOpenFootballRecentForm(
  fixture: FixtureLite,
  summary: MatchSummary | null,
  cutoffDate = fixture.date,
  options: { signal?: AbortSignal } = {},
): Promise<MatchSummary | null> {
  if (options.signal?.aborted || fixture.state !== "pre" || (isUsableForm(summary?.homeForm) && isUsableForm(summary?.awayForm))) {
    return summary;
  }
  if (!OPENFOOTBALL_CODES[fixture.leagueSlug]) return summary;

  const cutoff = new Date(cutoffDate);
  if (Number.isNaN(cutoff.getTime())) return summary;
  const season = seasonCodes(cutoff, 1)[0];
  const matches = await loadSeasonMatches(fixture.leagueSlug, season, options.signal);
  return withOpenFootballRecentForm(fixture, summary, matches, cutoffDate);
}
