#!/usr/bin/env node
/**
 * Read-only, per-fixture V4 old-versus-new backtest.
 *
 * Default scored window: five completed EPL seasons (2021-22 … 2025-26), with
 * 2020-21 available as warm-up history. Every fixture gets its own history
 * cutoff. No database, leaderboard, or historical row is written.
 *
 *   npm run backtest:v4
 *   npm run backtest:v4 -- --detail
 *   npm run backtest:v4 -- --seasons=2024-25,2025-26
 */

import dns from "node:dns";
import tls from "node:tls";
import {
  loadMatchesFromOpenfootball,
  seasonOf,
  type HistoricalMatch,
} from "../src/lib/data/historical";
import { DEFAULT_RHO } from "../src/lib/data/dixonColes";
import {
  calculateScore,
  generateGlobalEvPredictions,
  generateV2Predictions,
  translateTeamName,
  V4_LIVE_CONFIG,
  type Actual,
  type MatchXgResolver,
  type Prediction,
  type XgPair,
} from "../src/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  type FormResolver,
  type TeamForm,
} from "../src/lib/v4-predictor-server";

// The sandbox's GitHub endpoint can present a chain that Node does not discover
// automatically. Use the same non-destructive CA hook as the production route.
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
  // Older Node runtimes simply use their normal CA store.
}

const LEAGUE = "eng.1";
const DEFAULT_SCORED_SEASONS = ["2021-22", "2022-23", "2023-24", "2024-25", "2025-26"] as const;
const FORM_WINDOW_MATCHES = 5;
const MIN_HISTORY_MATCHES = 60;
const HISTORY_WINDOW_MS = 5 * 365.25 * 24 * 60 * 60 * 1000;
const MAX_GOALS = 10;

interface PreparedFixture {
  match: HistoricalMatch;
  home: string;
  away: string;
  cutoff: string;
  pair: XgPair | null;
  old?: Prediction;
  new?: Prediction;
  skipReason?: string;
}

interface Summary {
  total: number;
  exactHits: number;
  outcomeHits: number;
  misses: number;
  fixtures: number;
}

interface Context {
  xg: MatchXgResolver | null;
  form: FormResolver;
}

function kickoffOf(match: HistoricalMatch): string {
  return match.kickoffAt ?? match.matchDate;
}

