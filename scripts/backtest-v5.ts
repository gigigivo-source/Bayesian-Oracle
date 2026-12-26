#!/usr/bin/env node
/**
 * Read-only V5 old-rule-tree versus xG + Safety Net replay.
 *
 * OpenFootball supplies the fixture and matchweek spine. The pinned Phase 10
 * archive supplies strictly prior Understat rolling team_xG observations. The
 * archive values are explicitly a rolling-xG proxy, not a live engine snapshot;
 * use the production V5 adapter for canonical pre-kickoff home.xg/away.xg.
 *
 *   npm run backtest:v5
 *   npm run backtest:v5 -- --detail
 *   npm run backtest:v5 -- --require-significant-improvement
 *   npm run backtest:v5 -- --json-out=/tmp/v5-report.json
 */

import dns from "node:dns";
import tls from "node:tls";
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import {
  loadMatchesFromOpenfootball,
  seasonOf,
  teamsMatch,
  type HistoricalMatch,
} from "../src/lib/data/historical";
import {
  generateV2Predictions,
  translateTeamName,
  V4_LIVE_CONFIG,
  type Prediction,
} from "../src/lib/v4-predictor";
import {
  buildFormTable,
  createMatchXgResolver,
  formResolverFrom,
  type FormResolver,
} from "../src/lib/v4-predictor-server";
import {
  archivedPreMatchXg,
  type ArchivedV5Fixture,
} from "../src/lib/backtest/v5Archive";
import {
  runV5Replay,
  type V5ArmSummary,
  type V5ReplayReport,
  type V5ReplayRow,
} from "../src/lib/backtest/v5Replay";
import type { HistoricalBacktestDataset } from "../src/lib/backtest/ingestion";
import { canonicalIdentityForStatsQuery } from "../src/lib/data/oracleStatsService";

// Match the non-destructive CA hook used by the existing replay scripts.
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
  // Older Node runtimes use their normal CA store.
}

const LEAGUE = "eng.1";
const DEFAULT_SEASONS = ["2019-20", "2020-21"] as const;
const DEFAULT_ARCHIVE = "data/historical/phase10/merged-historical-xg.json.gz";
const FORM_WINDOW_MATCHES = 5;

interface Arguments {
  seasons: string[];
  archive: string;
  detail: boolean;
  jsonOut: string | null;
  requireSignificant: boolean;
  help: boolean;
}

