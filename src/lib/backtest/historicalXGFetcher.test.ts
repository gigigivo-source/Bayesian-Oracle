import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateUnderstatShotCsv,
  fetchHistoricalXGArchive,
  parseHistoricalXGMatchesCsv,
} from "./historicalXGFetcher";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "oracle-phase10-xg-fetcher-"));
  temporaryDirectories.push(directory);
  return directory;
}

function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

const FOOTBALL_CSV = [
  "Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,B365H,B365D,B365A,B365CH,B365CD,B365CA",
  "E0,16/08/2019,20:00,Arsenal,Chelsea,2,1,2.10,3.30,3.80,2.00,3.40,4.00",
].join("\r\n");

const UNDERSTAT_CSV = [
  "id,minute,result,X,Y,xG,player,h_a,player_id,situation,season,shotType,match_id,h_team,a_team,h_goals,a_goals,date,player_assisted,lastAction",
  "1,10,MissedShots,0.8,0.5,0.31,Home Player,h,10,OpenPlay,2019,RightFoot,1001,Arsenal,Chelsea,2,1,2019-08-16 20:00:00,,Pass",
  "2,30,MissedShots,0.7,0.5,0.14,Home Player,h,10,OpenPlay,2019,RightFoot,1001,Arsenal,Chelsea,2,1,2019-08-16 20:00:00,,Pass",
  "3,55,MissedShots,0.6,0.5,0.22,Away Player,a,20,OpenPlay,2019,RightFoot,1001,Arsenal,Chelsea,2,1,2019-08-16 20:00:00,,Pass",
].join("\n");

describe("Phase 10 public historical Understat xG fetcher", () => {
  it("aggregates shot-level xG into match-level home/away xG", () => {
    const aggregated = aggregateUnderstatShotCsv(UNDERSTAT_CSV, "1920", "E0", "datasets/epl/shots_epl_19-20.csv");
    expect(aggregated.shot_rows).toBe(3);
    expect(aggregated.matches).toEqual([expect.objectContaining({
      season: "1920",
      league: "E0",
      source_match_id: "1001",
      match_date: "2019-08-16",
      home_team: "Arsenal",
      away_team: "Chelsea",
      home_score: 2,
      away_score: 1,
      home_xg: 0.45,
      away_xg: 0.22,
      shot_count: 3,
    })]);
  });

  it("fetches pinned football-data odds/results and Understat shots without credentials, verifies Git blobs, and writes the merged xG artifact", async () => {
    const outputDirectory = await temporaryDirectory();
    const footballBytes = Buffer.from(FOOTBALL_CSV, "utf8");
    const understatBytes = Buffer.from(UNDERSTAT_CSV, "utf8");
    const footballSha = gitBlobSha(footballBytes);
    const understatSha = gitBlobSha(understatBytes);
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.includes("/repos/Char2mant/futbol-veri-aynasi/git/trees/")) {
        return new Response(JSON.stringify({
          tree: [{ path: "data/fd/1920/E0.csv", type: "blob", sha: footballSha }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/repos/douglasbc/scraping-understat-dataset/git/trees/")) {
        return new Response(JSON.stringify({
          tree: [{ path: "datasets/epl/shots_epl_19-20.csv", type: "blob", sha: understatSha }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith(`/git/blobs/${footballSha}`)) {
        return new Response(JSON.stringify({
          sha: footballSha,
          encoding: "base64",
          content: footballBytes.toString("base64"),
          size: footballBytes.byteLength,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith(`/git/blobs/${understatSha}`)) {
        return new Response(JSON.stringify({
          sha: understatSha,
          encoding: "base64",
          content: understatBytes.toString("base64"),
          size: understatBytes.byteLength,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    });

    const fetched = await fetchHistoricalXGArchive({
      seasons: ["1920"],
      leagues: ["E0"],
      output_dir: outputDirectory,
      fetch_impl: fetchImpl,
    });

    expect(requests).toHaveLength(4);
    expect(requests.every(({ url }) => url.startsWith("https://api.github.com/"))).toBe(true);
    expect(requests.every(({ init }) => !new Headers(init?.headers).has("Authorization"))).toBe(true);
    expect(await readFile(join(outputDirectory, "football-data/1920/E0.csv"), "utf8")).toBe(FOOTBALL_CSV);
    expect(fetched.manifest.football_data_files[0]).toMatchObject({
      season: "1920",
      league: "E0",
      github_blob_sha: footballSha,
      fixtures_loaded: 1,
      results_loaded: 1,
      closing_odds_loaded: 3,
    });
    expect(fetched.manifest.understat_shot_files[0]).toMatchObject({
      season: "1920",
      league: "E0",
      github_blob_sha: understatSha,
      shot_rows: 3,
      match_rows: 1,
    });
    expect(fetched.xg_matches[0]?.home_xg).toBe(0.45);
    expect(parseHistoricalXGMatchesCsv(await readFile(join(outputDirectory, "xg-matches.csv"), "utf8")))
      .toMatchObject([{ source_match_id: "1001", home_xg: 0.45, away_xg: 0.22 }]);
    expect(fetched.manifest.source.xg.retrieval).toBe("public GitHub REST API; no API key");
    expect(fetched.manifest.source.xg.license_status).toMatch(/no SPDX license/i);
  });

  it("rejects inconsistent source match metadata and shot xG outside the probability range", () => {
    const inconsistent = UNDERSTAT_CSV.replace(
      "3,55,MissedShots,0.6,0.5,0.22,Away Player,a,20,OpenPlay,2019,RightFoot,1001,Arsenal,Chelsea,2,1,2019-08-16 20:00:00,,Pass",
      "3,55,MissedShots,0.6,0.5,0.22,Away Player,a,20,OpenPlay,2019,RightFoot,1001,Arsenal,Spurs,2,1,2019-08-16 20:00:00,,Pass",
    );
    expect(() => aggregateUnderstatShotCsv(inconsistent, "1920", "E0", "source.csv"))
      .toThrow(/inconsistent metadata/);
    expect(() => aggregateUnderstatShotCsv(UNDERSTAT_CSV.replace(",0.31,Home Player,", ",1.31,Home Player,"), "1920", "E0", "source.csv"))
      .toThrow(/invalid shot xG/);
  });
});
