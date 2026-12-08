import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { getCACertificates } from "node:tls";
import { join, relative, resolve } from "node:path";
import { parseCsv } from "../data/sources/githubDatasets";
import { loadHistoricalBacktestFile } from "./historicalLoader";
import { FOOTBALL_DATA_LEAGUE_TIMEZONES } from "./historicalFetcher";

/** Immutable GitHub snapshots of public match results/odds and Understat shot xG. */
export const HISTORICAL_XG_SOURCES = {
  football_data: {
    owner: "Char2mant",
    repository: "futbol-veri-aynasi",
    commit: "f163b2d94d5af620fecbfc44b1563fe43919a6e1",
    url: "https://github.com/Char2mant/futbol-veri-aynasi",
  },
  understat: {
    owner: "douglasbc",
    repository: "scraping-understat-dataset",
    commit: "87960c218d873b63daabdd851e93adbecab77faa",
    url: "https://github.com/douglasbc/scraping-understat-dataset",
  },
} as const;

export const HISTORICAL_XG_SEASONS = ["1920", "2021"] as const;
export const HISTORICAL_XG_LEAGUES = ["E0", "SP1", "D1", "I1", "F1"] as const;
export const DEFAULT_HISTORICAL_XG_OUTPUT = "data/historical/phase10";

const UNDERSTAT_SEASON_BY_CODE: Readonly<Record<string, string>> = {
  "1920": "19-20",
  "2021": "20-21",
};

const UNDERSTAT_LEAGUE_PATH: Readonly<Record<string, string>> = {
  E0: "epl",
  SP1: "la_liga",
  D1: "bundesliga",
  I1: "serie_a",
  F1: "ligue_1",
};

export interface HistoricalXGFetchOptions {
  seasons?: readonly string[];
  leagues?: readonly string[];
  output_dir?: string;
  /** Test seam. Production requests are HTTPS-only to api.github.com and send no credentials. */
  fetch_impl?: typeof fetch;
}

export interface HistoricalXGMatch {
  season: string;
  league: string;
  source_match_id: string;
  match_date: string;
  home_team: string;
  away_team: string;
  home_score: number;
  away_score: number;
  home_xg: number;
  away_xg: number;
  shot_count: number;
  source_path: string;
}

export interface HistoricalXGFootballFile {
  season: string;
  league: string;
  path: string;
  source_path: string;
  github_blob_sha: string;
  sha256: string;
  byte_length: number;
  timezone: string;
  rows_seen: number;
  fixtures_loaded: number;
  fixtures_skipped: number;
  decision_odds_loaded: number;
  closing_odds_loaded: number;
  results_loaded: number;
  warnings: string[];
}

export interface HistoricalXGShotFile {
  season: string;
  league: string;
  source_path: string;
  github_blob_sha: string;
  sha256: string;
  byte_length: number;
  shot_rows: number;
  match_rows: number;
}

export interface HistoricalXGManifest {
  schema_version: 1;
  fetched_at: string;
  source: {
    results_and_odds: {
      name: "football-data.co.uk";
      homepage: string;
      mirror_url: string;
      mirror_commit: string;
      access: "public GitHub REST API; no API key";
      attribution: string;
    };
    xg: {
      name: "Understat";
      repository_url: string;
      repository_commit: string;
      dataset_description: string;
      retrieval: "public GitHub REST API; no API key";
      original_pipeline: "Python scraper included in the source repository";
      license_status: string;
      attribution: string;
    };
    feature_policy: {
      xg_definition: "Sum of Understat shot-level xG for a match and team.";
      xga_definition: "Opponent's summed Understat shot-level xG in that match.";
      feature_definition: "Mean of the team's last five eligible prior-match xG and xGA values; at least three prior completed matches required.";
      conservative_completion_buffer_hours: 3;
    };
  };
  seasons: string[];
  leagues: string[];
  football_data_files: HistoricalXGFootballFile[];
  understat_shot_files: HistoricalXGShotFile[];
  aggregated_xg: {
    path: string;
    sha256: string;
    byte_length: number;
    rows: number;
  };
}

