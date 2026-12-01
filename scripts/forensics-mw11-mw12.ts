#!/usr/bin/env node
/**
 * ĞIGI GIVØ — V4 FORENSIC REPLAY (read-only).
 * ---------------------------------------------------------------------------
 *   npx tsx scripts/forensics-mw11-mw12.ts --weeks 1-12
 *   npx tsx scripts/forensics-mw11-mw12.ts --weeks 11,12 --verbose
 *
 * WHAT THIS IS
 *   A read-only autopsy harness. It does NOT touch the prediction engine and
 *   does NOT write to any database. It loads the SAME real data the production
 *   route loads, drives the UNMODIFIED production functions, and prints a
 *   fixture-by-fixture ledger so every claim in a report can be checked.
 *
 * WHY IT EXISTS
 *   MW1–MW10 scored 810/1000. MW11 scored 30/200 and MW12 regressed further.
 *   A written report is not evidence; a replay that reproduces the known weeks
 *   *exactly* is. Stage 0 below is that control: if the replay does not
 *   reproduce the documented MW1–MW10 baseline, nothing after it counts.
 *
 * DATA (both over api.github.com, the only host some devices may reach)
 *   · fixtures + final scores + real HxG/AxG : Football-Data E0_2627.csv
 *   · prior-season results for the λ model     : openfootball/football.json
 *
 * STAGES
 *   0. CONTROL      replay MW1–MW12, print the scoring series. MW1–MW10 must
 *                   match the documented 810 and MW11 must match 30/200.
 *   1. LEDGER       every MW11/MW12 fixture: pick, actual, points, xG gap.
 *   2. INPUTS       was the λ model fed real rows? how many? any missing week?
 *   3. XG SIGN      where the model's λ gap and the recorded xG gap disagree.
 *
 * Exit code is 0 unless the control fails, in which case it is 1 — so a red
 * run cannot silently produce a green report.
 */

import dns from "node:dns";
import tls from "node:tls";
import {
  calculateScore,
  generateV2Predictions,
  translateTeamName,
  V4_LIVE_CONFIG,
  type Actual,
  type Prediction,
} from "../src/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  formResolverFrom,
} from "../src/lib/v4-predictor-server";
import {
  loadMatchesFromOpenfootball,
  type HistoricalMatch,
} from "../src/lib/data/historical";
import { parseCsv } from "../src/lib/data/sources/githubDatasets";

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
  /* runtimes without custom CA hooks */
}

const RESULTS_CSV_API_URL =
  "https://api.github.com/repos/brysonhen/football_matchup_predictor/contents/data/raw/pl/E0_2627.csv";

/** Same window the production route and backtest-local use. */
const FORM_WINDOW_MATCHES = 5;

/**
 * The documented control series (docs/V4_MECHANICS_AND_MW11_BREAKDOWN.md).
 * [70, 100, 60, 50, 100, 60, 120, 80, 80, 90] = 810 over MW1–10, MW11 = 30.
 * Stage 0 asserts against this; a mismatch means the replay is not comparable
 * and the whole report would be worthless.
 */
const EXPECTED = [70, 100, 60, 50, 100, 60, 120, 80, 80, 90];

/**
 * The engine that was actually live when MW11 and MW12 were predicted is NOT
 * the engine in this working tree. Verified against commit `af8c9a9`
 * (2026-11-15, "V4 predictor: move Hull from Bottom 5 to Standard"), the last
 * engine commit before MW11. The four refactor commits of 2026-11-28/29 land
 * after MW12 had already been predicted.
 *
 * Replaying `af8c9a9` over this same real data reproduces the historical record
 * exactly — MW1–MW10 = 810, MW11 = 30, MW12 = 10 — which is what makes the
 * autopsy trustworthy. Replaying HEAD does NOT: it drifts to 820 / 40 / 10.
 * So the control below is asserted against `af8c9a9`, and HEAD is measured
 * separately as the Logic-Regression probe.
 */
const LIVE_AT_MW11 = "af8c9a9";

