import dns from "node:dns";
import tls from "node:tls";
import * as espn from "@/lib/espn";
import {
  loadMatchesFromOpenfootball,
  matchesBefore,
  parseHistoricalDate,
  seasonCodes,
  seasonOf,
  type HistoricalMatch,
} from "@/lib/data/historical";
import { parseCsv } from "@/lib/data/sources/githubDatasets";
import {
  americanToDecimal,
  applyMarketBlend,
  generateV2Predictions,
  translateTeamName,
  MARKET_BLEND_CONFIG,
  V4_LIVE_CONFIG,
  type MatchOdds,
  type MatchXgResolver,
} from "@/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  formResolverFrom,
  type FormResolver,
} from "@/lib/v4-predictor-server";
import { buildSlatePrices } from "@/lib/market-odds";
import { fetchLeagueRealOdds, type RealBookOdds } from "@/lib/va/realOddsFetcher";
import { fetchUpcomingFixtureOdds } from "@/lib/football-data-fixtures";
import { deriveWeek } from "@/lib/matchweek";
import {
  fetchEspnFixtures,
  footballDataRowsToFixtures,
  mergeFixtures,
  priceFromBzzoiro,
} from "@/lib/v4-predictor-sources";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const RESULTS_CSV_SEASON = "2026-27";
const RESULTS_CSV_API_URL =
  "https://api.github.com/repos/brysonhen/football_matchup_predictor/contents/data/raw/pl/E0_2627.csv";
const RESULTS_TTL_MS = 30 * 60_000;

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

interface CompletedMatchResult {
  homeGoals: number;
  awayGoals: number;
  isoDate: string | null;
  /** Real home xG (`HxG`), when the CSV provides it. */
  homeXg: number | null;
  /** Real away xG (`AxG`). */
  awayXg: number | null;
}

let cachedResults: { at: number; map: Map<string, CompletedMatchResult> } | null = null;

function parseWeekParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 38) return NaN;
  return parsed;
}