export interface HistoricalXGFetchResult {
  manifest: HistoricalXGManifest;
  xg_matches: HistoricalXGMatch[];
}

interface GitHubTreeEntry {
  path?: unknown;
  type?: unknown;
  sha?: unknown;
}

interface GitHubBlobResponse {
  sha?: unknown;
  encoding?: unknown;
  content?: unknown;
  size?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function apiUrl(owner: string, repository: string, path: string): string {
  return `https://api.github.com/repos/${owner}/${repository}/${path}`;
}

/** Node's global fetch may omit the host system CA store in this environment. */
const trustedPublicGitHubFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== "https:" || url.hostname !== "api.github.com") {
    return Promise.reject(new Error("Phase 10 xG fetcher is restricted to api.github.com over HTTPS."));
  }
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  return new Promise<Response>((resolveResponse, rejectResponse) => {
    const request = httpsRequest(url, {
      method: init?.method ?? "GET",
      headers,
      ca: getCACertificates("system"),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("error", rejectResponse);
      response.on("end", () => {
        if (!response.statusCode) {
          rejectResponse(new Error("Public GitHub API returned no HTTP status."));
          return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) value.forEach((item) => responseHeaders.append(name, item));
          else if (typeof value === "string") responseHeaders.set(name, value);
        }
        resolveResponse(new Response(Buffer.concat(chunks), {
          status: response.statusCode,
          headers: responseHeaders,
        }));
      });
    });
    request.setTimeout(30_000, () => request.destroy(new Error("Public GitHub API request timed out.")));
    request.on("error", rejectResponse);
    request.end();
  });
};

async function fetchJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Bayesian-Oracle-Phase10-Historical-XG",
    },
  });
  if (!response.ok) throw new Error(`Public GitHub API request failed (${response.status}) for ${url}.`);
  try {
    return await response.json() as unknown;
  } catch {
    throw new Error(`Public GitHub API returned invalid JSON for ${url}.`);
  }
}

async function readPinnedTree(
  owner: string,
  repository: string,
  commit: string,
  fetchImpl: typeof fetch,
): Promise<Map<string, string>> {
  const payload = await fetchJson(apiUrl(owner, repository, `git/trees/${commit}?recursive=1`), fetchImpl);
  if (!isRecord(payload) || !Array.isArray(payload.tree) || payload.truncated === true) {
    throw new Error(`Public GitHub API did not return a complete tree for ${owner}/${repository}@${commit}.`);
  }
  const entries = new Map<string, string>();
  for (const item of payload.tree) {
    if (!isRecord(item)) continue;
    const entry = item as GitHubTreeEntry;
    if (entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
      entries.set(entry.path, entry.sha);
    }
  }
  return entries;
}

async function readBlob(
  owner: string,
  repository: string,
  sha: string,
  fetchImpl: typeof fetch,
): Promise<Buffer> {
  const payload = await fetchJson(apiUrl(owner, repository, `git/blobs/${sha}`), fetchImpl);
  if (!isRecord(payload)) throw new Error(`Public GitHub API returned an invalid blob (${sha}).`);
  const blob = payload as GitHubBlobResponse;
  if (blob.sha !== sha || blob.encoding !== "base64" || typeof blob.content !== "string" || typeof blob.size !== "number") {
    throw new Error(`Public GitHub API did not return the expected base64 blob (${sha}).`);
  }
  const content = blob.content.replace(/\s+/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw new Error(`Public GitHub API returned invalid base64 content for blob ${sha}.`);
  }
  const bytes = Buffer.from(content, "base64");
  if (bytes.byteLength !== blob.size) {
    throw new Error(`Downloaded file size mismatch for GitHub blob ${sha}: expected ${blob.size}, got ${bytes.byteLength}.`);
  }
  const gitBlobSha = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
  if (gitBlobSha !== sha) throw new Error(`Downloaded content does not match GitHub blob ${sha}.`);
  return bytes;
}