interface PreparedRow extends V5ReplayRow {
  matchweek: number | string;
  archiveFixture: ArchivedV5Fixture | null;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  let seasons: string[] = [...DEFAULT_SEASONS];
  const requested = optionValue(argv, "seasons");
  if (requested !== undefined) {
    seasons = requested.split(",").map((season) => season.trim()).filter(Boolean);
    if (seasons.length === 0 || seasons.some((season) => !/^\d{4}-\d{2}$/.test(season))) {
      throw new Error("--seasons expects labels such as 2019-20,2020-21");
    }
    seasons = [...new Set(seasons)];
  }
  const help = argv.includes("--help") || argv.includes("-h");
  const known = new Set([
    "--detail", "--help", "-h", "--require-significant-improvement",
    "--require-improvement",
  ]);
  for (const arg of argv) {
    if (!known.has(arg) && !arg.startsWith("--seasons=") &&
        !arg.startsWith("--archive=") && !arg.startsWith("--json-out=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    seasons,
    archive: optionValue(argv, "archive") ?? DEFAULT_ARCHIVE,
    detail: argv.includes("--detail"),
    jsonOut: optionValue(argv, "json-out") ?? null,
    requireSignificant: argv.includes("--require-significant-improvement") ||
      argv.includes("--require-improvement"),
    help,
  };
}

function kickoffOf(match: HistoricalMatch): string {
  return match.kickoffAt ?? match.matchDate;
}

function dateOf(value: string): string {
  return value.slice(0, 10);
}

function sameTeam(left: string, right: string): boolean {
  // Translate both sides: OpenFootball often uses long names while the
  // football-data archive uses the short names expected by the rule tree.
  return teamsMatch(translateTeamName(left), translateTeamName(right));
}

function parseArchive(bytes: Buffer): HistoricalBacktestDataset {
  const text = bytes[0] === 0x1f && bytes[1] === 0x8b
    ? gunzipSync(bytes).toString("utf8")
    : bytes.toString("utf8");
  const value = JSON.parse(text) as unknown;
  if (typeof value !== "object" || value === null) throw new Error("Archive JSON is not an object");
  const dataset = value as Partial<HistoricalBacktestDataset>;
  if (!Array.isArray(dataset.fixtures) || !Array.isArray(dataset.results)) {
    throw new Error("Archive JSON must contain fixtures and results arrays");
  }
  return dataset as HistoricalBacktestDataset;
}

function printSummary(label: string, summary: V5ArmSummary): void {
  console.log(
    `${label}: Total Points=${summary.totalPoints} | Exact Hits=${summary.exactHits} | ` +
      `Outcome-only Hits=${summary.outcomeOnlyHits} | Misses=${summary.misses} | ` +
      `Correct Outcomes=${summary.correctOutcomes} | Outcome Hit Rate=${summary.outcomeHitRate.toFixed(2)}% | ` +
      `Fixtures=${summary.fixtures}`,
  );
}

function printReport(label: string, report: V5ReplayReport): void {
  console.log(`\n${label}`);
  console.log(`Fixtures=${report.fixtures}; eligible=${report.eligibleFixtures}; skipped=${report.skippedFixtures}`);
  if (Object.keys(report.skippedByReason).length > 0) {
    console.log(`Skipped by reason: ${JSON.stringify(report.skippedByReason)}`);
  }
  printSummary("  Legacy rule tree", report.legacy);
  printSummary("  V5 xG + Safety Net", report.v5);
  console.log(`  Safety Net applied=${report.safetyNetApplied}/${report.eligibleFixtures}`);
  const paired = report.paired;
  console.log(
    `  Paired V5 - legacy: mean=${paired.meanDifference.toFixed(4)} points; ` +
      `95% CI=${paired.ci95 ? `[${paired.ci95[0].toFixed(4)}, ${paired.ci95[1].toFixed(4)}]` : "unavailable"}; ` +
      `p=${paired.pValue === null ? "unavailable" : paired.pValue.toExponential(4)}`,
  );
  console.log(`  Significant measured improvement: ${paired.significantImprovement ? "YES" : "NO"}`);
  console.log(
    `  Paired Outcome Hit Rate: ${report.outcomePaired.differencePercentagePoints >= 0 ? "+" : ""}` +
      `${report.outcomePaired.differencePercentagePoints.toFixed(4)} pp; ` +
      `discordant legacy-only/V5-only=${report.outcomePaired.legacyOnlyCorrect}/${report.outcomePaired.v5OnlyCorrect}; ` +
      `McNemar p=${report.outcomePaired.mcNemarPValue.toFixed(6)}`,
  );
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npm run backtest:v5 [-- --detail] [-- --seasons=2019-20,2020-21] [--require-significant-improvement]");
    return;
  }
  console.log(`[backtest:v5] read-only replay; seasons=${args.seasons.join(",")}; archive=${args.archive}`);
  console.log("[backtest:v5] xG basis=archived Understat rolling team_xG proxy (not live canonical engine xG)");

  const { matches, notes } = await loadMatchesFromOpenfootball(LEAGUE, args.seasons);
  if (notes.length > 0) throw new Error(`Historical source incomplete: ${notes.join("; ")}`);
  const expected = args.seasons.length * 380;
  if (matches.length !== expected) {
    throw new Error(`Expected ${expected} completed EPL fixtures, received ${matches.length}`);
  }
  const allMatches = [...matches].sort((left, right) =>
    Date.parse(kickoffOf(left)) - Date.parse(kickoffOf(right)) || left.id.localeCompare(right.id));

  let archive: HistoricalBacktestDataset;
  try {
    archive = parseArchive(await readFile(args.archive));
  } catch (error) {
    throw new Error(`Could not load V5 archive '${args.archive}': ${error instanceof Error ? error.message : String(error)}`);
  }
  const archiveFixtures = archive.fixtures.filter((fixture) => fixture.league_slug === LEAGUE) as ArchivedV5Fixture[];
  const results = new Map(archive.results.map((result) => [result.fixture_id, result]));
  const byDate = new Map<string, ArchivedV5Fixture[]>();
  for (const fixture of archiveFixtures) {
    const key = dateOf(fixture.kickoff_at);
    const entries = byDate.get(key) ?? [];
    entries.push(fixture);
    byDate.set(key, entries);
  }

  // Join from the OpenFootball spine, not from archive iteration order. This
  // preserves the original round-level snipe budget and makes alignment
  // deterministic across repeated runs.
  const usedArchiveIds = new Set<string>();
  const prepared: PreparedRow[] = [];
  const unmatched: string[] = [];
  for (const match of allMatches) {
    const matchDate = dateOf(match.matchDate);
    const home = translateTeamName(match.homeTeam);
    const away = translateTeamName(match.awayTeam);
    const exactCandidates = (byDate.get(matchDate) ?? []).filter((fixture) =>
      !usedArchiveIds.has(fixture.id) &&
      sameTeam(fixture.home_team, match.homeTeam) &&
      sameTeam(fixture.away_team, match.awayTeam));
    let candidates = exactCandidates;
    // A timezone can move a kickoff across UTC midnight. Only use an adjacent
    // date when the final score uniquely confirms the join.
    if (candidates.length === 0) {
      for (const delta of [-1, 1]) {
        const adjacent = new Date(`${matchDate}T00:00:00.000Z`);
        adjacent.setUTCDate(adjacent.getUTCDate() + delta);
        candidates.push(...(byDate.get(adjacent.toISOString().slice(0, 10)) ?? []).filter((fixture) =>
          !usedArchiveIds.has(fixture.id) &&
          sameTeam(fixture.home_team, match.homeTeam) &&
          sameTeam(fixture.away_team, match.awayTeam)));
      }
    }
    const scoredCandidates = candidates.filter((fixture) => {
      const result = results.get(fixture.id);
      return result?.home_score === match.homeGoals && result?.away_score === match.awayGoals;
    });
    if (scoredCandidates.length > 1) {
      throw new Error(`Ambiguous archive join for ${matchDate} ${home} v ${away}`);
    }
    const archiveFixture = scoredCandidates[0] ?? null;
    if (archiveFixture) {
      const result = results.get(archiveFixture.id);
      if (!result || result.home_score !== match.homeGoals || result.away_score !== match.awayGoals) {
        throw new Error(`Archive score mismatch for ${home} v ${away} on ${matchDate}`);
      }
      usedArchiveIds.add(archiveFixture.id);
    } else if (candidates.length > 0) {
      throw new Error(`Archive score mismatch for ${home} v ${away} on ${matchDate}`);
    } else {
      unmatched.push(`${matchDate} ${home} v ${away}`);
    }
    const xg = archiveFixture
      ? archivedPreMatchXg(
          archiveFixture,
          archiveFixture.prediction_at,
          canonicalIdentityForStatsQuery({
            leagueSlug: LEAGUE,
            eventId: archiveFixture.id,
            homeTeam: archiveFixture.home_team,
            awayTeam: archiveFixture.away_team,
            date: archiveFixture.kickoff_at,
            state: "pre",
          }),
        )
      : null;
    prepared.push({
      id: archiveFixture?.id ?? `${LEAGUE}|${matchDate}|${home}|${away}`,
      home,
      away,
      kickoffAt: archiveFixture?.kickoff_at ?? kickoffOf(match),
      actual: [match.homeGoals, match.awayGoals],
      homeXg: xg?.[0] ?? null,
      awayXg: xg?.[1] ?? null,
      legacyPrediction: null,
      season: seasonOf(archiveFixture?.kickoff_at ?? kickoffOf(match)) ?? "unknown",
      matchweek: match.matchweek ?? matchDate,
      archiveFixture,
    });
  }
  if (unmatched.length > 0) {
    console.log(`Archive join misses=${unmatched.length}; those fixtures will be skipped for missing xG`);
    for (const item of unmatched.slice(0, 20)) console.log(`  UNMATCHED ${item}`);
  }

  // Build each legacy prediction in its original matchweek. History is cut by
  // calendar date so a date-only OpenFootball row can never include itself.
  const contextCache = new Map<string, { xg: ReturnType<typeof createMatchXgResolver>; form: FormResolver }>();
  const contextAt = (fixture: PreparedRow) => {
    const cached = contextCache.get(fixture.kickoffAt);
    if (cached) return cached;
    const cutoffDay = dateOf(fixture.kickoffAt);
    const history = allMatches.filter((match) => dateOf(match.matchDate) < cutoffDay);
    const form = formResolverFrom(buildFormTable({ history, window: FORM_WINDOW_MATCHES }));
    const xg = createMatchXgResolver({
      history,
      leagueSlug: LEAGUE,
      onlyRelevant: false,
      now: fixture.kickoffAt,
    });
    const context = { xg, form };
    contextCache.set(fixture.kickoffAt, context);
    return context;
  };
  const groups = new Map<string, PreparedRow[]>();
  for (const fixture of prepared) {
    const key = `${fixture.season}|${fixture.matchweek}`;
    const group = groups.get(key) ?? [];
    group.push(fixture);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.sort((left, right) => Date.parse(left.kickoffAt) - Date.parse(right.kickoffAt) || left.id.localeCompare(right.id));
    const old = generateV2Predictions(
      group.map((fixture) => ({ home: fixture.home, away: fixture.away })),
      (index) => {
        const fixture = group[index];
        const context = contextAt(fixture);
        return context.xg?.(0, fixture.home, fixture.away) ?? null;
      },
      V4_LIVE_CONFIG,
      (index, team) => contextAt(group[index]).form(0, team),
    );
    group.forEach((fixture, index) => { fixture.legacyPrediction = old[index] ?? null; });
  }

  const report = runV5Replay(prepared);
  printReport("Overall", report);
  const seasons = [...new Set(prepared.map((fixture) => fixture.season))].sort();
  for (const season of seasons) {
    printReport(`Season ${season}`, runV5Replay(prepared.filter((fixture) => fixture.season === season)));
  }
  if (args.detail) {
    for (const item of report.scored) {
      console.log(
        `${item.row.kickoffAt} ${item.row.home} v ${item.row.away} | actual=${item.row.actual[0]}-${item.row.actual[1]} | ` +
          `legacy=${item.legacy.Prediction} (${item.legacyPoints}) | v5=${item.v5Prediction.Prediction} (${item.v5Points}) | ` +
          `xG=${item.row.homeXg?.toFixed(3)}/${item.row.awayXg?.toFixed(3)} | safety=${item.v5.safetyNetApplied}`,
      );
    }
  }
  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.jsonOut}`);
  }
  if (args.requireSignificant && !report.paired.significantImprovement) {
    console.error("[backtest:v5] acceptance gate failed: no statistically significant paired improvement");
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("[backtest:v5] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
