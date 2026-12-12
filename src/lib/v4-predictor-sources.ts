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
 * degrades to openfootball rather than to an empty slate. No Football-Data.co.uk
 * request is made by the production V4 route; its historical archive is kept
 * separate and has a restricted private/research use policy.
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

// ─── Odds ────────────────────────────────────────────────────────────────────

/** A price triple for one fixture. `null` means "no source priced it". */
export interface OddsTriple {
  home: number;
  draw: number;
  away: number;
}

/**
 * Approved live-price inputs are The Odds API, Bzzoiro consensus, and ESPN.
 * Historical football-data.co.uk prices remain in their archive/backtest path
 * and are not an input to the live prediction blend.
 */
/**
 * Bzzoiro consensus prices for one fixture, or null.
 *
 * Bzzoiro resolves by *event id*, not by team name, so each fixture costs two
 * calls (resolve → odds). It follows the batchable feeds to limit extra calls;
 * ESPN is the final fallback when its scoreboard payload already has odds.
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
