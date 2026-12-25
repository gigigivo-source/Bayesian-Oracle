import dns from "node:dns";
import tls from "node:tls";
import * as espn from "@/lib/espn";
import {
  loadMatchesFromOpenfootball,
  matchesBefore,
  seasonCodes,
  type HistoricalMatch,
} from "@/lib/data/historical";
import {
  americanToDecimal,
  generateGlobalEvPredictions,
  HistoricalLambdaUnavailableError,
  translateTeamName,
  MARKET_BLEND_CONFIG,
  type MatchOdds,
  type MatchXgResolver,
  type Prediction,
} from "@/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  formResolverFrom,
  type FormResolver,
} from "@/lib/v4-predictor-server";
import { buildSlatePrices } from "@/lib/market-odds";
import { fetchLeagueRealOdds } from "@/lib/va/realOddsFetcher";
import { deriveWeek } from "@/lib/matchweek";
import {
  fetchEspnFixtures,
  priceFromBzzoiro,
} from "@/lib/v4-predictor-sources";
import { NextResponse } from "next/server";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { settleAutoRouteResults, syncAutoRoutePredictions } from "@/lib/v4-predictor/autoPersistence";

export const dynamic = "force-dynamic";

try {
  dns.setDefaultResultOrder?.("ipv4first");
  const tlsExt = tls as unknown as {
    getCACertificates?: (type?: string) => string[];
    setDefaultCACertificates?: (certs: string[]) => void;
  };
  if (tlsExt.getCACertificates && tlsExt.setDefaultCACertificates) {
    tlsExt.setDefaultCACertificates([
      ...tlsExt.getCACertificates("default"),
      ...tlsExt.getCACertificates("system"),
    ]);
  }
} catch {
  // Ignore on runtimes without custom CA hooks.
}

function parseWeekParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 38) return NaN;
  return parsed;
}

/** Only a provider post state with two valid scores is a verified result. */
function postActual(fx: espn.FixtureLite): [number, number] | null {
  const homeScore = parseNonNegativeIntegerScore(fx.home.score);
  const awayScore = parseNonNegativeIntegerScore(fx.away.score);
  return fx.state === "post" && homeScore !== null && awayScore !== null
    ? [homeScore, awayScore]
    : null;
}

const SEASONS_BACK = 4;
/** Rolling-form window: the last 5 matches, matching the "last 5 matchweeks". */
const FORM_WINDOW_MATCHES = 5;
const EPL_SEASON_FIXTURES = 20 * 19; // Each club hosts the other 19 once.
const XG_HISTORY_TTL_MS = 60 * 60_000;
const openfootballSeasonCache = new Map<string, { at: number; matches: HistoricalMatch[] }>();

async function loadOpenfootballSeason(season: string): Promise<HistoricalMatch[]> {
  const cached = openfootballSeasonCache.get(season);
  if (cached && Date.now() - cached.at < XG_HISTORY_TTL_MS) return cached.matches;

  try {
    const { matches, notes } = await loadMatchesFromOpenfootball("eng.1", [season]);
    if (!notes.length && matches.length === EPL_SEASON_FIXTURES) {
      openfootballSeasonCache.set(season, { at: Date.now(), matches });
      return matches;
    }
    // Keep partial in-progress/current-season results for this request, but
    // retry next time; only a verified complete season is cached.
    return cached?.matches ?? matches;
  } catch {
    return cached?.matches ?? [];
  }
}

/**
 * Engine xG for the slate: the Maher-style attack/defence model rebuilt from
 * completed matches before the first kickoff. Production global EV fails closed
 * when this resolver is unavailable; it never substitutes flat V2 picks.
 */
async function buildMatchXgResolver(cutoffIso: string): Promise<MatchXgResolver | null> {
  const built = await buildSlateContext(cutoffIso);
  return built?.xg ?? null;
}

interface SlateContext {
  xg: MatchXgResolver | null;
  form: FormResolver;
}