function sourceFilePath(season: string, league: string): string {
  const understatSeason = UNDERSTAT_SEASON_BY_CODE[season];
  const leagueFolder = UNDERSTAT_LEAGUE_PATH[league];
  if (!understatSeason || !leagueFolder) {
    throw new Error(`Phase 10 xG archive does not support season '${season}' or league '${league}'.`);
  }
  return `datasets/${leagueFolder}/shots_${leagueFolder}_${understatSeason}.csv`;
}

function csvColumnMap(header: readonly string[]): Map<string, number> {
  const columns = new Map<string, number>();
  header.forEach((value, index) => {
    const key = value.replace(/^\uFEFF/, "").trim().toLowerCase();
    if (key && !columns.has(key)) columns.set(key, index);
  });
  return columns;
}

function requiredCell(row: readonly string[], columns: ReadonlyMap<string, number>, name: string): string {
  const index = columns.get(name.toLowerCase());
  const value = index === undefined ? undefined : row[index];
  if (value === undefined || value.trim() === "") throw new Error(`Understat shot CSV is missing '${name}'.`);
  return value.trim();
}

function numericCell(row: readonly string[], columns: ReadonlyMap<string, number>, name: string): number {
  const value = Number(requiredCell(row, columns, name));
  if (!Number.isFinite(value)) throw new Error(`Understat shot CSV has an invalid '${name}' value.`);
  return value;
}

