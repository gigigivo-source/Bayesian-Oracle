import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ORACLE_ACADEMY_METRICS,
  queryOracleAcademy,
  type OracleAcademyHistoricalMatch,
} from "../data/oracleAcademy";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalFixture,
} from "./ingestion";
import {
  loadHistoricalBacktestFile,
  type HistoricalLoadMetadata,
} from "./historicalLoader";
import type { HistoricalArchiveManifest } from "./historicalFetcher";

export interface HistoricalArchiveLoadResult {
  dataset: HistoricalBacktestDataset;
  metadata: HistoricalLoadMetadata;
  manifest: HistoricalArchiveManifest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Historical archive manifest field '${field}' must be a non-empty string.`);
  }
  return value.trim();
}

function parseManifest(value: unknown): HistoricalArchiveManifest {
  if (!isRecord(value) || value.schema_version !== 1 || !isRecord(value.source) || !Array.isArray(value.files)) {
    throw new Error("Historical archive manifest is not a supported Phase 9 manifest.");
  }
  if (value.source.name !== "football-data.co.uk" || value.files.length === 0) {
    throw new Error("Historical archive manifest must identify football-data.co.uk and contain CSV files.");
  }
  for (const [index, raw] of value.files.entries()) {
    if (!isRecord(raw)) throw new Error(`Historical archive manifest file ${index} is invalid.`);
    requireString(raw.path, `files[${index}].path`);
    requireString(raw.season, `files[${index}].season`);
    requireString(raw.league, `files[${index}].league`);
    requireString(raw.sha256, `files[${index}].sha256`);
    requireString(raw.timezone, `files[${index}].timezone`);
    if (!/^[a-f0-9]{64}$/i.test(raw.sha256 as string)) {
      throw new Error(`Historical archive manifest file ${index} has an invalid SHA-256 checksum.`);
    }
  }
  return value as unknown as HistoricalArchiveManifest;
}

function resolveContainedPath(root: string, filePath: string): string {
  if (isAbsolute(filePath)) throw new Error(`Historical archive path must be relative: '${filePath}'.`);
  const absolutePath = resolve(root, filePath);
  const fromRoot = relative(root, absolutePath);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`Historical archive path escapes its data directory: '${filePath}'.`);
  }
  return absolutePath;
}

function mergeDatasets(target: HistoricalBacktestDataset, source: HistoricalBacktestDataset): void {
  target.fixtures.push(...source.fixtures);
  target.odds.push(...source.odds);
  target.results.push(...source.results);
}

function sourceLocalDate(kickoffAt: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(kickoffAt));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function historicalRows(
  dataset: HistoricalBacktestDataset,
  timezoneByFixture: ReadonlyMap<string, string>,
): OracleAcademyHistoricalMatch[] {
  const results = new Map(dataset.results.map((result) => [result.fixture_id, result]));
  return dataset.fixtures.flatMap((fixture) => {
    const result = results.get(fixture.id);
    if (!result) return [];
    const timezone = timezoneByFixture.get(fixture.id) ?? "UTC";
    return [{
      competition_slug: fixture.league_slug,
      home_team: fixture.home_team,
      away_team: fixture.away_team,
      // The source has no match-completion timestamp. Date-only availability
      // deliberately makes the Academy exclude same-source-day results.
      available_at: sourceLocalDate(fixture.kickoff_at, timezone),
      home: {
        goals: result.home_score,
        ...(typeof result.home_stats?.xg === "number" ? { xg: result.home_stats.xg } : {}),
        ...(typeof result.home_stats?.corners === "number" ? { corners: result.home_stats.corners } : {}),
      },
      away: {
        goals: result.away_score,
        ...(typeof result.away_stats?.xg === "number" ? { xg: result.away_stats.xg } : {}),
        ...(typeof result.away_stats?.corners === "number" ? { corners: result.away_stats.corners } : {}),
      },
    }];
  });
}

function addCombinedAcademyHistory(
  dataset: HistoricalBacktestDataset,
  history: readonly OracleAcademyHistoricalMatch[],
): HistoricalBacktestDataset {
  const fixtures = dataset.fixtures.map((fixture) => {
    const query = {
      leagueSlug: fixture.league_slug,
      eventId: fixture.id,
      homeTeam: fixture.home_team,
      awayTeam: fixture.away_team,
      date: fixture.kickoff_at,
      state: "pre" as const,
    };
    const result = queryOracleAcademy({
      match: query,
      fixture: canonicalIdentityForStatsQuery(query),
      requested_fields: ORACLE_ACADEMY_METRICS,
      as_of_date: fixture.prediction_at,
    }, history, () => Date.parse(fixture.prediction_at));
    return {
      ...fixture,
      // Per-file history from the loader is replaced with one leakage-safe
      // point-in-time view spanning all downloaded seasons in this league.
      pre_match_observations: result.observations,
    };
  });
  return { ...dataset, fixtures };
}

function aggregateMetadata(
  fileMetadata: readonly HistoricalLoadMetadata[],
  archivePath: string,
  dataset: HistoricalBacktestDataset,
): HistoricalLoadMetadata {
  const skippedRowsByReason: Record<string, number> = {};
  for (const metadata of fileMetadata) {
    for (const [reason, count] of Object.entries(metadata.skipped_rows_by_reason)) {
      skippedRowsByReason[reason] = (skippedRowsByReason[reason] ?? 0) + count;
    }
  }
  return {
    format: "football-data-csv",
    matches_file: archivePath,
    rows_seen: fileMetadata.reduce((total, item) => total + item.rows_seen, 0),
    fixtures_loaded: dataset.fixtures.length,
    fixtures_skipped: fileMetadata.reduce((total, item) => total + item.fixtures_skipped, 0),
    decision_odds_loaded: dataset.odds.filter((quote) => quote.phase === "decision").length,
    closing_odds_loaded: dataset.odds.filter((quote) => quote.phase === "closing").length,
    results_loaded: dataset.results.length,
    statsbomb_event_matches_used: 0,
    academy_observations_added: dataset.fixtures.reduce(
      (total, fixture) => total + (fixture.pre_match_observations?.length ?? 0),
      0,
    ),
    python_scraper_observations_used: 0,
    python_scraper_observations_skipped: 0,
    skipped_rows_by_reason: skippedRowsByReason,
    warnings: [...new Set(fileMetadata.flatMap((metadata) => metadata.warnings))],
    provenance_note: "Original files are checksum-verified against the Phase 9 manifest. Format validation does not authenticate the publisher; see source and mirror provenance in the manifest.",
  };
}

/**
 * Checksum-verify and load every downloaded CSV through the Phase 8 loader,
 * then rebuild point-in-time Academy observations across the combined seasons.
 */
export async function loadHistoricalArchive(
  dataDirectory = "data/historical",
): Promise<HistoricalArchiveLoadResult> {
  const root = resolve(dataDirectory);
  let manifestText: string;
  try {
    manifestText = await readFile(join(root, "manifest.json"), "utf8");
  } catch {
    throw new Error(`Could not read Phase 9 historical archive manifest in '${root}'.`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestText) as unknown;
  } catch {
    throw new Error("Phase 9 historical archive manifest contains invalid JSON.");
  }
  const manifest = parseManifest(rawManifest);
  const dataset: HistoricalBacktestDataset = { fixtures: [], odds: [], results: [] };
  const fileMetadata: HistoricalLoadMetadata[] = [];
  const timezoneByFixture = new Map<string, string>();

  for (const file of manifest.files) {
    const csvPath = resolveContainedPath(root, file.path);
    let bytes: Buffer;
    try {
      bytes = await readFile(csvPath);
    } catch {
      throw new Error(`Could not read downloaded historical CSV '${csvPath}'.`);
    }
    const checksum = createHash("sha256").update(bytes).digest("hex");
    if (checksum.toLowerCase() !== file.sha256.toLowerCase()) {
      throw new Error(`Historical CSV checksum mismatch for '${file.path}'.`);
    }

    const loaded = await loadHistoricalBacktestFile(csvPath, {
      source_timezone: file.timezone,
      odds_source_name: "football-data.co.uk (public mirror CSV)",
    });
    mergeDatasets(dataset, loaded.dataset);
    for (const fixture of loaded.dataset.fixtures) timezoneByFixture.set(fixture.id, file.timezone);
    fileMetadata.push(loaded.metadata);
  }

  dataset.fixtures.sort((left, right) => Date.parse(left.kickoff_at) - Date.parse(right.kickoff_at));
  const fullHistory = historicalRows(dataset, timezoneByFixture);
  const withCombinedHistory = addCombinedAcademyHistory(dataset, fullHistory);
  const validated = ingestHistoricalDataset(withCombinedHistory);
  const metadata = aggregateMetadata(fileMetadata, join(root, "manifest.json"), validated);
  return { dataset: validated, metadata, manifest };
}