/**
 * Everything the refactor needs from history, built once per request from the
 * same strictly pre-kickoff slice:
 *
 *  · the xG resolver (goals-based attack/defence λ, optional decay)
 *  · the rolling form table (points, winless streak, and optional source-reported xG)
 *
 * The form table feeds Slump Detection and the Snipe xG override only when
 * source-reported xG exists. Live OpenFootball history is score-only, so those
 * xG-specific form checks have no observations on this route; nothing is imputed.
 */
async function buildSlateContext(cutoffIso: string): Promise<SlateContext | null> {
  const kickoff = new Date(cutoffIso);
  if (!Number.isFinite(kickoff.getTime())) return null;

  // Load the current season plus four prior seasons from OpenFootball. The
  // current season may be incomplete; only completed rows are parsed, and
  // same-day rows are excluded because its schedule dates may not include times.
  const [currentSeason, ...priorSeasons] = seasonCodes(kickoff, SEASONS_BACK + 1).reverse();
  const [currentHistory, ...priorHistory] = await Promise.all(
    [currentSeason, ...priorSeasons].map(loadOpenfootballSeason),
  );
  const cutoffDay = cutoffIso.slice(0, 10);
  const currentHistoryBefore = currentHistory.filter((match) => match.matchDate.slice(0, 10) < cutoffDay);
  const history = [
    ...matchesBefore(priorHistory.flat(), cutoffIso),
    ...currentHistoryBefore,
  ];

  // Rolling form is built from whatever history exists — it degrades to an empty
  // table rather than disabling the whole refactor when a prior season is thin,
  // because form is per-side and needs far less data than the λ model.
  const form = formResolverFrom(buildFormTable({ history, window: FORM_WINDOW_MATCHES }));

  // If a prior season is missing, do not fit λ to an incomplete window. The
  // global-EV caller will surface xg_unavailable instead of restoring tier picks.
  if (priorHistory.some((matches) => matches.length === 0)) return { xg: null, form };

  const xg = createMatchXgResolver({
    history,
    leagueSlug: "eng.1",
    onlyRelevant: false,
    now: cutoffIso,
  });
  return { xg, form };
}

/**
 * Resolve one approved 1X2 price for each fixture, in this priority order:
 *   1. The Odds API — free-tier supported h2h markets, fetched once for the league.
 *   2. Bzzoiro consensus — free-key aggregate, explicitly not a bookmaker quote.
 *   3. ESPN — the fixture feed's own embedded moneyline, when present.
 *
 * The historical football-data.co.uk odds fields are intentionally not used
 * here. A missing price stays null; the market overlay never invents one.
 */