async function loadCompletedEplResults(): Promise<Map<string, CompletedMatchResult> | null> {
  if (cachedResults && Date.now() - cachedResults.at < RESULTS_TTL_MS) {
    return cachedResults.map;
  }
  try {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    const response = await fetch(RESULTS_CSV_API_URL, {
      headers: {
        Accept: "application/vnd.github.raw+json",
        "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const rows = parseCsv((await response.text()).replace(/^\uFEFF/, ""));
    if (rows.length < 2) return null;
    const header = rows[0];
    const divIdx = header.indexOf("Div");
    const dateIdx = header.indexOf("Date");
    const timeIdx = header.indexOf("Time");
    const homeIdx = header.indexOf("HomeTeam");
    const awayIdx = header.indexOf("AwayTeam");
    const fthgIdx = header.indexOf("FTHG");
    const ftagIdx = header.indexOf("FTAG");
    // Real per-match expected goals. Optional: older seasons and some files omit
    // them, in which case the refactor degrades to goals-only form.
    const hxgIdx = header.indexOf("HxG");
    const axgIdx = header.indexOf("AxG");
    if (homeIdx < 0 || awayIdx < 0 || fthgIdx < 0 || ftagIdx < 0) return null;
    const readXg = (idx: number, row: string[]): number | null => {
      if (idx < 0) return null;
      const raw = (row[idx] ?? "").trim();
      if (raw === "") return null;
      const value = Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : null;
    };

    const map = new Map<string, CompletedMatchResult>();
    for (const row of rows.slice(1)) {
      if (divIdx >= 0 && row[divIdx] && row[divIdx] !== "E0") continue;
      const home = translateTeamName(row[homeIdx] ?? "");
      const away = translateTeamName(row[awayIdx] ?? "");
      const homeGoals = Number(row[fthgIdx]);
      const awayGoals = Number(row[ftagIdx]);
      if (
        !home ||
        !away ||
        row[fthgIdx] === "" ||
        row[ftagIdx] === "" ||
        !Number.isInteger(homeGoals) ||
        !Number.isInteger(awayGoals) ||
        homeGoals < 0 ||
        awayGoals < 0
      ) {
        continue;
      }
      const dayIso = dateIdx >= 0 ? parseHistoricalDate(row[dateIdx]) : null;
      const rawTime = timeIdx >= 0 ? (row[timeIdx] ?? "").trim() : "";
      const hhmm = /^\d{2}:\d{2}$/.test(rawTime) ? rawTime : "15:00";
      const isoDate = dayIso ? `${dayIso.slice(0, 10)}T${hhmm}:00Z` : null;
      map.set(`${home}|${away}`, {
        homeGoals,
        awayGoals,
        isoDate,
        homeXg: readXg(hxgIdx, row),
        awayXg: readXg(axgIdx, row),
      });
    }
    cachedResults = { at: Date.now(), map };
    return map;
  } catch {
    return null;
  }
}

async function backfillOpenfootballResults(
  fixtures: espn.FixtureLite[],
): Promise<espn.FixtureLite[]> {
  const now = Date.now();
  const needsBackfill = (fx: espn.FixtureLite) =>
    fx.id.startsWith("openfootball:") &&
    fx.state !== "post" &&
    Date.parse(fx.date) < now &&
    seasonOf(fx.date) === RESULTS_CSV_SEASON;
  if (!fixtures.some(needsBackfill)) return fixtures;

  const results = await loadCompletedEplResults();
  if (!results) return fixtures;

  return fixtures.map((fx) => {
    if (!needsBackfill(fx)) return fx;
    const key = `${translateTeamName(fx.home.name)}|${translateTeamName(fx.away.name)}`;
    const settled = results.get(key);
    if (!settled) return fx;
    return {
      ...fx,
      date: settled.isoDate ?? fx.date,
      state: "post",
      statusDetail: "FT",
      home: { ...fx.home, score: String(settled.homeGoals) },
      away: { ...fx.away, score: String(settled.awayGoals) },
    };
  });
}

const SEASONS_BACK = 4;
/** Rolling-form window: the last 5 matches, matching the "last 5 matchweeks". */
const FORM_WINDOW_MATCHES = 5;
const EPL_SEASON_FIXTURES = 20 * 19; // Each club hosts the other 19 once.
const XG_HISTORY_TTL_MS = 60 * 60_000;
const priorSeasonCache = new Map<string, { at: number; matches: HistoricalMatch[] }>();

async function loadPriorSeason(season: string): Promise<HistoricalMatch[]> {
  const cached = priorSeasonCache.get(season);
  if (cached && Date.now() - cached.at < XG_HISTORY_TTL_MS) return cached.matches;

  try {
    const { matches, notes } = await loadMatchesFromOpenfootball("eng.1", [season]);
    if (!notes.length && matches.length === EPL_SEASON_FIXTURES) {
      priorSeasonCache.set(season, { at: Date.now(), matches });
      return matches;
    }
    // A readable season file may still be incomplete. Prefer the last full
    // season; otherwise use the available rows once, without caching them.
    return cached?.matches ?? matches;
  } catch {
    return cached?.matches ?? [];
  }
}

/** Completed matches strictly before `cutoffIso`, from the CSV results map. */
function csvHistoryBefore(
  results: Map<string, CompletedMatchResult> | null,
  cutoffIso: string,
) {
  if (!results) return [];
  const cutoff = Date.parse(cutoffIso);
  if (!Number.isFinite(cutoff)) return [];
  const history: Array<{
    homeTeam: string;
    awayTeam: string;
    matchDate: string;
    homeGoals: number;
    awayGoals: number;
    leagueSlug: string;
    homeXg: number | null;
    awayXg: number | null;
  }> = [];
  for (const [key, result] of results) {
    if (!result.isoDate) continue;
    if (Date.parse(result.isoDate) >= cutoff) continue;
    const [home, away] = key.split("|");
    if (!home || !away) continue;
    history.push({
      homeTeam: home,
      awayTeam: away,
      matchDate: result.isoDate,
      homeGoals: result.homeGoals,
      awayGoals: result.awayGoals,
      leagueSlug: "eng.1",
      homeXg: result.homeXg,
      awayXg: result.awayXg,
    });
  }
  return history;
}

/**
 * Engine xG for the slate: the Maher-style attack/defence model rebuilt from
 * completed matches before the first kickoff. Missing history degrades the
 * xG-aware Locks back to their flat V2 lines — never to fabricated odds.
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
 *  · the rolling form table (points, winless streak, and **real** HxG/AxG)
 *
 * The form table is what Slump Detection and the Snipe xG override read, so the
 * real xG columns now reach the prediction path for the first time.
 */
async function buildSlateContext(cutoffIso: string): Promise<SlateContext | null> {
  const kickoff = new Date(cutoffIso);
  if (!Number.isFinite(kickoff.getTime())) return null;

  // seasonCodes ends with the slate's season. Skip it and replay the four
  // previous seasons newest first, in the same order as backtest-local.ts.
  const [season, ...priorSeasons] = seasonCodes(kickoff, SEASONS_BACK + 1).reverse();
  const priorHistory = await Promise.all(priorSeasons.map(loadPriorSeason));
  const results = season === RESULTS_CSV_SEASON ? await loadCompletedEplResults() : null;

  const history = [
    ...matchesBefore(priorHistory.flat(), cutoffIso),
    ...csvHistoryBefore(results, cutoffIso),
  ];

  // Rolling form is built from whatever history exists — it degrades to an empty
  // table rather than disabling the whole refactor when a prior season is thin,
  // because form is per-side and needs far less data than the λ model.
  const form = formResolverFrom(buildFormTable({ history, window: FORM_WINDOW_MATCHES }));

  // If a prior season is missing, fall back to the flat V2 xG path (as before)
  // rather than fitting λ to an incomplete window.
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
 * Expand football-data fixture rows into the flat bookmaker rows the shared
 * odds bridge understands, so one matcher and one de-vig path serve every
 * source. Each row already carries a complete three-way line, so the expansion
 * is purely mechanical.
 */
function fixtureOddsToBookRows(
  rows: readonly { homeTeam: string; awayTeam: string; home: number | null; draw: number | null; away: number | null; source: string }[],
): RealBookOdds[] {
  const out: RealBookOdds[] = [];
  for (const row of rows) {
    if (row.home === null || row.draw === null || row.away === null) continue;
    const base = {
      fixtureHome: row.homeTeam,
      fixtureAway: row.awayTeam,
      bookmaker: `football-data-${row.source}`,
      marketLabel: "h2h" as const,
      line: null,
    };
    out.push(
      { ...base, selection: "Home", odds: row.home },
      { ...base, selection: "Draw", odds: row.draw },
      { ...base, selection: "Away", odds: row.away },
    );
  }
  return out;
}

/**
 * Resolve a market price for every fixture on the slate.
 *
 * Three sources, in order of preference:
 *   1. football-data.co.uk `fixtures.csv` — free, no key. Same publisher, same
 *      `B365` book and same decimal odds as the season CSVs the +780 backtest
 *      ran on, so live pricing matches the model it was tuned against. This is
 *      the default source precisely because it needs no account.
 *   2. The Odds API (`realOddsFetcher`) — sharper books, but needs a key; used
 *      when one is configured and the free source could not price a fixture.
 *   3. ESPN scoreboard moneylines — last resort, and only populated when ESPN
 *      returns odds for the request.
 *
 * All three fail soft. A fixture that no source can price stays `null`, and
 * `applyMarketBlend` leaves it on the engine's own pick — the blend was
 * designed for exactly that and never fabricates a price.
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

  // 1. football-data.co.uk — free, keyless, and the same book as the backtest.
  // Start with one explicit empty slot per fixture: [] makes `.some(null)` false,
  // and leaves `[i]` undefined, which used to suppress every configured fallback
  // when fixtures.csv returned no priced rows.
  let fromCsv: (MatchOdds | null)[] = fixtures.map(() => null);
  try {
    const rows = await fetchUpcomingFixtureOdds("eng.1");
    if (rows.length > 0) {
      fromCsv = toMatchOdds(buildSlatePrices(fixtureOddsToBookRows(rows), names));
    }
  } catch (error) {
    console.log(`[v4-predictor] football-data fixtures lookup failed: ${String(error)}`);
  }

  // 2. The Odds API, for whatever the free source could not price.
  let fromApi: (MatchOdds | null)[] = fixtures.map(() => null);
  if (fromCsv.some((price) => price === null)) {
    try {
      const rows = await fetchLeagueRealOdds("eng.1", earliestKickoff);
      if (rows.length > 0) fromApi = toMatchOdds(buildSlatePrices(rows, names));
    } catch (error) {
      console.log(`[v4-predictor] Odds API price lookup failed: ${String(error)}`);
    }
  }

  // 3. Bzzoiro consensus — per-fixture, only for what is still unpriced. It
  //    resolves by event id (two calls per fixture), so it runs last and only
  //    when the key is configured.
  const stillUnpriced = names.map((_, i) => fromCsv[i] === null && fromApi[i] === null && fromEspn[i] === null);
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

  // Per fixture: free CSV first, then the sharp API, then Bzzoiro, then ESPN.
  const resolved = names.map(
    (_, i) => fromCsv[i] ?? fromApi[i] ?? fromBzzoiro[i] ?? fromEspn[i],
  );
  const count = (list: (MatchOdds | null)[]) => list.filter((p) => p !== null).length;
  console.log(
    `[v4-predictor] slate odds: ${count(resolved)}/${resolved.length} priced ` +
      `(football-data ${count(fromCsv)}, odds-api ${count(fromApi)}, ` +
      `bzzoiro ${bzzoiroPriced}, espn ${count(fromEspn)})`,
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

    // Widen the slate from Football-Data. This is the leg that keeps the
    // predictor working during an ESPN outage: the same free, keyless file the
    // odds layer already reads also lists the fixtures themselves.
    //
    // Two modes, because `fixtures.csv` covers every division for the next few
    // days and blindly merging it would pull next week's matches into this one:
    //
    //   · slate empty  → the whole file is the round; take every E0 row.
    //   · slate partial → take only rows inside this round's date window whose
    //                     home or away team is already on the slate (a club
    //                     playing this week is playing this week).
    //
    // `mergeFixtures` de-duplicates on the unordered team pair, so widening can
    // only add matches and can never double-count one.
    let slate = forWeek;
    try {
      const rows = await fetchUpcomingFixtureOdds("eng.1");
      if (rows.length > 0) {
        let extra: espn.FixtureLite[];
        if (slate.length === 0) {
          extra = footballDataRowsToFixtures(rows, week);
        } else {
          const times = slate
            .map((fx) => Date.parse(fx.date))
            .filter((t) => Number.isFinite(t));
          const day = 24 * 60 * 60_000;
          const from = new Date(Math.min(...times) - day).toISOString().slice(0, 10);
          const to = new Date(Math.max(...times) + day).toISOString().slice(0, 10);
          const onSlate = new Set(
            slate.flatMap((fx) => [fx.home.name, fx.away.name]).map((n) => translateTeamName(n).toLowerCase()),
          );
          extra = footballDataRowsToFixtures(rows, week, { from, to }).filter(
            (fx) =>
              onSlate.has(translateTeamName(fx.home.name).toLowerCase()) ||
              onSlate.has(translateTeamName(fx.away.name).toLowerCase()),
          );
        }
        const merged = mergeFixtures(slate, extra);
        if (merged.length > slate.length) {
          console.log(
            `[v4-predictor] fixtures: widened slate ${slate.length} → ${merged.length} ` +
              `from football-data fixtures.csv (week ${week})`,
          );
          slate = merged;
        }
      }
    } catch (error) {
      console.log(`[v4-predictor] football-data fixture fallback failed: ${String(error)}`);
    }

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

    const enriched = await backfillOpenfootballResults(slate);
    const sorted = [...enriched].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );

    const v2Fixtures = sorted.map((fx) => ({
      home: translateTeamName(fx.home.name),
      away: translateTeamName(fx.away.name),
    }));
    const context = sorted.length ? await buildSlateContext(sorted[0].date) : null;
    const enginePredictions = generateV2Predictions(
      v2Fixtures,
      context?.xg ?? null,
      V4_LIVE_CONFIG,
      context?.form ?? null,
    );
    // Market overlay — gated on MARKET_BLEND_CONFIG.enabled.
    //
    // Measured: the blend is worth +810 points across four held-out seasons but
    // -230 on 2026-27, the season the competition is scored on, so it ships
    // OFF. The gate is deliberate rather than a bare `enabled: false` because
    // the odds lookup is a network call: skipping it entirely keeps a disabled
    // blend free at runtime instead of paying for prices nothing reads.
    //
    // Re-enabling is one flag in `MARKET_BLEND_CONFIG` — the plumbing below is
    // live and covered by tests, not dead code waiting to rot.
    let v2Predictions = enginePredictions;
    if (MARKET_BLEND_CONFIG.enabled) {
      const slateOdds = await resolveSlateOdds(sorted, v2Fixtures);
      v2Predictions = applyMarketBlend(enginePredictions, slateOdds, MARKET_BLEND_CONFIG);
    }

    const result = sorted.map((fx, index) => {
      const { home: homeName, away: awayName } = v2Fixtures[index];
      const pick = v2Predictions[index];

      const homeScore = fx.home.score;
      const awayScore = fx.away.score;
      const hasScore =
        homeScore !== null &&
        homeScore !== "" &&
        awayScore !== null &&
        awayScore !== "";
      const actual =
        fx.state === "post" &&
        hasScore &&
        Number.isFinite(Number(homeScore)) &&
        Number.isFinite(Number(awayScore))
          ? [Number(homeScore), Number(awayScore)]
          : null;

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
        // The market overlay is gated off (`MARKET_BLEND_CONFIG.enabled`), so no
        // prices are fetched and there is genuinely nothing to show. Reported
        // explicitly as null-with-reason rather than omitted, so the UI can
        // state why the column is empty instead of silently dropping it.
        market: null,
      };
    });

    return NextResponse.json({ week, fixtures: result });
  } catch (error) {
    console.error("V4 auto predictor failed", error);
    return NextResponse.json({ error: "Failed to fetch" }, { status: 500 });
  }
}
