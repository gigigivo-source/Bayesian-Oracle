#!/usr/bin/env tsx
/**
 * Reproducible StatsBomb Open Data replay for Aston Villa–Newcastle (2016-05-07).
 *
 * Pins the public archive commit, downloads only the target match and the 20
 * prior match timelines for each team through GitHub's public REST API, and
 * caches the raw source files outside the repository. No provider key or local
 * /tmp fixture is required. The post-match result is a source/provenance
 * diagnostic, not a clean backtest; the separate pre-match run excludes the
 * target timeline.
 *
 * Usage: npm run probe:statsbomb
 * Cache: STATSBOMB_PROBE_CACHE_DIR or ~/.cache/bayesian-oracle/statsbomb-probe
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  emptyCanonicalMatchStats,
  nonNullFieldCount,
  STAT_FIELDS,
  type PartialTeamStats,
  type SourcePayload,
  type StatField,
} from "../src/lib/data/types";
import type { StatsFetchResult, StatsFieldSources } from "../src/lib/data/aggregator";
import { normaliseStatsBombEvents } from "../src/lib/data/sources/statsbomb";
import type { FixtureLite, FormGame, MatchSummary, TeamForm } from "../src/lib/espn";
import type { ProfileWithProviders } from "../src/lib/engine/realLambdas";
import type { StatDistribution } from "../src/lib/engine/sofascore";
import { runEngineFromReal } from "../src/lib/engine/engine";

const API = "https://api.github.com/repos/statsbomb/open-data";
const SOURCE_COMMIT = "4b73468fc5b0f1950f9f66fada70ad3a4f9327cb";
const MATCHES_PATH = "data/matches/2/27.json";
const TARGET_MATCH_ID = 3754070;
const CACHE_DIR = path.resolve(
  process.env.STATSBOMB_PROBE_CACHE_DIR?.trim() ||
    path.join(homedir(), ".cache", "bayesian-oracle", "statsbomb-probe"),
);
const API_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "Bayesian-Oracle-StatsBomb-Probe",
  "X-GitHub-Api-Version": "2022-11-28",
};
const EMPTY_DISTRIBUTION: StatDistribution = { mean: null, std: null, n: 0 };

type RawMatch = {
  match_id: number;
  match_date: string;
  home_score: number;
  away_score: number;
  home_team: { home_team_name: string };
  away_team: { away_team_name: string };
};

type TreeEntry = { path: string; sha: string; type: string };
type GitTree = { sha: string; truncated: boolean; tree: TreeEntry[] };
type GitBlob = { sha: string; encoding: string; content: string };

function sha1GitBlob(content: Uint8Array): string {
  const header = Buffer.from(`blob ${content.byteLength}\0`, "utf8");
  return createHash("sha1").update(header).update(content).digest("hex");
}

function cachePathFor(relativePath: string): string {
  return path.join(CACHE_DIR, ...relativePath.split("/"));
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400).replace(/\s+/g, " ");
    throw new Error(`GitHub API request failed (${response.status}) for ${url}: ${detail}`);
  }
  return await response.json() as T;
}

async function loadTree(): Promise<GitTree> {
  const cachePath = path.join(CACHE_DIR, "tree.json");
  try {
    const cached = JSON.parse(await readFile(cachePath, "utf8")) as GitTree;
    if (cached.sha === SOURCE_COMMIT && cached.truncated === false && Array.isArray(cached.tree)) {
      return cached;
    }
  } catch {
    // No usable cached tree: retrieve the pinned revision below.
  }

  const tree = await fetchJson<GitTree>(`${API}/git/trees/${SOURCE_COMMIT}?recursive=1`);
  if (tree.sha !== SOURCE_COMMIT || tree.truncated) {
    throw new Error(`StatsBomb tree is not complete or does not match pinned commit ${SOURCE_COMMIT}`);
  }
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(cachePath, JSON.stringify(tree));
  return tree;
}

async function readPinnedBlob(relativePath: string, expectedSha: string): Promise<Buffer> {
  const cachePath = cachePathFor(relativePath);
  try {
    const cached = await readFile(cachePath);
    if (sha1GitBlob(cached) === expectedSha) return cached;
    console.warn(`Ignoring cached file with an unexpected Git blob hash: ${relativePath}`);
  } catch {
    // Missing cache entry; fetch it from the pinned Git blob below.
  }

  const blob = await fetchJson<GitBlob>(`${API}/git/blobs/${expectedSha}`);
  if (blob.sha !== expectedSha || blob.encoding !== "base64") {
    throw new Error(`Unexpected Git blob response for ${relativePath} (${expectedSha})`);
  }
  const content = Buffer.from(blob.content.replace(/\s/g, ""), "base64");
  if (sha1GitBlob(content) !== expectedSha) {
    throw new Error(`Git blob integrity check failed for ${relativePath} (${expectedSha})`);
  }
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, content);
  return content;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await task(items[index]);
    }
  }));
  return results;
}

function isTeamMatch(match: RawMatch, teamName: string): boolean {
  return match.home_team.home_team_name === teamName ||
    match.away_team.away_team_name === teamName;
}

function distribution(values: Array<number | null>): StatDistribution {
  const observed = values.filter((value): value is number =>
    value !== null && Number.isFinite(value),
  );
  if (observed.length === 0) return EMPTY_DISTRIBUTION;
  const mean = observed.reduce((sum, value) => sum + value, 0) / observed.length;
  const variance = observed.reduce((sum, value) => sum + (value - mean) ** 2, 0) / observed.length;
  return { mean, std: Math.sqrt(variance), n: observed.length };
}

function makeTeamForm(teamName: string, matches: RawMatch[]): TeamForm {
  const prior = matches
    .filter((match) => isTeamMatch(match, teamName))
    .sort((a, b) => a.match_date.localeCompare(b.match_date))
    .slice(-5);
  if (prior.length !== 5) {
    throw new Error(`${teamName}: expected five prior result rows, found ${prior.length}`);
  }
  const games: FormGame[] = prior.map((match) => {
    const isHome = match.home_team.home_team_name === teamName;
    const scoreFor = isHome ? match.home_score : match.away_score;
    const scoreAgainst = isHome ? match.away_score : match.home_score;
    const result: FormGame["result"] = scoreFor > scoreAgainst
      ? "W"
      : scoreFor === scoreAgainst
        ? "D"
        : "L";
    return {
      date: match.match_date,
      opponent: isHome ? match.away_team.away_team_name : match.home_team.home_team_name,
      opponentLogo: null,
      result,
      scoreFor,
      scoreAgainst,
      atVs: isHome ? "vs" : "at",
      competition: "Premier League",
    };
  });
  return {
    teamId: teamName,
    teamName,
    source: "StatsBomb",
    games,
    gfAvg: games.reduce((sum, game) => sum + game.scoreFor, 0) / games.length,
    gaAvg: games.reduce((sum, game) => sum + game.scoreAgainst, 0) / games.length,
    points: games.reduce((sum, game) =>
      sum + (game.result === "W" ? 3 : game.result === "D" ? 1 : 0), 0),
  };
}

function makeProfile(
  teamName: string,
  matches: RawMatch[],
  eventPayloads: Map<number, SourcePayload>,
): ProfileWithProviders {
  const prior = matches
    .filter((match) => isTeamMatch(match, teamName))
    .sort((a, b) => a.match_date.localeCompare(b.match_date))
    .slice(-20);
  const observations = prior.map((match) => {
    const payload = eventPayloads.get(match.match_id);
    if (!payload) throw new Error(`Missing normalized StatsBomb event timeline ${match.match_id}`);
    return match.home_team.home_team_name === teamName ? payload.home : payload.away;
  });
  if (
    observations.length !== 20 ||
    observations.some((stats) => stats.shots == null || stats.passes == null)
  ) {
    throw new Error(`${teamName}: expected 20 complete StatsBomb event timelines for profile construction`);
  }
  const metric = (key: keyof PartialTeamStats) => distribution(observations.map((stats) => {
    const value = stats[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }));
  return {
    teamId: teamName,
    samples: prior.length,
    providers: ["StatsBomb"],
    shots: metric("shots"),
    sot: metric("shotsOnTarget"),
    corners: metric("corners"),
    cards: distribution(observations.map((stats) =>
      typeof stats.yellowCards === "number" && typeof stats.redCards === "number"
        ? stats.yellowCards + stats.redCards
        : null,
    )),
    fouls: metric("fouls"),
    offsides: metric("offsides"),
    saves: metric("saves"),
    // StatsBomb event data does not directly measure possession, crosses, or long balls.
    possession: EMPTY_DISTRIBUTION,
    passes: metric("passes"),
    passAccuracy: metric("passAccuracy"),
    crosses: EMPTY_DISTRIBUTION,
    longBalls: EMPTY_DISTRIBUTION,
    tackles: metric("tackles"),
    clearances: metric("clearances"),
    interceptions: metric("interceptions"),
    blockedShots: metric("blockedShots"),
  };
}

function matchEventPath(matchId: number): string {
  return `data/events/${matchId}.json`;
}

async function main(): Promise<void> {
  const tree = await loadTree();
  const shaByPath = new Map(
    tree.tree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.sha]),
  );
  const matchesSha = shaByPath.get(MATCHES_PATH);
  if (!matchesSha) throw new Error(`Pinned StatsBomb archive is missing ${MATCHES_PATH}`);
  const matches = JSON.parse((await readPinnedBlob(MATCHES_PATH, matchesSha)).toString("utf8")) as RawMatch[];
  const target = matches.find((match) => match.match_id === TARGET_MATCH_ID);
  if (!target) throw new Error(`StatsBomb match ${TARGET_MATCH_ID} is absent from ${MATCHES_PATH}`);

  const homeName = target.home_team.home_team_name;
  const awayName = target.away_team.away_team_name;
  const pastMatches = matches.filter((match) => match.match_date < target.match_date);
  const homeHistory = pastMatches
    .filter((match) => isTeamMatch(match, homeName))
    .sort((a, b) => a.match_date.localeCompare(b.match_date))
    .slice(-20);
  const awayHistory = pastMatches
    .filter((match) => isTeamMatch(match, awayName))
    .sort((a, b) => a.match_date.localeCompare(b.match_date))
    .slice(-20);
  if (homeHistory.length !== 20 || awayHistory.length !== 20) {
    throw new Error(`Expected 20 prior matches per team; got ${homeHistory.length} and ${awayHistory.length}`);
  }

  const selectedMatches = new Map<number, RawMatch>();
  for (const match of [...homeHistory, ...awayHistory, target]) {
    selectedMatches.set(match.match_id, match);
  }
  const eventRows = [...selectedMatches.values()].sort((a, b) => a.match_id - b.match_id);
  const missingEvents = eventRows.filter((match) => !shaByPath.has(matchEventPath(match.match_id)));
  if (missingEvents.length > 0) {
    throw new Error(`Pinned archive has no event timeline for match IDs: ${missingEvents.map((match) => match.match_id).join(", ")}`);
  }

  console.log(
    `Loading ${eventRows.length} pinned StatsBomb event timelines for ${homeName} vs ${awayName} ` +
      `(archive ${SOURCE_COMMIT}); cache: ${CACHE_DIR}`,
  );
  const eventPayloads = new Map<number, SourcePayload>();
  await mapWithConcurrency(eventRows, 3, async (match) => {
    const relativePath = matchEventPath(match.match_id);
    const sha = shaByPath.get(relativePath);
    if (!sha) throw new Error(`Missing Git blob SHA for ${relativePath}`);
    const raw = await readPinnedBlob(relativePath, sha);
    const payload = normaliseStatsBombEvents(
      JSON.parse(raw.toString("utf8")) as unknown[],
      match.home_team.home_team_name,
      match.away_team.away_team_name,
    );
    eventPayloads.set(match.match_id, payload);
    return match.match_id;
  });

  const homeForm = makeTeamForm(homeName, homeHistory);
  const awayForm = makeTeamForm(awayName, awayHistory);
  const profiles = {
    home: makeProfile(homeName, pastMatches, eventPayloads),
    away: makeProfile(awayName, pastMatches, eventPayloads),
  };
  const query = {
    leagueSlug: "eng.1",
    eventId: String(target.match_id),
    homeTeam: homeName,
    awayTeam: awayName,
    date: target.match_date,
    state: "post" as const,
  };
  const targetPayload = eventPayloads.get(target.match_id);
  if (!targetPayload) throw new Error(`Missing normalized target event timeline ${target.match_id}`);
  const stats = emptyCanonicalMatchStats(query);
  Object.assign(stats.home, targetPayload.home);
  Object.assign(stats.away, targetPayload.away);
  stats.metadata.source = "StatsBomb";
  stats.metadata.sources = ["StatsBomb"];

  const fieldSources: StatsFieldSources = { home: {}, away: {} };
  for (const side of ["home", "away"] as const) {
    for (const field of [...STAT_FIELDS, "cleanSheet"] as StatField[]) {
      if (stats[side][field] !== null) fieldSources[side][field] = "StatsBomb";
    }
  }
  const statsTrace: StatsFetchResult = {
    stats,
    cacheKey: `statsbomb-open-data:eng.1:${target.match_id}`,
    attempts: [{
      source: "StatsBomb",
      status: "ok",
      fields: nonNullFieldCount(stats),
      detail: `Normalized StatsBomb EPL event timeline ${target.match_id}`,
    }],
    fieldSources,
  };

  const fixture: FixtureLite = {
    id: String(target.match_id),
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: `${target.match_date}T14:00:00Z`,
    state: "post",
    statusDetail: "Final",
    venue: null,
    home: {
      id: homeName,
      name: homeName,
      shortName: homeName,
      abbrev: "AVL",
      logo: null,
      color: null,
      score: String(target.home_score),
      homeAway: "home",
    },
    away: {
      id: awayName,
      name: awayName,
      shortName: awayName,
      abbrev: "NEW",
      logo: null,
      color: null,
      score: String(target.away_score),
      homeAway: "away",
    },
    neutralSite: false,
  };
  const summary = {
    odds: null,
    homeForm,
    awayForm,
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: null,
    boxscore: null,
  } as unknown as MatchSummary;
  const sourceQuality = {
    primarySource: "StatsBomb",
    contributingSources: ["StatsBomb"],
    fieldCoverage: nonNullFieldCount(stats) / (STAT_FIELDS.length * 2 + 2),
  };
  const result = runEngineFromReal(fixture, summary, profiles, {
    stats,
    sourceQuality,
    confidence: { policy: "flag" },
    rankingMode: "B",
  }, statsTrace);

  // Point-in-time control: keep the same prior form/profile evidence, but do
  // not pass the target match's observed stats into the engine.
  const preFixture: FixtureLite = {
    ...fixture,
    state: "pre",
    statusDetail: "Scheduled",
    home: { ...fixture.home, score: null },
    away: { ...fixture.away, score: null },
  };
  const preMatchResult = runEngineFromReal(preFixture, summary, profiles, {
    sourceQuality: { primarySource: "StatsBomb", contributingSources: ["StatsBomb"] },
    confidence: { policy: "flag" },
    rankingMode: "B",
  });

  const matchEventShas = Object.fromEntries(eventRows.map((match) => [
    String(match.match_id),
    shaByPath.get(matchEventPath(match.match_id)),
  ]));
  const output = {
    attribution: {
      dataSource: "StatsBomb Open Data",
      repository: "https://github.com/statsbomb/open-data",
      archiveCommit: SOURCE_COMMIT,
      matchList: { path: MATCHES_PATH, gitBlobSha: matchesSha },
      note: "The source repository requests StatsBomb attribution for published analysis based on this data.",
    },
    fixture: {
      competition: "Premier League",
      match: `${homeName} ${target.home_score}-${target.away_score} ${awayName}`,
      date: target.match_date,
      matchId: target.match_id,
      state: fixture.state,
    },
    providerEvidence: {
      targetEventTimeline: {
        path: matchEventPath(target.match_id),
        gitBlobSha: shaByPath.get(matchEventPath(target.match_id)),
      },
      priorMatchEventTimelines: Object.fromEntries(
        Object.entries(matchEventShas).filter(([id]) => Number(id) !== target.match_id),
      ),
      priorMatchProfiles: {
        home: {
          provider: "StatsBomb",
          samples: profiles.home.samples,
          shotsMean: profiles.home.shots.mean,
          cornersMean: profiles.home.corners.mean,
        },
        away: {
          provider: "StatsBomb",
          samples: profiles.away.samples,
          shotsMean: profiles.away.shots.mean,
          cornersMean: profiles.away.corners.mean,
        },
      },
      targetStats: {
        home: {
          xg: stats.home.xg,
          shots: stats.home.shots,
          shotsOnTarget: stats.home.shotsOnTarget,
          corners: stats.home.corners,
        },
        away: {
          xg: stats.away.xg,
          shots: stats.away.shots,
          shotsOnTarget: stats.away.shotsOnTarget,
          corners: stats.away.corners,
        },
      },
      fieldProvenance: {
        homeXg: fieldSources.home.xg,
        awayXg: fieldSources.away.xg,
        homeCorners: fieldSources.home.corners,
        awayCorners: fieldSources.away.corners,
      },
    },
    preMatch: {
      top10Count: preMatchResult.top10.length,
      lambdas: {
        homeGoals: preMatchResult.lambdas["λ Home Goals"],
        awayGoals: preMatchResult.lambdas["λ Away Goals"],
      },
      lambdaEvidence: {
        homeGoals: preMatchResult.lambdaStatuses?.["λ Home Goals"],
        awayGoals: preMatchResult.lambdaStatuses?.["λ Away Goals"],
      },
      evidence: {
        samples: preMatchResult.match.evidenceSamples,
        coverage: preMatchResult.match.evidenceCoverage,
      },
      picks: preMatchResult.top10.map(({ name, selection, hitRate, grade }) => ({
        name,
        selection,
        hitRate,
        grade,
      })),
    },
    engine: {
      totalMarkets: result.totalMarkets,
      qualifiedMarkets: result.qualifiedMarkets,
      top10Count: result.top10.length,
      top10: result.top10.map(({ name, selection, family, hitRate, grade }) => ({
        name,
        selection,
        family,
        hitRate,
        grade,
      })),
      lambdas: {
        homeGoals: result.lambdas["λ Home Goals"],
        awayGoals: result.lambdas["λ Away Goals"],
        homeCorners: result.lambdas["λ Home Corners"],
        awayCorners: result.lambdas["λ Away Corners"],
      },
      lambdaEvidence: {
        homeGoals: result.lambdaStatuses?.["λ Home Goals"],
        awayGoals: result.lambdaStatuses?.["λ Away Goals"],
      },
      sampleCount: result.match.evidenceSamples,
      dataCoverage: result.match.evidenceCoverage,
      sourceTrace: statsTrace.attempts,
      sourceProvenance: result.deepStats?.sources,
    },
  };

  console.log(JSON.stringify(output, null, 2));
}

main().catch((error: unknown) => {
  console.error("StatsBomb probe failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