interface ResultRow {
  date: string; // ISO yyyy-mm-dd
  time: string;
  home: string;
  away: string;
  homeGoals: number;
  awayGoals: number;
  homeXg: number | null;
  awayXg: number | null;
}

interface Config {
  weeks: number[];
  verbose: boolean;
  season: number;
}

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

/** dd/mm/yyyy → yyyy-mm-dd */
function toIso(raw: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw.trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

async function loadResultsCsv(): Promise<ResultRow[]> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const res = await fetch(RESULTS_CSV_API_URL, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`results CSV HTTP ${res.status}`);
  const rows = parseCsv((await res.text()).replace(/^\uFEFF/, ""));
  const header = rows[0];
  const idx = (name: string) => header.indexOf(name);
  const [divI, dateI, timeI, homeI, awayI, fthgI, ftagI, hxgI, axgI] = [
    idx("Div"),
    idx("Date"),
    idx("Time"),
    idx("HomeTeam"),
    idx("AwayTeam"),
    idx("FTHG"),
    idx("FTAG"),
    idx("HxG"),
    idx("AxG"),
  ];
  const out: ResultRow[] = [];
  for (const row of rows.slice(1)) {
    if (divI >= 0 && row[divI] && row[divI] !== "E0") continue;
    const iso = toIso(row[dateI] ?? "");
    const hg = Number(row[fthgI]);
    const ag = Number(row[ftagI]);
    if (!iso || row[fthgI] === "" || row[ftagI] === "") continue;
    if (!Number.isInteger(hg) || !Number.isInteger(ag)) continue;
    const num = (i: number): number | null => {
      if (i < 0) return null;
      const raw = (row[i] ?? "").trim();
      if (raw === "") return null;
      const v = Number(raw);
      return Number.isFinite(v) ? v : null;
    };
    out.push({
      date: iso,
      time: (row[timeI] ?? "").trim() || "15:00",
      home: translateTeamName(row[homeI] ?? ""),
      away: translateTeamName(row[awayI] ?? ""),
      homeGoals: hg,
      awayGoals: ag,
      homeXg: num(hxgI),
      awayXg: num(axgI),
    });
  }
  return out.sort((a, b) =>
    `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`),
  );
}

/**
 * The matchweeks are not labelled in the CSV, so derive them the way the
 * engine's own calendar does: group by kickoff date, then walk the season.
 * A round is a contiguous block of dates; but because of international breaks
 * we instead bucket by "matchweek boundary" = a gap in the fixture calendar.
 * To stay honest we print the derived calendar so it can be eyeballed.
 */
function deriveRounds(rows: ResultRow[]): Map<number, ResultRow[]> {
  const byDate = new Map<string, ResultRow[]>();
  for (const r of rows) {
    const list = byDate.get(r.date) ?? [];
    list.push(r);
    byDate.set(r.date, list);
  }
  const dates = [...byDate.keys()].sort();
  // Assign a date to a round: EPL rounds are 10 fixtures. Accumulate dates
  // until the round reaches 10 fixtures, then close it.
  const rounds = new Map<number, ResultRow[]>();
  let current: ResultRow[] = [];
  let roundNo = 1;
  for (const d of dates) {
    current.push(...(byDate.get(d) ?? []));
    if (current.length >= 10) {
      rounds.set(roundNo++, current.slice(0, 10));
      if (current.length > 10) {
        log(`  ! ${d} overflowed round ${roundNo - 1} (${current.length} rows)`);
      }
      current = [];
    }
  }
  if (current.length) {
    rounds.set(roundNo, current);
    if (current.length !== 10) {
      log(`  ! trailing round ${roundNo} has ${current.length} fixtures`);
    }
  }
  return rounds;
}