async function resolveSlateOdds(
  fixtures: readonly espn.FixtureLite[],
  names: readonly { home: string; away: string }[],
): Promise<(MatchOdds | null)[]> {
  if (fixtures.length === 0) return [];

  const fromEspn: (MatchOdds | null)[] = fixtures.map((fx) => {
    const home = americanToDecimal(fx.odds?.homeML);
    const draw = americanToDecimal(fx.odds?.drawML);
    const away = americanToDecimal(fx.odds?.awayML);
    if (home === null || draw === null || away === null) return null;
    return { home, draw, away };
  });

  const earliestKickoff = (() => {
    let earliest: Date | null = null;
    for (const fx of fixtures) {
      const at = Date.parse(fx.date);
      if (!Number.isFinite(at)) continue;
      if (earliest === null || at < earliest.getTime()) earliest = new Date(at);
    }
    return earliest;
  })();

  const toMatchOdds = (prices: (MatchOdds | null)[]): (MatchOdds | null)[] =>
    prices.map((price) => (price === null ? null : { home: price.home, draw: price.draw, away: price.away }));

  let fromApi: (MatchOdds | null)[] = fixtures.map(() => null);
  try {
    const rows = await fetchLeagueRealOdds("eng.1", earliestKickoff);
    if (rows.length > 0) {
      const fixtureTargets = names.map((target, index) => ({
        ...target,
        kickoffAt: fixtures[index]?.date ?? "",
      }));
      fromApi = toMatchOdds(buildSlatePrices(rows, fixtureTargets));
    }
  } catch (error) {
    console.log(`[v4-predictor] Odds API price lookup failed: ${String(error)}`);
  }

  // Preserve the documented order: The Odds API, Bzzoiro consensus, then ESPN.
  // A fixture-level ESPN quote must not bypass an available Bzzoiro consensus price.
  const stillUnpriced = names.map((_, i) => fromApi[i] === null);
  let bzzoiroPriced = 0;
  let fromBzzoiro: (MatchOdds | null)[] = names.map(() => null);
  if (stillUnpriced.some(Boolean) && (process.env.BZOOIRO_KEY ?? "").trim().length > 0) {
    fromBzzoiro = await Promise.all(
      fixtures.map(async (fx, i) => {
        if (!stillUnpriced[i]) return null;
        const triple = await priceFromBzzoiro({
          date: fx.date,
          home: { name: fx.home.name },
          away: { name: fx.away.name },
        });
        if (triple === null) return null;
        bzzoiroPriced += 1;
        return triple;
      }),
    );
  }

  const resolved = names.map((_, i) => fromApi[i] ?? fromBzzoiro[i] ?? fromEspn[i]);
  const count = (list: (MatchOdds | null)[]) => list.filter((price) => price !== null).length;
  console.log(
    `[v4-predictor] slate odds: ${count(resolved)}/${resolved.length} priced ` +
      `(odds-api ${count(fromApi)}, bzzoiro-consensus ${bzzoiroPriced}, espn ${count(fromEspn)})`,
  );
  return resolved;
}