/** Sum Understat shot xG into actual home/away match xG, validating source consistency. */
export function aggregateUnderstatShotCsv(
  text: string,
  season: string,
  league: string,
  sourcePath: string,
): { matches: HistoricalXGMatch[]; shot_rows: number } {
  const rows = parseCsv(text);
  const header = rows[0];
  if (!header) throw new Error(`Understat shot CSV '${sourcePath}' is empty.`);
  const columns = csvColumnMap(header);
  const required = ["id", "date", "xg", "h_a", "season", "match_id", "h_team", "a_team", "h_goals", "a_goals"];
  for (const name of required) {
    if (!columns.has(name)) throw new Error(`Understat shot CSV '${sourcePath}' is missing '${name}'.`);
  }

  const matches = new Map<string, HistoricalXGMatch>();
  let shotRows = 0;
  for (const [index, row] of rows.slice(1).entries()) {
    const matchId = requiredCell(row, columns, "match_id");
    const dateTime = requiredCell(row, columns, "date");
    const matchDate = dateTime.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate) || !Number.isFinite(Date.parse(`${matchDate}T00:00:00Z`))) {
      throw new Error(`Understat shot CSV '${sourcePath}' has an invalid match date at row ${index + 2}.`);
    }
    const sourceSeason = numericCell(row, columns, "season");
    const expectedSourceSeason = Number(`20${season.slice(0, 2)}`);
    if (sourceSeason !== expectedSourceSeason) {
      throw new Error(`Understat shot CSV '${sourcePath}' contains season ${sourceSeason}, expected ${expectedSourceSeason}.`);
    }
    const homeTeam = requiredCell(row, columns, "h_team");
    const awayTeam = requiredCell(row, columns, "a_team");
    const homeScore = numericCell(row, columns, "h_goals");
    const awayScore = numericCell(row, columns, "a_goals");
    const shotXg = numericCell(row, columns, "xg");
    const side = requiredCell(row, columns, "h_a").toLowerCase();
    if (!Number.isInteger(homeScore) || homeScore < 0 || !Number.isInteger(awayScore) || awayScore < 0) {
      throw new Error(`Understat shot CSV '${sourcePath}' has invalid match scores at row ${index + 2}.`);
    }
    if (shotXg < 0 || shotXg > 1 || (side !== "h" && side !== "a")) {
      throw new Error(`Understat shot CSV '${sourcePath}' has invalid shot xG or home/away side at row ${index + 2}.`);
    }
    const current = matches.get(matchId) ?? {
      season,
      league,
      source_match_id: matchId,
      match_date: matchDate,
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: homeScore,
      away_score: awayScore,
      home_xg: 0,
      away_xg: 0,
      shot_count: 0,
      source_path: sourcePath,
    } satisfies HistoricalXGMatch;
    if (current.match_date !== matchDate || current.home_team !== homeTeam || current.away_team !== awayTeam ||
      current.home_score !== homeScore || current.away_score !== awayScore) {
      throw new Error(`Understat shot CSV '${sourcePath}' has inconsistent metadata for match ${matchId}.`);
    }
    if (side === "h") current.home_xg += shotXg;
    else current.away_xg += shotXg;
    current.shot_count += 1;
    matches.set(matchId, current);
    shotRows += 1;
  }

  if (shotRows === 0 || matches.size === 0) throw new Error(`Understat shot CSV '${sourcePath}' contains no shot rows.`);
  return {
    matches: [...matches.values()]
      .map((match) => ({ ...match, home_xg: round(match.home_xg), away_xg: round(match.away_xg) }))
      .sort((left, right) => left.match_date.localeCompare(right.match_date) || left.source_match_id.localeCompare(right.source_match_id)),
    shot_rows: shotRows,
  };
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function csvEscape(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function serializeHistoricalXGMatches(matches: readonly HistoricalXGMatch[]): string {
  const headers: Array<keyof HistoricalXGMatch> = [
    "season", "league", "source_match_id", "match_date", "home_team", "away_team",
    "home_score", "away_score", "home_xg", "away_xg", "shot_count", "source_path",
  ];
  const lines = [headers.join(",")];
  for (const match of matches) lines.push(headers.map((header) => csvEscape(match[header])).join(","));
  return `${lines.join("\n")}\n`;
}

/** Parse and validate the compact per-match xG artifact written by the fetcher. */
export function parseHistoricalXGMatchesCsv(text: string): HistoricalXGMatch[] {
  const rows = parseCsv(text);
  const header = rows[0];
  if (!header) throw new Error("Historical Understat match-xG CSV is empty.");
  const columns = csvColumnMap(header);
  const required = [
    "season", "league", "source_match_id", "match_date", "home_team", "away_team",
    "home_score", "away_score", "home_xg", "away_xg", "shot_count", "source_path",
  ];
  for (const name of required) {
    if (!columns.has(name)) throw new Error(`Historical Understat match-xG CSV is missing '${name}'.`);
  }
  return rows.slice(1).map((row, index) => {
    const number = (field: string): number => {
      const parsed = Number(requiredCell(row, columns, field));
      if (!Number.isFinite(parsed)) throw new Error(`Historical Understat match-xG CSV has invalid '${field}' at row ${index + 2}.`);
      return parsed;
    };
    const homeScore = number("home_score");
    const awayScore = number("away_score");
    const shotCount = number("shot_count");
    const homeXg = number("home_xg");
    const awayXg = number("away_xg");
    const matchDate = requiredCell(row, columns, "match_date");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate) || !Number.isFinite(Date.parse(`${matchDate}T00:00:00Z`)) ||
      !Number.isInteger(homeScore) || homeScore < 0 || !Number.isInteger(awayScore) || awayScore < 0 ||
      !Number.isInteger(shotCount) || shotCount < 1 || homeXg < 0 || awayXg < 0) {
      throw new Error(`Historical Understat match-xG CSV has invalid values at row ${index + 2}.`);
    }
    return {
      season: requiredCell(row, columns, "season"),
      league: requiredCell(row, columns, "league"),
      source_match_id: requiredCell(row, columns, "source_match_id"),
      match_date: matchDate,
      home_team: requiredCell(row, columns, "home_team"),
      away_team: requiredCell(row, columns, "away_team"),
      home_score: homeScore,
      away_score: awayScore,
      home_xg: homeXg,
      away_xg: awayXg,
      shot_count: shotCount,
      source_path: requiredCell(row, columns, "source_path"),
    };
  });
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function relativePath(root: string, path: string): string {
  return relative(root, path).split("\\").join("/");
}

function ensureUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label} requested.`);
}

/**
 * Download two completed Understat seasons of shot-level xG and matching historical
 * football-data results/odds. Git objects and byte lengths are checked before parsing.
 */
export async function fetchHistoricalXGArchive(
  options: HistoricalXGFetchOptions = {},
): Promise<HistoricalXGFetchResult> {
  const seasons = [...(options.seasons ?? HISTORICAL_XG_SEASONS)];
  const leagues = [...(options.leagues ?? HISTORICAL_XG_LEAGUES)];
  const outputDirectory = resolve(options.output_dir ?? DEFAULT_HISTORICAL_XG_OUTPUT);
  const fetchImpl = options.fetch_impl ?? trustedPublicGitHubFetch;
  if (seasons.length === 0 || leagues.length === 0) throw new Error("At least one season and league must be requested.");
  ensureUnique(seasons, "season");
  ensureUnique(leagues, "league");
  for (const season of seasons) {
    if (!UNDERSTAT_SEASON_BY_CODE[season]) throw new Error(`Unsupported historical xG season '${season}'.`);
  }
  for (const league of leagues) {
    if (!UNDERSTAT_LEAGUE_PATH[league] || !FOOTBALL_DATA_LEAGUE_TIMEZONES[league]) {
      throw new Error(`Unsupported historical xG league '${league}'.`);
    }
  }

  const [footballTree, understatTree] = await Promise.all([
    readPinnedTree(
      HISTORICAL_XG_SOURCES.football_data.owner,
      HISTORICAL_XG_SOURCES.football_data.repository,
      HISTORICAL_XG_SOURCES.football_data.commit,
      fetchImpl,
    ),
    readPinnedTree(
      HISTORICAL_XG_SOURCES.understat.owner,
      HISTORICAL_XG_SOURCES.understat.repository,
      HISTORICAL_XG_SOURCES.understat.commit,
      fetchImpl,
    ),
  ]);

  const footballFiles: HistoricalXGFootballFile[] = [];
  const understatFiles: HistoricalXGShotFile[] = [];
  const xgMatches: HistoricalXGMatch[] = [];
  await mkdir(outputDirectory, { recursive: true });

  for (const season of seasons) {
    for (const league of leagues) {
      const footballSourcePath = `data/fd/${season}/${league}.csv`;
      const footballSha = footballTree.get(footballSourcePath);
      if (!footballSha) throw new Error(`Pinned football-data snapshot has no ${footballSourcePath}.`);
      const footballBytes = await readBlob(
        HISTORICAL_XG_SOURCES.football_data.owner,
        HISTORICAL_XG_SOURCES.football_data.repository,
        footballSha,
        fetchImpl,
      );
      const footballPath = join(outputDirectory, "football-data", season, `${league}.csv`);
      await mkdir(join(outputDirectory, "football-data", season), { recursive: true });
      await writeFile(footballPath, footballBytes);
      const timezone = FOOTBALL_DATA_LEAGUE_TIMEZONES[league];
      const loaded = await loadHistoricalBacktestFile(footballPath, {
        source_timezone: timezone,
        odds_source_name: "football-data.co.uk (public GitHub mirror; Phase 10)",
      });
      if (loaded.metadata.fixtures_loaded === 0 || loaded.metadata.results_loaded === 0) {
        throw new Error(`Phase 8 historicalLoader produced no fixtures/results from ${footballSourcePath}.`);
      }
      if (loaded.metadata.fixtures_skipped !== 0) {
        throw new Error(`Phase 8 historicalLoader skipped ${loaded.metadata.fixtures_skipped} row(s) from ${footballSourcePath}.`);
      }
      footballFiles.push({
        season,
        league,
        path: relativePath(outputDirectory, footballPath),
        source_path: footballSourcePath,
        github_blob_sha: footballSha,
        sha256: sha256(footballBytes),
        byte_length: footballBytes.byteLength,
        timezone,
        rows_seen: loaded.metadata.rows_seen,
        fixtures_loaded: loaded.metadata.fixtures_loaded,
        fixtures_skipped: loaded.metadata.fixtures_skipped,
        decision_odds_loaded: loaded.metadata.decision_odds_loaded,
        closing_odds_loaded: loaded.metadata.closing_odds_loaded,
        results_loaded: loaded.metadata.results_loaded,
        warnings: [...loaded.metadata.warnings],
      });

      const understatSourcePath = sourceFilePath(season, league);
      const understatSha = understatTree.get(understatSourcePath);
      if (!understatSha) throw new Error(`Pinned Understat snapshot has no ${understatSourcePath}.`);
      const understatBytes = await readBlob(
        HISTORICAL_XG_SOURCES.understat.owner,
        HISTORICAL_XG_SOURCES.understat.repository,
        understatSha,
        fetchImpl,
      );
      const aggregated = aggregateUnderstatShotCsv(
        understatBytes.toString("utf8"),
        season,
        league,
        understatSourcePath,
      );
      xgMatches.push(...aggregated.matches);
      understatFiles.push({
        season,
        league,
        source_path: understatSourcePath,
        github_blob_sha: understatSha,
        sha256: sha256(understatBytes),
        byte_length: understatBytes.byteLength,
        shot_rows: aggregated.shot_rows,
        match_rows: aggregated.matches.length,
      });
    }
  }

  xgMatches.sort((left, right) =>
    left.season.localeCompare(right.season) || left.league.localeCompare(right.league) ||
    left.match_date.localeCompare(right.match_date) || left.source_match_id.localeCompare(right.source_match_id),
  );
  const xgCsv = serializeHistoricalXGMatches(xgMatches);
  const xgBytes = Buffer.from(xgCsv, "utf8");
  const xgPath = join(outputDirectory, "xg-matches.csv");
  await writeFile(xgPath, xgBytes);

  const manifest: HistoricalXGManifest = {
    schema_version: 1,
    fetched_at: new Date().toISOString(),
    source: {
      results_and_odds: {
        name: "football-data.co.uk",
        homepage: "https://www.football-data.co.uk/",
        mirror_url: HISTORICAL_XG_SOURCES.football_data.url,
        mirror_commit: HISTORICAL_XG_SOURCES.football_data.commit,
        access: "public GitHub REST API; no API key",
        attribution: "football-data.co.uk match and odds data; accessed via its public GitHub mirror. Retain source attribution; no public-domain or license claim is made.",
      },
      xg: {
        name: "Understat",
        repository_url: HISTORICAL_XG_SOURCES.understat.url,
        repository_commit: HISTORICAL_XG_SOURCES.understat.commit,
        dataset_description: "The source repository describes these CSVs as shot-level Understat xG data collected by its included Python scraping code. Match xG is the sum of shot xG; match xGA is the opponent's sum.",
        retrieval: "public GitHub REST API; no API key",
        original_pipeline: "Python scraper included in the source repository",
        license_status: "The pinned source repository declares no SPDX license. Attribution is retained; this archive does not claim public-domain or open-license status.",
        attribution: "Understat shot-level xG, as archived in douglasbc/scraping-understat-dataset; the source's included Python scraper and repository are cited.",
      },
      feature_policy: {
        xg_definition: "Sum of Understat shot-level xG for a match and team.",
        xga_definition: "Opponent's summed Understat shot-level xG in that match.",
        feature_definition: "Mean of the team's last five eligible prior-match xG and xGA values; at least three prior completed matches required.",
        conservative_completion_buffer_hours: 3,
      },
    },
    seasons,
    leagues,
    football_data_files: footballFiles,
    understat_shot_files: understatFiles,
    aggregated_xg: {
      path: relativePath(outputDirectory, xgPath),
      sha256: sha256(xgBytes),
      byte_length: xgBytes.byteLength,
      rows: xgMatches.length,
    },
  };
  await writeFile(join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, xg_matches: xgMatches };
}
