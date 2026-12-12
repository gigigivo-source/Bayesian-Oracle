/**
 * Historical MW12 slate dump — V4 Predictor (Paradigm B), run headless.
 *
 * This is a manually invoked research replay, not a mirror of the current
 * production route. It preserves the CSV-backed 2026-27 analysis workflow below;
 * the live route uses ESPN/OpenFootball and does not fetch Football-Data CSVs.
 *
 *   fixtures  openfootball/football.json 2026-27/en.1.json, "Matchday 12"
 *             (ESPN's scoreboard is the route's primary fixture source, but it
 *             is unreachable from a sandbox that can only reach GitHub — the
 *             route's own ESPN-outage path is the openfootball schedule, which
 *             is what this script uses)
 *   history   openfootball 2022-23 … 2025-26  +  the 2026-27 results CSV
 *             (FTHG/FTAG, plus real HxG/AxG), strictly before MW12's first
 *             kickoff — so nothing after the cutoff leaks into the forecast
 *   engine    generateV2Predictions + the shared xG/form resolvers
 *
 * Usage: npx tsx scripts/mw12-predictions.ts [week]
 */
import {
  loadMatchesFromOpenfootball,
  matchesBefore,
  parseHistoricalDate,
  seasonCodes,
  type HistoricalMatch,
} from "../src/lib/data/historical";
import { parseCsv } from "../src/lib/data/sources/githubDatasets";
import {
  generateV2Predictions,
  translateTeamName,
  V4_LIVE_CONFIG,
  type MatchXgResolver,
} from "../src/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  formResolverFrom,
  type FormResolver,
  type XgHistoryMatch,
} from "../src/lib/v4-predictor-server";

const LEAGUE = "eng.1";
const RESULTS_CSV_SEASON = "2026-27";
const RESULTS_CSV_API_URL =
  "https://api.github.com/repos/brysonhen/football_matchup_predictor/contents/data/raw/pl/E0_2627.csv";
const SEASONS_BACK = 4;
const FORM_WINDOW_MATCHES = 5;

interface CompletedMatchResult {
  homeGoals: number;
  awayGoals: number;
  isoDate: string | null;
  homeXg: number | null;
  awayXg: number | null;
}

async function loadCompletedEplResults(): Promise<Map<string, CompletedMatchResult> | null> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const response = await fetch(RESULTS_CSV_API_URL, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.warn(`[mw12] results CSV HTTP ${response.status}`);
    return null;
  }
  const rows = parseCsv((await response.text()).replace(/^\uFEFF/, ""));
  if (rows.length < 2) return null;
  const header = rows[0];
  const idx = (name: string) => header.indexOf(name);
  const [divIdx, dateIdx, timeIdx, homeIdx, awayIdx, fthgIdx, ftagIdx] = [
    "Div", "Date", "Time", "HomeTeam", "AwayTeam", "FTHG", "FTAG",
  ].map(idx);
  const hxgIdx = idx("HxG");
  const axgIdx = idx("AxG");

  const readXg = (column: number, row: string[]): number | null => {
    if (column < 0) return null;
    const raw = (row[column] ?? "").trim();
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
      !home || !away || row[fthgIdx] === "" || row[ftagIdx] === "" ||
      !Number.isInteger(homeGoals) || !Number.isInteger(awayGoals) ||
      homeGoals < 0 || awayGoals < 0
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
  return map;
}

function csvHistoryBefore(results: Map<string, CompletedMatchResult> | null, cutoffIso: string) {
  if (!results) return [];
  const cutoff = Date.parse(cutoffIso);
  if (!Number.isFinite(cutoff)) return [];
  const out: XgHistoryMatch[] = [];
  for (const [key, result] of results) {
    if (!result.isoDate || Date.parse(result.isoDate) >= cutoff) continue;
    const [home, away] = key.split("|");
    if (!home || !away) continue;
    out.push({
      homeTeam: home,
      awayTeam: away,
      matchDate: result.isoDate,
      homeGoals: result.homeGoals,
      awayGoals: result.awayGoals,
      leagueSlug: LEAGUE,
      homeXg: result.homeXg,
      awayXg: result.awayXg,
    });
  }
  return out;
}

async function loadPriorSeason(season: string): Promise<HistoricalMatch[]> {
  try {
    const { matches } = await loadMatchesFromOpenfootball(LEAGUE, [season]);
    return matches;
  } catch (error) {
    console.warn(`[mw12] prior season ${season} failed: ${String(error)}`);
    return [];
  }
}

