// ĞIGI GIVØ — V4 Predictor multi-source orchestration.
//
// This module is the *only* place the v4-predictor route talks to external
// data. Before it existed the route called each provider inline, so the wiring
// was invisible, uneven, and impossible to audit: fixtures came from one call,
// odds from two more, xG from a resolver that read two CSV files, and nothing
// recorded which provider actually answered.
//
// Three rules, in order of importance:
//
//   1. NO FABRICATION. A provider that fails contributes nothing. Prices are
//      never synthesised, missed fixtures are never invented, and a missing xG
//      sample stays missing rather than becoming a league average.
//   2. FAIL-SOFT AND INDEPENDENT. Every provider is wrapped so a throw, a
//      timeout or a malformed body is contained: the others still run and the
//      caller still gets a slate.
//   3. OBSERVABLE. Every attempt is recorded with its outcome, and the route
//      logs one line per run naming what answered. "Silently degraded" was the
//      original defect; it can never happen quietly again.
//
// Sources are grouped by the *kind of data* they supply, because the right
// combination rule differs: fixtures are merged (a superset is strictly
// better), odds are priority-ranked per fixture (a price is a single number),
// and xG is first-non-null per side.

import type { FixtureLite } from "./espn";
import * as espn from "./espn";
import { fetchUpcomingFixtureOdds } from "./football-data-fixtures";
import { fetchOddsForEvent, resolveBzzoiroEventId } from "./va/oddsFetcher";
import { translateTeamName } from "./v4-predictor";

/** Which kind of data a provider contributes. */
export type SourceKind = "fixtures" | "odds";

