#!/usr/bin/env node
/**
 * Build the V8 fresh EPL archive from validated Understat match-xG rows and
 * pinned football-data results/odds. All generated files belong in /tmp or
 * another external artifact directory, not Git.
 *
 * Example:
 *   npx tsx scripts/build-v8-fresh-epl-archive.ts \
 *     --football=2122:/tmp/E0-2122.csv --football=2223:/tmp/E0-2223.csv \
 *     --joined-xg=/tmp/v8-understat-joined.csv \
 *     --audit=/tmp/v8-understat-audit.json \
 *     --out=/tmp/v8-fresh-epl-2122-2223.json.gz \
 *     --manifest-out=/tmp/v8-fresh-epl-2122-2223-manifest.json
 */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadHistoricalBacktestFile, loadHistoricalBacktestFiles } from "../src/lib/backtest/historicalLoader";
import { parseHistoricalXGMatchesCsv } from "../src/lib/backtest/historicalXGFetcher";
import {
  HISTORICAL_XG_FEATURE_POLICY,
  mergeHistoricalXG,
  type HistoricalXGPartition,
} from "../src/lib/backtest/historicalXGMerge";

interface Arguments {
  football: Array<{ season: string; path: string }>;
  joinedXg: string;
  audit: string;
  output: string;
  manifestOut: string;
  help: boolean;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseArguments(argv: string[]): Arguments {
  for (const arg of argv) {
    if (!["--help", "-h"].includes(arg) && !arg.startsWith("--football=") &&
        !arg.startsWith("--joined-xg=") && !arg.startsWith("--audit=") &&
        !arg.startsWith("--out=") && !arg.startsWith("--manifest-out=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const football = argv.filter((arg) => arg.startsWith("--football=")).map((arg) => {
    const value = arg.slice("--football=".length);
    const separator = value.indexOf(":");
    if (separator < 1 || separator === value.length - 1) {
      throw new Error(`--football must be SEASON:PATH; received ${value}`);
    }
    return { season: value.slice(0, separator), path: value.slice(separator + 1) };
  });
  return {
    football,
    joinedXg: optionValue(argv, "joined-xg") ?? "",
    audit: optionValue(argv, "audit") ?? "",
    output: optionValue(argv, "out") ?? "",
    manifestOut: optionValue(argv, "manifest-out") ?? "",
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

interface JoinAudit {
  fullShots?: { sha256?: string; gitBlobSha?: string; rows?: number };
  legacyShots?: Array<{ path?: string; sha256?: string; gitBlobSha?: string }>;
  gamesJoined?: number;
  fixturesExpected?: number;
  fixturesJoined?: number;
  failures?: unknown[];
  [key: string]: unknown;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/build-v8-fresh-epl-archive.ts --football=SEASON:PATH [--football=SEASON:PATH ...] --joined-xg=PATH --audit=PATH --out=PATH --manifest-out=PATH");
    return;
  }
  if (args.football.length === 0 || !args.joinedXg || !args.audit || !args.output || !args.manifestOut) {
    throw new Error("Football partitions, joined xG, audit, output, and manifest paths are required.");
  }

  const audit = JSON.parse(await readFile(args.audit, "utf8")) as JoinAudit;
  if (audit.gamesJoined !== audit.fixturesExpected ||
      audit.fixturesJoined !== audit.fixturesExpected ||
      !Array.isArray(audit.failures) || audit.failures.length !== 0) {
    throw new Error("Refusing to build an archive from an incomplete Understat join audit.");
  }

  const partitions: HistoricalXGPartition[] = [];
  const footballSources: Array<Record<string, unknown>> = [];
  for (const { season, path } of args.football) {
    const bytes = await readFile(path);
    const loaded = await loadHistoricalBacktestFile(path, {
      source_timezone: "Europe/London",
      odds_source_name: "football-data.co.uk (pinned public GitHub mirror; V8 fresh EPL)",
    });
    if (loaded.metadata.fixtures_skipped !== 0 ||
        loaded.metadata.fixtures_loaded === 0 || loaded.metadata.results_loaded === 0) {
      throw new Error(`Fresh EPL football-data source did not load completely: ${path}`);
    }
    partitions.push({ season, league: "E0", timezone: "Europe/London", dataset: loaded.dataset });
    footballSources.push({
      season,
      path,
      repository: "Char2mant/futbol-veri-aynasi",
      commit: "f163b2d94d5af620fecbfc44b1563fe43919a6e1",
      sourcePath: `data/fd/${season}/E0.csv`,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
      gitBlobSha: gitBlobSha(bytes),
      loaded: loaded.metadata,
    });
  }

  const xgMatches = parseHistoricalXGMatchesCsv(await readFile(args.joinedXg, "utf8"));
  const merged = mergeHistoricalXG(partitions, xgMatches);
  const tempDirectory = await mkdtemp(join(tmpdir(), "v8-fresh-epl-archive-"));
  let enriched;
  try {
    const basePath = join(tempDirectory, "base.json");
    const snapshotsPath = join(tempDirectory, "understat.json");
    await writeFile(basePath, JSON.stringify(merged.base_dataset), "utf8");
    await writeFile(snapshotsPath, JSON.stringify({ snapshots: merged.snapshots }), "utf8");
    enriched = await loadHistoricalBacktestFiles({
      matches: basePath,
      python_scraper_snapshots: snapshotsPath,
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
  if (!enriched || enriched.metadata.python_scraper_observations_used === 0 ||
      enriched.metadata.python_scraper_observations_skipped !== 0 ||
      enriched.dataset.fixtures.length !== merged.joined_match_count ||
      enriched.dataset.results.length !== merged.joined_match_count) {
    throw new Error("The canonical loader did not preserve the complete fresh EPL archive.");
  }

  const outputBytes = gzipSync(JSON.stringify(enriched.dataset), { level: 9 });
  await writeFile(args.output, outputBytes);
  const manifest = {
    schemaVersion: 1,
    purpose: "V8 fresh later EPL final exam; not a training or tuning archive",
    seasons: args.football.map((item) => item.season),
    league: "E0",
    leagueSlug: "eng.1",
    source: {
      understat: {
        repository: "PhilipVickery/445FinalProject",
        commit: "32231406d25d42e18a0325e348f859b28d08abd0",
        sourcePath: "epl_shots_2016_2025.csv",
        collection: "soccerdata Understat.read_shot_events (Python)",
        sha256: audit.fullShots?.sha256,
        gitBlobSha: audit.fullShots?.gitBlobSha,
        shotRows: audit.fullShots?.rows,
        licenseStatus: "No LICENSE file at the pinned commit; GitHub license endpoint returned 404. Attribution retained; no open-license claim is made.",
      },
      legacyUnderstatForIdentityValidation: audit.legacyShots ?? [],
      footballData: footballSources,
      joinAudit: {
        gamesJoined: audit.gamesJoined,
        fixturesExpected: audit.fixturesExpected,
        fixturesJoined: audit.fixturesJoined,
        failures: audit.failures,
        auditPath: args.audit,
      },
    },
    featurePolicy: HISTORICAL_XG_FEATURE_POLICY,
    featureConstruction: "Only prior completed matches in the two-season EPL partition are eligible; the current fixture and future matches are excluded by the canonical cutoff audit.",
    coverage: {
      fixtures: enriched.dataset.fixtures.length,
      results: enriched.dataset.results.length,
      odds: enriched.dataset.odds.length,
      joinedMatches: merged.joined_match_count,
      fixturesWithUnderstatFeatures: merged.feature_fixture_count,
      pythonScraperObservationsUsed: enriched.metadata.python_scraper_observations_used,
      academyObservationsAdded: enriched.metadata.academy_observations_added,
      coverage: merged.coverage,
    },
    output: args.output,
    outputSha256: sha256(outputBytes),
  };
  await writeFile(args.manifestOut, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    output: args.output,
    manifest: args.manifestOut,
    fixtures: enriched.dataset.fixtures.length,
    results: enriched.dataset.results.length,
    odds: enriched.dataset.odds.length,
    fixturesWithUnderstatFeatures: merged.feature_fixture_count,
    pythonScraperObservationsUsed: enriched.metadata.python_scraper_observations_used,
    academyObservationsAdded: enriched.metadata.academy_observations_added,
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error("[v8 archive] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