export async function GET(request: Request) {
  const rawWeek = new URL(request.url).searchParams.get("week");
  const requestedWeek = parseWeekParam(rawWeek);
  if (Number.isNaN(requestedWeek)) {
    return NextResponse.json(
      { error: "Invalid week parameter. Expected an integer between 1 and 38." },
      { status: 400 },
    );
  }

  try {
    // Resolve the week server-side so every client agrees on it. An explicit
    // `?week=` always wins; otherwise walk forward from the live schedule.
    const derived = requestedWeek === null ? await deriveWeek(new Date()) : requestedWeek;
    if (derived === null) {
      // The week is genuinely unknown (schedule and results both unreadable).
      // Say so rather than inventing a round — a confident wrong week is what
      // pinned the app to MW11 for three weeks.
      return NextResponse.json(
        { error: "week_unavailable", message: "Could not determine the current matchweek." },
        { status: 503 },
      );
    }
    let week = derived;
    const primary = await fetchEspnFixtures(week);
    let rawFixtures = primary.fixtures;
    let hasMatchweeks = rawFixtures.some((f) => typeof f.matchweek === "number");
    let forWeek = hasMatchweeks
      ? rawFixtures.filter((f) => f.matchweek === week)
      : rawFixtures;

    // Walk forward: a week can be resolved from the schedule yet still yield an
    // empty slate (a postponed round, or a source that lags). Advance rather
    // than showing the user a blank screen, stopping at the season boundary.
    if (requestedWeek === null) {
      let probe = week;
      while (forWeek.length === 0 && probe < 38) {
        probe += 1;
        rawFixtures = await espn.fetchScoreboard("eng.1", undefined, probe);
        hasMatchweeks = rawFixtures.some((f) => typeof f.matchweek === "number");
        const candidate = hasMatchweeks
          ? rawFixtures.filter((f) => f.matchweek === probe)
          : rawFixtures;
        if (candidate.length > 0) {
          week = probe;
          forWeek = candidate;
          break;
        }
      }
    }

    // Production fixtures and completed results come from ESPN/OpenFootball.
    // The restricted Football-Data.co.uk CSV archive is not fetched here.
    const slate = forWeek;

    // Every fixture source failed. Returning an empty 200 here would render a
    // blank slate that looks like "no matches this week" — the same class of
    // confident falsehood as the hardcoded MW11. Surface the outage instead.
    if (slate.length === 0 && !primary.attempt.ok) {
      return NextResponse.json(
        {
          error: "Failed to fetch",
          message: `No fixture source answered for matchweek ${week}.`,
        },
        { status: 500 },
      );
    }

    const sorted = [...slate].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );

    const v2Fixtures = sorted.map((fx) => ({
      home: translateTeamName(fx.home.name),
      away: translateTeamName(fx.away.name),
    }));
    const context = sorted.length ? await buildSlateContext(sorted[0].date) : null;
    // Production is the normalized global-EV model, not the legacy tier tree.
    // If historical λ cannot be built, fail closed rather than silently
    // restoring the old picks (which would make the leaderboard unauditable).
    let predictions: Prediction[];
    try {
      predictions = generateGlobalEvPredictions(
        v2Fixtures,
        context?.xg ?? null,
      );
    } catch (error) {
      if (error instanceof HistoricalLambdaUnavailableError) {
        // A saved forecast is still scoreable even if a later λ rebuild is
        // unavailable. Settle from provider results, never from a tier fallback.
        await settleAutoRouteResults({
          week,
          fixtures: sorted.map((fx, index) => ({
            home: v2Fixtures[index].home,
            away: v2Fixtures[index].away,
            kickoffAt: fx.date,
            state: fx.state,
          })),
          actuals: sorted.map(postActual),
          now: new Date(),
        });
        return NextResponse.json(
          { error: "xg_unavailable", message: error.message },
          { status: 503 },
        );
      }
      throw error;
    }

    // Market prices are informational only on this route. In particular, an
    // enabled legacy blend must never overwrite the global-EV choice.
    let slateOdds: (MatchOdds | null)[] = sorted.map(() => null);
    if (MARKET_BLEND_CONFIG.enabled) {
      slateOdds = await resolveSlateOdds(sorted, v2Fixtures);
    }

    const result = sorted.map((fx, index) => {
      const { home: homeName, away: awayName } = v2Fixtures[index];
      const pick = predictions[index];

      const actual = postActual(fx);

      // Per-side form. The resolvers are already built above for the engine, so
      // exposing them costs nothing and lets the UI show the evidence behind a
      // pick instead of only its conclusion. `null` means "no form sample",
      // which is different from "no form field" — the UI renders `—` with a
      // reason rather than hiding the column.
      const formOf = (team: string) => {
        const f = context?.form ? context.form(index, team) : null;
        if (!f || f.n <= 0) return null;
        return {
          recent: f.recent.slice(0, 5),
          points: f.points,
          ppg: Number(f.ppg.toFixed(2)),
          winless: f.winless,
          xgFor: f.xgFor === null ? null : Number(f.xgFor.toFixed(2)),
          xgAgainst: f.xgAgainst === null ? null : Number(f.xgAgainst.toFixed(2)),
        };
      };

      return {
        home: { name: homeName, logo: fx.home.logo ?? null },
        away: { name: awayName, logo: fx.away.logo ?? null },
        state: fx.state,
        actual,
        prediction: pick.Prediction,
        category: pick.Category,
        targetPts: pick.Target_Pts,
        form: { home: formOf(homeName), away: formOf(awayName) },
        // Prices are display-only here; they never replace the EV pick.
        market: slateOdds[index] ?? null,
      };
    });

    // The route is the trusted writer: only server-generated predictions and
    // provider-verified post-match scores are passed to this synchronizer.
    await syncAutoRoutePredictions({
      week,
      fixtures: sorted.map((fx, index) => ({
        home: v2Fixtures[index].home,
        away: v2Fixtures[index].away,
        kickoffAt: fx.date,
        state: fx.state,
      })),
      predictions,
      actuals: result.map((row) => row.actual),
      now: new Date(),
    });

    return NextResponse.json({ week, fixtures: result });
  } catch (error) {
    if (error instanceof HistoricalLambdaUnavailableError) {
      return NextResponse.json(
        { error: "xg_unavailable", message: error.message },
        { status: 503 },
      );
    }
    console.error("V4 auto predictor failed", error);
    return NextResponse.json({ error: "Failed to fetch" }, { status: 500 });
  }
}