async function buildSlateContext(cutoffIso: string) {
  const kickoff = new Date(cutoffIso);
  const [season, ...priorSeasons] = seasonCodes(kickoff, SEASONS_BACK + 1).reverse();
  console.log(`[mw12] history seasons: ${priorSeasons.join(", ")}${season === RESULTS_CSV_SEASON ? " + results CSV" : ""}`);

  const priorHistory = await Promise.all(priorSeasons.map(loadPriorSeason));
  const results = season === RESULTS_CSV_SEASON ? await loadCompletedEplResults() : null;
  if (!results) console.warn("[mw12] results CSV unavailable — 2026-27 form will be missing");

  // The openfootball loader drops xG; the CSV layer supplies real HxG/AxG.
  const history: XgHistoryMatch[] = [
    ...matchesBefore(priorHistory.flat(), cutoffIso),
    ...csvHistoryBefore(results, cutoffIso),
  ];
  console.log(
    `[mw12] history rows before ${cutoffIso}: ${history.length} ` +
      `(${history.filter((m) => m.homeXg != null && m.awayXg != null).length} with real xG)`,
  );

  const form: FormResolver = formResolverFrom(buildFormTable({ history, window: FORM_WINDOW_MATCHES }));
  const complete = !priorHistory.some((matches) => matches.length === 0);
  const xg: MatchXgResolver | null = complete
    ? createMatchXgResolver({ history, leagueSlug: LEAGUE, onlyRelevant: false, now: cutoffIso })
    : null;
  if (!complete) console.warn("[mw12] a prior season was empty — xG resolver disabled (flat V2 path)");
  return { xg, form };
}

/**
 * "Matchday 12" rows straight from the openfootball JSON.
 *
 * `loadMatchesFromOpenfootball` keeps only played matches and discards the
 * round label, so the schedule is read here raw — the same
 * `api.github.com/repos/<repo>/contents/<season>/<code>.json` file the route's
 * ESPN-outage fallback resolves through.
 */
async function loadSlate(week: number) {
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json")
    .replace(/^\/+|\/+$/g, "");
  const url = `https://api.github.com/repos/${repo}/contents/${RESULTS_CSV_SEASON}/en.1.json`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`openfootball schedule HTTP ${response.status}`);
  const payload = (await response.json()) as {
    matches?: Array<{ round?: string; date?: string; time?: string; team1?: string; team2?: string }>;
  };
  const rows = (payload.matches ?? []).filter((row) => {
    const match = /(\d+)/.exec(String(row.round ?? ""));
    return match ? Number(match[1]) === week : false;
  });
  if (rows.length === 0) return [];
  return rows
    .map((row) => ({
      home: translateTeamName(row.team1 ?? ""),
      away: translateTeamName(row.team2 ?? ""),
      date: `${row.date}T${/^\d{2}:\d{2}$/.test(row.time ?? "") ? row.time : "15:00"}:00Z`,
    }))
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

async function main() {
  const week = Number(process.argv[2] ?? 12);
  const slate = await loadSlate(week);
  if (slate.length === 0) {
    console.error(`[mw12] no fixtures found for matchweek ${week}`);
    process.exit(1);
  }
  const kickoff = slate[0].date;
  console.log(`[mw12] matchweek ${week}: ${slate.length} fixtures, first kickoff ${kickoff}\n`);

  const context = await buildSlateContext(kickoff);
  const predictions = generateV2Predictions(
    slate.map(({ home, away }) => ({ home, away })),
    context.xg,
    V4_LIVE_CONFIG,
    context.form,
  );

  const lines: string[] = [];
  slate.forEach((fixture, i) => {
    const pick = predictions[i];
    const formOf = (team: string) => {
      const f = context.form ? context.form(i, team) : null;
      if (!f || f.n <= 0) return "—";
      return `${f.recent.slice(0, 5).join("")} · ${f.ppg.toFixed(2)} ppg · ${f.winless} winless`;
    };
    lines.push(
      `| ${fixture.home} vs ${fixture.away} | ${pick.Prediction} | ${pick.Category} | ${pick.Target_Pts} |`,
    );
    console.log(
      `${i + 1}. ${fixture.home} vs ${fixture.away}\n` +
        `   → ${pick.Prediction}  [${pick.Category}]  target ${pick.Target_Pts} pts\n` +
        `   form  ${fixture.home}: ${formOf(fixture.home)}\n` +
        `         ${fixture.away}: ${formOf(fixture.away)}`,
    );
  });

  console.log(`\n| Match | Prediction | Category | Target pts |`);
  console.log(`| --- | --- | --- | --- |`);
  for (const line of lines) console.log(line);
  console.log(
    `\n[mw12] slate target total: ${predictions.reduce((sum, p) => sum + p.Target_Pts, 0)} pts`,
  );
}

main().catch((error) => {
  console.error("[mw12] failed:", error);
  process.exit(1);
});