function previousSeason(season: string): string {
  const [from] = season.split("-");
  const start = Number(from) - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

function parseArguments(argv: string[]): { seasons: string[]; detail: boolean; requireImprovement: boolean; help: boolean } {
  let seasons: string[] = [...DEFAULT_SCORED_SEASONS];
  let detail = false;
  let requireImprovement = false;
  let help = false;
  for (const arg of argv) {
    if (arg === "--detail") detail = true;
    else if (arg === "--require-improvement") requireImprovement = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("--seasons=")) {
      const requested = arg.slice("--seasons=".length).split(",").map((s) => s.trim()).filter(Boolean);
      if (requested.length === 0 || requested.some((s) => !/^\d{4}-\d{2}$/.test(s))) {
        throw new Error("--seasons expects comma-separated labels such as 2024-25,2025-26");
      }
      seasons = [...new Set(requested)];
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { seasons, detail, requireImprovement, help };
}

function emptySummary(): Summary {
  return { total: 0, exactHits: 0, outcomeHits: 0, misses: 0, fixtures: 0 };
}

function addResult(summary: Summary, prediction: Prediction, actual: Actual): void {
  const [scored] = calculateScore([prediction], [actual]);
  const points = scored[0].Points;
  summary.total += points;
  summary.fixtures += 1;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeHits += 1;
  else summary.misses += 1;
}

function printSummary(label: string, summary: Summary): void {
  console.log(
    `${label}: Total=${summary.total} | Exact Hits=${summary.exactHits} | ` +
      `Outcome Hits=${summary.outcomeHits} | Misses=${summary.misses} | Fixtures=${summary.fixtures}`,
  );
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npm run backtest:v4 [-- --detail] [-- --seasons=2024-25,2025-26] [--require-improvement]");
    return;
  }
  // Include one warm-up season before the first scored season. The rolling
  // window still limits every cutoff to five years of completed matches.
  const historySeasons = [...new Set([previousSeason(args.seasons[0]), ...args.seasons])];
  console.log(`[backtest:v4] read-only EPL replay; scored=${args.seasons.join(",")}; history=${historySeasons.join(",")}`);
  const { matches, notes } = await loadMatchesFromOpenfootball(LEAGUE, historySeasons);
  if (notes.length > 0) throw new Error(`Historical source incomplete: ${notes.join("; ")}`);
  const expected = historySeasons.length * 380;
  if (matches.length !== expected) {
    throw new Error(`Historical source returned ${matches.length}/${expected} completed EPL matches; refusing a partial replay`);
  }
  const allMatches = [...matches].sort((a, b) => Date.parse(kickoffOf(a)) - Date.parse(kickoffOf(b)));
  const scoredMatches = allMatches.filter((match) => args.seasons.includes(seasonOf(kickoffOf(match)) ?? ""));
  if (scoredMatches.length !== args.seasons.length * 380) {
    throw new Error(`Expected ${args.seasons.length * 380} scored fixtures, found ${scoredMatches.length}`);
  }

  const contextCache = new Map<string, Context>();
  const contextAt = (cutoff: string): Context => {
    const cached = contextCache.get(cutoff);
    if (cached) return cached;
    const cutoffMs = Date.parse(cutoff);
    const history = allMatches.filter((match) => {
      const at = Date.parse(kickoffOf(match));
      return at < cutoffMs && at >= cutoffMs - HISTORY_WINDOW_MS;
    });
    const formTable = buildFormTable({ history, window: FORM_WINDOW_MATCHES });
    const form = (index: number, team: string): TeamForm | null => {
      void index;
      return formTable.get(translateTeamName(team)) ?? null;
    };
    const xg = history.length >= MIN_HISTORY_MATCHES
      ? createMatchXgResolver({ history, leagueSlug: LEAGUE, onlyRelevant: false, now: cutoff })
      : null;
    const context = { xg, form };
    contextCache.set(cutoff, context);
    return context;
  };

  const prepared: PreparedFixture[] = scoredMatches.map((match) => {
    const cutoff = kickoffOf(match);
    const home = translateTeamName(match.homeTeam);
    const away = translateTeamName(match.awayTeam);
    const context = contextAt(cutoff);
    let pair: XgPair | null = null;
    if (context.xg) {
      try {
        pair = context.xg(0, home, away);
      } catch {
        pair = null;
      }
    }
    if (pair && (!Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[0] <= 0 || pair[1] <= 0)) pair = null;
    return { match, home, away, cutoff, pair };
  });

  // Build the old arm once per matchweek, preserving its cross-fixture snipe
  // budget. Its resolver still reads the pair prepared at each fixture's own
  // cutoff, rather than reusing the first kickoff's model for the whole round.
  const groups = new Map<string, PreparedFixture[]>();
  for (const fixture of prepared) {
    const season = seasonOf(fixture.cutoff) ?? "unknown";
    const week = fixture.match.matchweek ?? fixture.match.matchDate.slice(0, 10);
    const key = `${season}|${week}`;
    const group = groups.get(key) ?? [];
    group.push(fixture);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => Date.parse(a.cutoff) - Date.parse(b.cutoff));
    const old = generateV2Predictions(
      group.map((fixture) => ({ home: fixture.home, away: fixture.away })),
      (index) => group[index].pair,
      V4_LIVE_CONFIG,
      (index, team) => {
        const table = contextAt(group[index].cutoff).form;
        return table(0, team);
      },
    );
    group.forEach((fixture, index) => { fixture.old = old[index]; });
  }

  const oldSummary = emptySummary();
  const newSummary = emptySummary();
  const skipped: PreparedFixture[] = [];
  const bySeason = new Map<string, { old: Summary; new: Summary }>();
  for (const fixture of prepared) {
    if (!fixture.old || !fixture.pair) {
      fixture.skipReason = fixture.pair ? "old_prediction_unavailable" : "historical_lambda_unavailable";
      skipped.push(fixture);
      continue;
    }
    try {
      fixture.new = generateGlobalEvPredictions(
        [{ home: fixture.home, away: fixture.away }],
        () => fixture.pair,
        { rho: DEFAULT_RHO, maxGoals: MAX_GOALS },
      )[0];
    } catch (error) {
      fixture.skipReason = error instanceof Error ? error.message : String(error);
      skipped.push(fixture);
      continue;
    }
    const actual: Actual = [fixture.match.homeGoals, fixture.match.awayGoals];
    if (!Number.isSafeInteger(actual[0]) || !Number.isSafeInteger(actual[1]) || actual[0] < 0 || actual[1] < 0) {
      fixture.skipReason = "invalid_final_score";
      skipped.push(fixture);
      continue;
    }
    addResult(oldSummary, fixture.old, actual);
    addResult(newSummary, fixture.new, actual);
    const season = seasonOf(fixture.cutoff) ?? "unknown";
    const totals = bySeason.get(season) ?? { old: emptySummary(), new: emptySummary() };
    addResult(totals.old, fixture.old, actual);
    addResult(totals.new, fixture.new, actual);
    bySeason.set(season, totals);
    if (args.detail) {
      console.log(
        `${fixture.cutoff} ${fixture.home} v ${fixture.away} | actual=${actual[0]}-${actual[1]} | ` +
          `old=${fixture.old.Prediction} (${calculateScore([fixture.old], [actual])[1]}) | ` +
          `new=${fixture.new.Prediction} (${calculateScore([fixture.new], [actual])[1]})`,
      );
    }
  }

  console.log(`[backtest:v4] scored fixtures=${oldSummary.fixtures}; skipped=${skipped.length}`);
  for (const fixture of skipped.slice(0, 20)) {
    console.log(`  SKIP ${fixture.cutoff} ${fixture.home} v ${fixture.away}: ${fixture.skipReason}`);
  }
  if (skipped.length > 20) console.log(`  ... ${skipped.length - 20} additional skipped fixtures`);
  for (const [season, totals] of [...bySeason.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`Season ${season}`);
    printSummary("  Old rule tree", totals.old);
    printSummary("  New global EV", totals.new);
  }
  console.log("Overall");
  printSummary("Old rule tree", oldSummary);
  printSummary("New global EV", newSummary);
  const improvement = newSummary.total - oldSummary.total;
  console.log(`Improvement (new - old): ${improvement >= 0 ? "+" : ""}${improvement} points`);
  console.log(`Verdict: ${improvement > 0 ? "PASS — new model scores higher" : "FAIL — new model did not score higher"}`);
  if (args.requireImprovement && improvement <= 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error("[backtest:v4] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
