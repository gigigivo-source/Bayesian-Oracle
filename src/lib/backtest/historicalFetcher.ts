import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { getCACertificates } from "node:tls";
import { join, relative, resolve } from "node:path";
import {
  loadHistoricalBacktestFile,
  type HistoricalLoadMetadata,
  type HistoricalLoaderOptions,
} from "./historicalLoader";
import type { HistoricalBacktestDataset } from "./ingestion";

/**
 * Immutable public mirror snapshot of football-data.co.uk CSVs.
 * The mirror README attributes the source files to football-data.co.uk.
 * GitHub's unauthenticated REST API is used so this script needs no API key.
 */
export const FOOTBALL_DATA_MIRROR = {
  owner: "Char2mant",
  repository: "futbol-veri-aynasi",
  commit: "2045659b042b705b79f7e05040421ee8c5929906",
  homepage: "https://www.football-data.co.uk/",
  mirror_url: "https://github.com/Char2mant/futbol-veri-aynasi",
} as const;

/** Most recent three completed seasons at the Phase 9 data snapshot (2023-24 to 2025-26). */
export const DEFAULT_HISTORICAL_SEASONS = ["2324", "2425", "2526"] as const;
export const DEFAULT_HISTORICAL_LEAGUES = ["E0", "E1", "SP1", "I1", "D1", "F1"] as const;

/** football-data.co.uk kickoff clocks are interpreted in each competition's local timezone. */
export const FOOTBALL_DATA_LEAGUE_TIMEZONES: Readonly<Record<string, string>> = {
  E0: "Europe/London",
  E1: "Europe/London",
  SP1: "Europe/Madrid",
  I1: "Europe/Rome",
  D1: "Europe/Berlin",
  F1: "Europe/Paris",
  E2: "Europe/London",
  E3: "Europe/London",
  SC0: "Europe/London",
  SC1: "Europe/London",
  D2: "Europe/Berlin",
  SP2: "Europe/Madrid",
  I2: "Europe/Rome",
  F2: "Europe/Paris",
  N1: "Europe/Amsterdam",
  P1: "Europe/Lisbon",
  B1: "Europe/Brussels",
  T1: "Europe/Istanbul",
  G1: "Europe/Athens",
};

export interface HistoricalFetchOptions {
  seasons?: readonly string[];
  leagues?: readonly string[];
  /** Root for downloaded CSVs and the manifest; defaults to data/historical. */
  output_dir?: string;
  /** Optional per-league IANA timezone overrides for source kickoff clocks. */
  timezone_overrides?: Readonly<Record<string, string>>;
  /** Test seam. Production defaults to Node's global fetch and makes no authenticated requests. */
  fetch_impl?: typeof fetch;
}

export interface DownloadedHistoricalCsv {
  season: string;
  league: string;
  path: string;
  official_source_url: string;
  mirror_file_url: string;
  github_blob_sha: string;
  sha256: string;
  byte_length: number;
  rows_seen: number;
  fixtures_loaded: number;
  fixtures_skipped: number;
  decision_odds_loaded: number;
  closing_odds_loaded: number;
  results_loaded: number;
  timezone: string;
  warnings: string[];
}

export interface HistoricalArchiveManifest {
  schema_version: 1;
  fetched_at: string;
  source: {
    name: "football-data.co.uk";
    homepage: string;
    mirror_url: string;
    mirror_commit: string;
    access: "public GitHub REST API; no API key";
    attribution: string;
  };
  seasons: string[];
  leagues: string[];
  files: DownloadedHistoricalCsv[];
}

export interface HistoricalArchiveDownload {
  manifest: HistoricalArchiveManifest;
  dataset: HistoricalBacktestDataset;
}

interface GitHubTreeEntry {
  path?: unknown;
  type?: unknown;
  sha?: unknown;
}

interface GitHubTreeResponse {
  tree?: unknown;
  truncated?: unknown;
}

interface GitHubBlobResponse {
  sha?: unknown;
  encoding?: unknown;
  content?: unknown;
  size?: unknown;
}

function validateSeasonCode(season: string): void {
  if (!/^\d{4}$/.test(season)) {
    throw new Error(`Invalid football-data season code '${season}'; expected four digits such as 2425.`);
  }
  const firstYear = Number(season.slice(0, 2));
  const secondYear = Number(season.slice(2));
  if ((firstYear + 1) % 100 !== secondYear) {
    throw new Error(`Invalid football-data season code '${season}'; the second year must follow the first.`);
  }
}