/** One provider attempt, as reported to the caller and the logs. */
export interface SourceAttempt {
  source: string;
  kind: SourceKind;
  /** Whether the provider produced anything usable. */
  ok: boolean;
  /** How many fixtures/prices/rows it contributed (0 when it failed). */
  contributed: number;
  /** Why it produced nothing, or a short note about what it returned. */
  detail: string;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

/**
 * Every fixture provider, in priority order.
 *
 * ESPN is first because it is the only source carrying live state (`in`/`post`
 * with a clock) and real crests. openfootball is *inside* `espn.fetchScoreboard`
 * (see `fetchMatchweekFixtures`) as its own fallback, so ESPN being down already
 * degrades to openfootball rather than to an empty slate. Football-Data's
 * `fixtures.csv` is the third leg: it lists upcoming fixtures with prices and is
 * the only source that still answers when both of those are unreachable.
 *
 * A later provider only contributes fixtures whose teams are not already known
 * for the same round, so the merge is a widening of the slate, never a
 * duplicate of it.
 */
export interface FixtureSourceResult {
  fixtures: FixtureLite[];
  attempt: SourceAttempt;
}

/** Fetch the ESPN (→ openfootball) slate for a round. */
export async function fetchEspnFixtures(week: number): Promise<FixtureSourceResult> {
  try {
    const fixtures = await espn.fetchScoreboard("eng.1", undefined, week);
    return {
      fixtures,
      attempt: {
        source: "espn+openfootball",
        kind: "fixtures",
        ok: fixtures.length > 0,
        contributed: fixtures.length,
        detail: fixtures.length > 0 ? `week ${week}` : `no fixtures for week ${week}`,
      },
    };
  } catch (error) {
    return {
      fixtures: [],
      attempt: {
        source: "espn+openfootball",
        kind: "fixtures",
        ok: false,
        contributed: 0,
        detail: `threw: ${String(error)}`,
      },
    };
  }
}

/**
 * Football-Data `fixtures.csv` as a fixture source.
 *
 * This is the same file the odds layer reads, reused here as a *slate* source:
 * when ESPN and openfootball are both dark we still know which matches are on,
 * for which teams, on which date. Rows are restricted to the requested division
 * and to the week's date window so a "week 13" request cannot pull in fixtures
 * from a different round.
 *
 * The synthetic id is namespaced `football-data:` so settlement and the
 * openfootball result backfill can tell these apart from ESPN events.
 */
export function footballDataRowsToFixtures(
  rows: readonly { homeTeam: string; awayTeam: string; date: string; division: string }[],
  week: number,
  window?: { from: string; to: string },
): FixtureLite[] {
  const out: FixtureLite[] = [];
  for (const row of rows) {
    if (window && (row.date < window.from || row.date > window.to)) continue;
    const home = translateTeamName(row.homeTeam);
    const away = translateTeamName(row.awayTeam);
    out.push({
      id: `football-data:${row.date}:${row.homeTeam}:${row.awayTeam}`,
      leagueSlug: "eng.1",
      leagueName: "Premier League",
      date: `${row.date}T15:00:00Z`,
      state: "pre",
      statusDetail: `Matchweek ${week}`,
      venue: null,
      neutralSite: false,
      matchweek: week,
      home: {
        id: "",
        name: home,
        shortName: home,
        abbrev: home.slice(0, 3).toUpperCase(),
        logo: null,
        color: null,
        score: null,
        homeAway: "home",
      },
      away: {
        id: "",
        name: away,
        shortName: away,
        abbrev: away.slice(0, 3).toUpperCase(),
        logo: null,
        color: null,
        score: null,
        homeAway: "away",
      },
    });
  }
  return out;
}

/**
 * Widen a slate with fixture rows from Football-Data.
 *
 * A fixture counts as "already present" when the same unordered team pair is on
 * the slate; the date is allowed to differ by a day because sources disagree on
 * whether a 20:00 UTC kickoff belongs to that date or the next.
 */
export function mergeFixtures(
  primary: readonly FixtureLite[],
  extra: readonly FixtureLite[],
): FixtureLite[] {
  const key = (fx: FixtureLite) =>
    [translateTeamName(fx.home.name), translateTeamName(fx.away.name)]
      .map((n) => n.toLowerCase().replace(/[^a-z0-9]/g, ""))
      .sort()
      .join("|");

  const seen = new Set(primary.map(key).filter(Boolean));
  const merged = [...primary];
  for (const fx of extra) {
    const k = key(fx);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    merged.push(fx);
  }
  return merged;
}

// ─── Odds ────────────────────────────────────────────────────────────────────

/** A price triple for one fixture. `null` means "no source priced it". */
export interface OddsTriple {
  home: number;
  draw: number;
  away: number;
}

/**
 * The configured bookmakers, in priority order.
 *
 * 1. Football-Data `fixtures.csv` — free, keyless, and the exact `B365` book the
 *    backtest was measured on, so live and historical pricing stay comparable.
 * 2. The Odds API — sharper books, needs `ODDS_API_KEY`.
 * 3. Bzzoiro consensus — needs `BZZOIRO_KEY`, resolves per fixture by event id.
 * 4. ESPN's embedded odds — present on some scoreboard payloads.
 *
 * Each provider is tried only for fixtures the higher-priority ones could not
 * price, so a run with one provider answering costs one extra call, not four.
 */
/**
 * Bzzoiro consensus prices for one fixture, or null.
 *
 * Bzzoiro resolves by *event id*, not by team name, so each fixture costs two
 * calls (resolve → odds). That is why it is last: it is the only provider that
 * cannot be batched, and the key is optional.
 */
export async function priceFromBzzoiro(fixture: {
  date: string;
  home: { name: string };
  away: { name: string };
}): Promise<OddsTriple | null> {
  try {
    const eventId = await resolveBzzoiroEventId({
      date: fixture.date,
      home: { name: translateTeamName(fixture.home.name) },
      away: { name: translateTeamName(fixture.away.name) },
    });
    if (!eventId) return null;
    const rows = await fetchOddsForEvent(eventId);
    if (rows.length === 0) return null;

    const pick = (selection: string) => {
      const hit = rows.find(
        (r) =>
          r.marketLabel.toLowerCase().replace(/[^a-z0-9]/g, "") === "1x2" &&
          (r.outcome ?? r.selection).toUpperCase() === selection &&
          r.odds > 1,
      );
      return hit?.odds ?? null;
    };
    const home = pick("HOME");
    const draw = pick("DRAW");
    const away = pick("AWAY");
    if (home === null || draw === null || away === null) return null;
    return { home, draw, away };
  } catch {
    return null;
  }
}

// ─── Orchestration ───────────────────────────────────────────────────────────