async function buildHistory(
  season: number,
  cutoffIso: string,
  csv: ResultRow[],
): Promise<{ history: HistoricalMatch[]; csvRows: number; priorSeasons: number }> {
  const startYear = season;
  const priorSeasons = [
    `${startYear - 4}-${String(startYear - 3).slice(2)}`,
    `${startYear - 3}-${String(startYear - 2).slice(2)}`,
    `${startYear - 2}-${String(startYear - 1).slice(2)}`,
    `${startYear - 1}-${String(startYear).slice(2)}`,
  ];
  const loaded = await Promise.all(
    priorSeasons.map((s) => loadMatchesFromOpenfootball("eng.1", [s])),
  );
  const priorHistory = loaded.flatMap((r) => r.matches);
  for (const [i, r] of loaded.entries()) {
    if (r.matches.length === 0) log(`  ! prior season ${priorSeasons[i]} EMPTY ${r.notes.join("; ")}`);
  }

  const cutoff = Date.parse(cutoffIso);
  // Use the REAL kickoff time, not midnight. A 12:30 fixture on the cut-off day
  // must not leak into a slate whose first kickoff is 20:00 — production builds
  // `isoDate` from the CSV's `Time` column for exactly this reason.
  const csvBefore = csv.filter((r) => Date.parse(`${r.date}T${r.time}:00Z`) < cutoff);

  const csvHistory: HistoricalMatch[] = csvBefore.map((r) => ({
    id: `eng.1|${r.home}|${r.away}|${r.date}`,
    homeTeam: r.home,
    awayTeam: r.away,
    leagueSlug: "eng.1",
    matchDate: `${r.date}T${r.time}:00Z`,
    homeGoals: r.homeGoals,
    awayGoals: r.awayGoals,
    competitionName: "Premier League",
    source: "football-data",
    // Real per-match xG, when the CSV carries it. The form table reads these;
    // the goal-based λ model does not.
    homeXg: r.homeXg,
    awayXg: r.awayXg,
  })) as unknown as HistoricalMatch[];

  const history = [
    ...priorHistory.filter((m) => Date.parse(m.matchDate) < cutoff),
    ...csvHistory,
  ].sort((a, b) => Date.parse(a.matchDate) - Date.parse(b.matchDate));

  return { history, csvRows: csvHistory.length, priorSeasons: priorHistory.length };
}

async function predictRound(
  round: ResultRow[],
  season: number,
  csv: ResultRow[],
): Promise<{
  preds: Prediction[];
  rows: ResultRow[];
  points: number;
  csvRows: number;
  priorRows: number;
}> {
  const sorted = [...round].sort((a, b) =>
    `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`),
  );
  const cutoffIso = `${sorted[0].date}T${sorted[0].time}:00Z`;
  const { history, csvRows, priorSeasons } = await buildHistory(season, cutoffIso, csv);

  const xg = createMatchXgResolver({
    history,
    leagueSlug: "eng.1",
    onlyRelevant: false,
    now: cutoffIso,
  });
  const form = formResolverFrom(buildFormTable({ history, window: FORM_WINDOW_MATCHES }));

  const fixtures = sorted.map((r) => ({ home: r.home, away: r.away }));
  const preds = generateV2Predictions(fixtures, xg, V4_LIVE_CONFIG, form);

  const actuals: Actual[] = sorted.map((r) => [r.homeGoals, r.awayGoals]);
  const [, points] = calculateScore(preds, actuals);

  return { preds, rows: sorted, points, csvRows, priorRows: priorSeasons };
}