function validateLeagueCode(league: string): void {
  if (!/^[A-Z0-9]{1,4}$/.test(league)) {
    throw new Error(`Invalid football-data division '${league}'; use a code such as E0 or SP1.`);
  }
}

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`Duplicate ${label} requested.`);
  }
}

function sourceTimezone(
  league: string,
  overrides: Readonly<Record<string, string>> | undefined,
): string {
  const timezone = overrides?.[league] ?? FOOTBALL_DATA_LEAGUE_TIMEZONES[league];
  if (!timezone) {
    throw new Error(`No source timezone is configured for division '${league}'; pass timezone_overrides for it.`);
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA timezone '${timezone}' for division '${league}'.`);
  }
  return timezone;
}

function apiUrl(path: string): string {
  return `https://api.github.com/repos/${FOOTBALL_DATA_MIRROR.owner}/${FOOTBALL_DATA_MIRROR.repository}/${path}`;
}

/** Node's default fetch does not always load the host OS trust store. */
const trustedPublicApiFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== "https:" || url.hostname !== "api.github.com") {
    return Promise.reject(new Error("Historical fetcher is restricted to the public GitHub API over HTTPS."));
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
        const status = response.statusCode;
        if (!status) {
          rejectResponse(new Error("Public GitHub API returned no HTTP status."));
          return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) value.forEach((item) => responseHeaders.append(name, item));
          else if (typeof value === "string") responseHeaders.set(name, value);
        }
        resolveResponse(new Response(Buffer.concat(chunks), {
          status,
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
      "User-Agent": "Bayesian-Oracle-Phase9-Historical-Fetcher",
    },
  });
  if (!response.ok) {
    throw new Error(`Public GitHub API request failed (${response.status}) for ${url}.`);
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new Error(`Public GitHub API returned invalid JSON for ${url}.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPinnedTree(fetchImpl: typeof fetch): Promise<Map<string, string>> {
  const payload = await fetchJson(
    apiUrl(`git/trees/${FOOTBALL_DATA_MIRROR.commit}?recursive=1`),
    fetchImpl,
  );
  if (!isRecord(payload)) throw new Error("Public GitHub API returned an invalid repository tree.");
  const tree = (payload as GitHubTreeResponse).tree;
  if (!Array.isArray(tree) || payload.truncated === true) {
    throw new Error("Public GitHub API did not return a complete repository tree.");
  }
  const entries = new Map<string, string>();
  for (const item of tree) {
    if (!isRecord(item)) continue;
    const entry = item as GitHubTreeEntry;
    if (entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
      entries.set(entry.path, entry.sha);
    }
  }
  return entries;
}

async function readBlob(fetchImpl: typeof fetch, sha: string): Promise<Buffer> {
  const payload = await fetchJson(apiUrl(`git/blobs/${sha}`), fetchImpl);
  if (!isRecord(payload)) throw new Error(`Public GitHub API returned an invalid blob (${sha}).`);
  const blob = payload as GitHubBlobResponse;
  if (blob.sha !== sha || blob.encoding !== "base64" || typeof blob.content !== "string" || typeof blob.size !== "number") {
    throw new Error(`Public GitHub API did not return the expected base64 CSV blob (${sha}).`);
  }
  const content = blob.content.replace(/\s+/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw new Error(`Public GitHub API returned invalid base64 content for blob ${sha}.`);
  }
  const bytes = Buffer.from(content, "base64");
  if (bytes.byteLength !== blob.size) {
    throw new Error(`Downloaded CSV size mismatch for GitHub blob ${sha}: expected ${blob.size}, got ${bytes.byteLength}.`);
  }
  const gitBlobSha = createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
  if (gitBlobSha !== sha) {
    throw new Error(`Downloaded CSV content does not match GitHub blob ${sha}.`);
  }
  return bytes;
}

function emptyDataset(): HistoricalBacktestDataset {
  return { fixtures: [], odds: [], results: [] };
}

function appendDataset(
  target: HistoricalBacktestDataset,
  source: HistoricalBacktestDataset,
): void {
  target.fixtures.push(...source.fixtures);
  target.odds.push(...source.odds);
  target.results.push(...source.results);
}

function archiveRelativePath(root: string, path: string): string {
  return relative(root, path).split("\\").join("/");
}

/**
 * Download public football-data.co.uk CSVs from a pinned, no-auth GitHub mirror,
 * save their original bytes, and parse each through the Phase 8 local loader.
 * The returned `dataset` is canonical and contains actual match scores and odds.
 */
export async function fetchHistoricalFootballData(
  options: HistoricalFetchOptions = {},
): Promise<HistoricalArchiveDownload> {
  const seasons = [...(options.seasons ?? DEFAULT_HISTORICAL_SEASONS)];
  const leagues = [...(options.leagues ?? DEFAULT_HISTORICAL_LEAGUES)];
  const outputDirectory = resolve(options.output_dir ?? "data/historical");
  const fetchImpl = options.fetch_impl ?? trustedPublicApiFetch;

  if (seasons.length === 0 || leagues.length === 0) {
    throw new Error("At least one season and one league must be requested.");
  }
  assertUnique(seasons, "season");
  assertUnique(leagues, "league");
  seasons.forEach(validateSeasonCode);
  leagues.forEach(validateLeagueCode);

  const tree = await readPinnedTree(fetchImpl);
  const downloads: DownloadedHistoricalCsv[] = [];
  const dataset = emptyDataset();

  for (const season of seasons) {
    for (const league of leagues) {
      const sourcePath = `data/fd/${season}/${league}.csv`;
      const blobSha = tree.get(sourcePath);
      if (!blobSha) {
        throw new Error(`Pinned football-data mirror snapshot has no ${sourcePath}.`);
      }
      if (!/^[a-f0-9]{40}$/i.test(blobSha)) {
        throw new Error(`Pinned football-data mirror returned an invalid blob identifier for ${sourcePath}.`);
      }
      const bytes = await readBlob(fetchImpl, blobSha);
      const filePath = join(outputDirectory, "football-data", season, `${league}.csv`);
      await mkdir(join(outputDirectory, "football-data", season), { recursive: true });
      await writeFile(filePath, bytes);

      const timezone = sourceTimezone(league, options.timezone_overrides);
      let loaded;
      try {
        loaded = await loadHistoricalBacktestFile(filePath, {
          source_timezone: timezone,
          odds_source_name: "football-data.co.uk (public mirror CSV)",
        } satisfies HistoricalLoaderOptions);
      } catch (error) {
        throw new Error(`Downloaded ${sourcePath} but Phase 8 CSV parsing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (loaded.metadata.fixtures_loaded === 0) {
        throw new Error(`Downloaded ${sourcePath} but the Phase 8 loader produced no canonical fixtures.`);
      }
      appendDataset(dataset, loaded.dataset);

      const officialSourceUrl = `https://www.football-data.co.uk/mmz4281/${season}/${league}.csv`;
      downloads.push({
        season,
        league,
        path: archiveRelativePath(outputDirectory, filePath),
        official_source_url: officialSourceUrl,
        mirror_file_url: `${FOOTBALL_DATA_MIRROR.mirror_url}/blob/${FOOTBALL_DATA_MIRROR.commit}/${sourcePath}`,
        github_blob_sha: blobSha,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byte_length: bytes.byteLength,
        rows_seen: loaded.metadata.rows_seen,
        fixtures_loaded: loaded.metadata.fixtures_loaded,
        fixtures_skipped: loaded.metadata.fixtures_skipped,
        decision_odds_loaded: loaded.metadata.decision_odds_loaded,
        closing_odds_loaded: loaded.metadata.closing_odds_loaded,
        results_loaded: loaded.metadata.results_loaded,
        timezone,
        warnings: [...loaded.metadata.warnings],
      });
    }
  }

  const manifest: HistoricalArchiveManifest = {
    schema_version: 1,
    fetched_at: new Date().toISOString(),
    source: {
      name: "football-data.co.uk",
      homepage: FOOTBALL_DATA_MIRROR.homepage,
      mirror_url: FOOTBALL_DATA_MIRROR.mirror_url,
      mirror_commit: FOOTBALL_DATA_MIRROR.commit,
      access: "public GitHub REST API; no API key",
      attribution: "football-data.co.uk match and odds data, accessed through its public GitHub mirror; retain the source attribution and original CSV files.",
    },
    seasons,
    leagues,
    files: downloads,
  };
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return { manifest, dataset };
}

export type { HistoricalLoadMetadata };
