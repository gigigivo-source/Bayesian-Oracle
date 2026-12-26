#!/usr/bin/env node
/**
 * Read-only Legacy / V5 / V6 / Global-EP replay.
 *
 * OpenFootball supplies the fixture and matchweek spine. The pinned Phase 10
 * archive supplies strictly prior Understat rolling team_xG observations and
 * decision-time bookmaker 1X2 quotes. The archive xG values are explicitly a
 * rolling-xG proxy, not a live engine snapshot; use the production V6 adapter
 * for canonical pre-kickoff home.xg/away.xg and timestamped live book odds.
 * Global-EP is an experimental replay arm and does not enable a production route.
 *
 *   npm run backtest:global-ep
 *   npm run backtest:global-ep -- --detail
 *   npm run backtest:global-ep -- --require-significant-improvement
 *   npm run backtest:global-ep -- --json-out=/tmp/global-ep-report.json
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
  bestArchivedDecisionMarket,
  archivedDecisionMarkets,
} from "../src/lib/backtest/v6Archive";
import {
  runGlobalEpReplay,
  type GlobalEpReplayReport,
} from "../src/lib/backtest/globalEpReplay";
import type { V6ReplayRow } from "../src/lib/backtest/v6Replay";
import type { V5ArmSummary } from "../src/lib/backtest/v5Replay";
import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalOddsQuote,
} from "../src/lib/backtest/ingestion";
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
  requireTargets: boolean;
  help: boolean;
}

interface PreparedRow extends V6ReplayRow {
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
    "--require-improvement", "--require-targets",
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
    requireTargets: argv.includes("--require-targets"),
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
  return ingestHistoricalDataset(value);
}

function printSummary(label: string, summary: V5ArmSummary): void {
  console.log(
    `${label}: Total Points=${summary.totalPoints} | Exact Hits=${summary.exactHits} | ` +
      `Outcome-only Hits=${summary.outcomeOnlyHits} | Misses=${summary.misses} | ` +
      `Correct Outcomes=${summary.correctOutcomes} | Outcome Hit Rate=${summary.outcomeHitRate.toFixed(2)}% | ` +
      `Fixtures=${summary.fixtures}`,
  );
}

function printPaired(label: string, paired: GlobalEpReplayReport["comparisons"]["legacyV5"]): void {
  console.log(
    `  Paired ${label}: mean=${paired.meanDifference.toFixed(4)} points; ` +
      `95% CI=${paired.ci95 ? `[${paired.ci95[0].toFixed(4)}, ${paired.ci95[1].toFixed(4)}]` : "unavailable"}; ` +
      `p=${paired.pValue === null ? "unavailable" : paired.pValue.toExponential(4)}; ` +
      `significant=${paired.significantImprovement ? "YES" : "NO"}`,
  );
}

function printOutcomePair(
  label: string,
  paired: GlobalEpReplayReport["outcomeComparisons"]["legacyV5"],
): void {
  console.log(
    `  Outcome ${label}: ${paired.differencePercentagePoints >= 0 ? "+" : ""}` +
      `${paired.differencePercentagePoints.toFixed(4)} pp; ` +
      `discordant first-only/second-only=${paired.firstOnlyCorrect}/${paired.secondOnlyCorrect}; ` +
      `McNemar p=${paired.mcNemarPValue.toFixed(6)}`,
  );
}

function printExactPair(
  label: string,
  paired: GlobalEpReplayReport["exactComparisons"]["legacyGlobalEp"],
): void {
  console.log(
    `  Exact ${label}: ${paired.differenceExactHits >= 0 ? "+" : ""}${paired.differenceExactHits} hits; ` +
      `discordant first-only/second-only=${paired.firstOnlyExact}/${paired.secondOnlyExact}; ` +
      `McNemar p=${paired.mcNemarPValue.toFixed(6)}`,
  );
}

function printReport(label: string, report: GlobalEpReplayReport): void {
  console.log(`\n${label}`);
  console.log(`Fixtures=${report.fixtures}; eligible=${report.eligibleFixtures}; skipped=${report.skippedFixtures}`);
  if (Object.keys(report.skippedByReason).length > 0) {
    console.log(`Skipped by reason: ${JSON.stringify(report.skippedByReason)}`);
  }
  printSummary("  Legacy rule tree", report.legacy);
  printSummary("  V5 xG + Safety Net", report.v5);
  printSummary("  V6 Hybrid Market", report.v6);
  printSummary("  Global-EP coherent grid", report.globalEp);
  console.log(`  Safety Net applied=${report.safetyNetApplied}/${report.eligibleFixtures}`);
  printPaired("V5 - Legacy", report.comparisons.legacyV5);
  printPaired("V6 - Legacy", report.comparisons.legacyV6);
  printPaired("V6 - V5", report.comparisons.v5V6);
  printPaired("Global-EP - Legacy", report.comparisons.legacyGlobalEp);
  printPaired("Global-EP - V6", report.comparisons.v6GlobalEp);
  printPaired("Global-EP - V5", report.comparisons.v5GlobalEp);
  printOutcomePair("V5 - Legacy", report.outcomeComparisons.legacyV5);
  printOutcomePair("V6 - Legacy", report.outcomeComparisons.legacyV6);
  printOutcomePair("V6 - V5", report.outcomeComparisons.v5V6);
  printOutcomePair("Global-EP - Legacy", report.outcomeComparisons.legacyGlobalEp);
  printOutcomePair("Global-EP - V6", report.outcomeComparisons.v6GlobalEp);
  printOutcomePair("Global-EP - V5", report.outcomeComparisons.v5GlobalEp);
  printExactPair("Global-EP - Legacy", report.exactComparisons.legacyGlobalEp);
  printExactPair("Global-EP - V6", report.exactComparisons.v6GlobalEp);
  printExactPair("Global-EP - V5", report.exactComparisons.v5GlobalEp);
  console.log(
    `  Global-EP autopsy: wrong outcome=${report.autopsy.wrongOutcome}; ` +
      `wrong exact score=${report.autopsy.wrongExactScore}; exact=${report.autopsy.exactHits}; ` +
      `outcome changes vs V6=${report.autopsy.changesFromV6.outcomeChanged}; ` +
      `exact changes vs V6=${report.autopsy.changesFromV6.exactChanged}`,
  );
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npm run backtest:global-ep [-- --detail] [-- --seasons=2019-20,2020-21] [--require-significant-improvement] [--require-targets]");
    return;
  }
  console.log(`[backtest:global-ep] read-only replay; seasons=${args.seasons.join(",")}; archive=${args.archive}`);
  console.log("[backtest:global-ep] xG basis=archived Understat rolling team_xG proxy (not live canonical engine xG)");
  console.log("[backtest:global-ep] odds basis=exact-fixture decision quotes; inferred timestamps remain inferred; closing quotes excluded");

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
    throw new Error(`Could not load Global-EP archive '${args.archive}': ${error instanceof Error ? error.message : String(error)}`);
  }
  const archiveFixtures = archive.fixtures.filter((fixture) => fixture.league_slug === LEAGUE) as ArchivedV5Fixture[];
  const archiveFixtureIds = new Set(archiveFixtures.map((fixture) => fixture.id));
  const results = new Map(archive.results.map((result) => [result.fixture_id, result]));
  const oddsByFixture = new Map<string, HistoricalOddsQuote[]>();
  for (const quote of archive.odds) {
    if (!archiveFixtureIds.has(quote.fixture_id)) continue;
    const entries = oddsByFixture.get(quote.fixture_id) ?? [];
    entries.push(quote);
    oddsByFixture.set(quote.fixture_id, entries);
  }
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
    const v6Market = archiveFixture
      ? bestArchivedDecisionMarket(
          archivedDecisionMarkets(archiveFixture, oddsByFixture.get(archiveFixture.id) ?? []),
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
      v6Market,
      season: seasonOf(archiveFixture?.kickoff_at ?? kickoffOf(match)) ?? "unknown",
      matchweek: match.matchweek ?? matchDate,
      archiveFixture,
    });
  }
  if (unmatched.length > 0) {
    console.log(`Archive join misses=${unmatched.length}; those fixtures will be skipped for missing xG/odds`);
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

  const report = runGlobalEpReplay(prepared);
  printReport("Overall", report);
  const seasons = [...new Set(prepared.map((fixture) => fixture.season))].sort();
  for (const season of seasons) {
    printReport(`Season ${season}`, runGlobalEpReplay(prepared.filter((fixture) => fixture.season === season)));
  }
  if (args.detail) {
    for (const item of report.scored) {
      console.log(
        `${item.row.kickoffAt} ${item.row.home} v ${item.row.away} | actual=${item.row.actual[0]}-${item.row.actual[1]} | ` +
          `legacy=${item.legacy.Prediction} (${item.legacyPoints}) | v5=${item.v5Prediction.Prediction} (${item.v5Points}) | ` +
          `v6=${item.v6Prediction.Prediction} (${item.v6Points}) | globalEp=${item.globalEpPrediction.Prediction} (${item.globalEpPoints}) | ` +
          `xG=${item.row.homeXg?.toFixed(3)}/${item.row.awayXg?.toFixed(3)} | ` +
          `market=${item.market.bookmaker} ${item.market.observedAt} (${item.market.timestampBasis}) | safety=${item.v5.safetyNetApplied}`,
      );
    }
  }
  if (args.jsonOut) {
    await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.jsonOut}`);
  }
  if (args.requireSignificant && !report.comparisons.v6GlobalEp.significantImprovement) {
    console.error("[backtest:global-ep] acceptance gate failed: no statistically significant paired improvement over V6");
    process.exitCode = 1;
  }
  if (args.requireTargets && !(report.globalEp.outcomeHitRate > 60 && report.globalEp.misses < 300)) {
    console.error(`[backtest:global-ep] optional target gate failed: OHR=${report.globalEp.outcomeHitRate.toFixed(2)}% (target >60%), misses=${report.globalEp.misses} (target <300)`);
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("[backtest:global-ep] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