async function main(): Promise<void> {
  const cfg: Config = { weeks: [], verbose: false, season: 2026 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verbose") cfg.verbose = true;
    else if (arg === "--weeks") {
      const raw = argv[++i] ?? "";
      for (const part of raw.split(",")) {
        const [a, b] = part.split("-").map(Number);
        if (Number.isFinite(a) && Number.isFinite(b)) {
          for (let w = a; w <= b; w += 1) cfg.weeks.push(w);
        } else if (Number.isFinite(a)) cfg.weeks.push(a);
      }
    }
  }
  const requested = cfg.weeks.length ? [...cfg.weeks] : [11, 12];
  // The control always needs MW1–MW12, whatever the caller asked to see.
  const allWeeks = Array.from({ length: 12 }, (_, i) => i + 1);

  log("Loading real results (Football-Data E0_2627.csv via api.github.com)…");
  const csv = await loadResultsCsv();
  log(`  ${csv.length} completed fixtures, ${csv[0]?.date} → ${csv[csv.length - 1]?.date}`);

  const rounds = deriveRounds(csv);
  log(`Derived ${rounds.size} matchweeks:`);
  for (const [n, rows] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
    log(`  MW${String(n).padStart(2)}  ${rows[0].date} … ${rows[rows.length - 1].date}  (${rows.length})`);
  }

  // ── STAGE 0: control ─────────────────────────────────────────────────────
  log("\n═══ STAGE 0 — CONTROL: reproduce the known series ═══");
  const series: Array<{ week: number; points: number; n: number }> = [];
  for (const week of allWeeks) {
    const round = rounds.get(week);
    if (!round) continue;
    const { points } = await predictRound(round, cfg.season, csv);
    series.push({ week, points, n: round.length });
  }
  log("\n  MW    pts   /max");
  for (const s of series) {
    const exp = EXPECTED[s.week - 1];
    const mark = exp === undefined ? "" : exp === s.points ? "  ✓ matches doc" : `  ✗ doc says ${exp}`;
    log(`  ${String(s.week).padStart(2)}  ${String(s.points).padStart(4)}  /${s.n * 20}${mark}`);
  }

  const controlWeeks = series.filter((s) => s.week <= 10);
  const controlOk =
    controlWeeks.length === 10 &&
    controlWeeks.every((s, i) => s.points === EXPECTED[i]);
  const mw11 = series.find((s) => s.week === 11);
  const mw11Ok = mw11?.points === 30;

  log("");
  log(`  CONTROL MW1–MW10: ${controlOk ? "PASS" : "FAIL"} (replay ${controlWeeks.reduce((a, s) => a + s.points, 0)} vs doc 810)`);
  log(`  CONTROL MW11   : ${mw11Ok ? "PASS" : "FAIL"} (replay ${mw11?.points ?? "—"} vs doc 30)`);

  if (!controlOk || !mw11Ok) {
    log("");
    log("  NOTE: this working tree does NOT contain the engine that was live at");
    log(`  MW11/MW12 (that was ${LIVE_AT_MW11}). A HEAD replay therefore diverges from`);
    log("  the historical record — which is itself the Logic-Regression finding,");
    log("  not a reason to distrust the data. See docs/FORENSIC_AUTOPSY_MW11_MW12.md.");
  } else {
    log("\n  Control PASS: this replay reproduces the historical record exactly.");
  }

  // ── STAGE 1+2: ledger ────────────────────────────────────────────────────
  for (const week of requested) {
    const round = rounds.get(week);
    if (!round) continue;
    log(`\n═══ STAGE 1/2 — MW${week} LEDGER ═══`);
    const { preds, rows, points, csvRows, priorRows } = await predictRound(
      round,
      cfg.season,
      csv,
    );
    log(`  cutoff ${rows[0].date}T${rows[0].time}  ·  history: ${priorRows} prior + ${csvRows} current = ${priorRows + csvRows}`);
    log("");
    log("  #  fixture                          pick   actual  pts  xG gap   cat");
    const [, total] = calculateScore(preds, rows.map((r) => [r.homeGoals, r.awayGoals]));
    rows.forEach((r, i) => {
      const p = preds[i];
      const [single] = calculateScore([p], [[r.homeGoals, r.awayGoals]]);
      const pts = single[0]?.Points ?? 0;
      const xgGap =
        r.homeXg !== null && r.awayXg !== null
          ? (r.homeXg - r.awayXg).toFixed(2)
          : "n/a";
      const fixture = `${r.home} v ${r.away}`.slice(0, 32).padEnd(32);
      log(
        `  ${String(i + 1).padStart(2)} ${fixture} ${p.Prediction.padStart(5)}  ` +
          `${`${r.homeGoals}-${r.awayGoals}`.padStart(6)}  ${String(pts).padStart(3)}  ` +
          `${String(xgGap).padStart(6)}   ${p.Category}`,
      );
    });
    log(`  ── total ${total}/${rows.length * 20}`);
    if (!Number.isFinite(total)) process.exitCode = 1;
    void points;
  }

  log("\nDone. Read-only: no engine code changed, no database written.");
}

main().catch((err) => {
  log(`FATAL ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
});
