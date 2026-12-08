import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHistoricalFootballData } from "./historicalFetcher";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "oracle-phase9-fetcher-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("Phase 9 public historical CSV fetcher", () => {
  it("downloads original CSV bytes without credentials and parses canonical fixtures, results, and closing odds", async () => {
    const outputDirectory = await temporaryDirectory();
    const csv = [
      "Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,B365H,B365D,B365A,B365CH,B365CD,B365CA",
      "E0,16/08/2024,20:00,Arsenal,Chelsea,2,1,2.10,3.30,3.80,2.00,3.40,4.00",
    ].join("\n");
    const bytes = Buffer.from(csv, "utf8");
    const blobSha = createHash("sha1")
      .update(`blob ${bytes.byteLength}\0`)
      .update(bytes)
      .digest("hex");
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.includes("/git/trees/")) {
        return new Response(JSON.stringify({
          tree: [{
            path: "data/fd/2425/E0.csv",
            type: "blob",
            sha: blobSha,
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith(`/git/blobs/${blobSha}`)) {
        return new Response(JSON.stringify({
          sha: blobSha,
          encoding: "base64",
          content: bytes.toString("base64"),
          size: bytes.byteLength,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    });

    const fetched = await fetchHistoricalFootballData({
      seasons: ["2425"],
      leagues: ["E0"],
      output_dir: outputDirectory,
      fetch_impl: fetchImpl,
    });

    const csvPath = join(outputDirectory, "football-data", "2425", "E0.csv");
    expect(await readFile(csvPath, "utf8")).toBe(csv);
    expect(requests).toHaveLength(2);
    expect(requests.every(({ url }) => url.startsWith("https://api.github.com/"))).toBe(true);
    expect(requests.every(({ init }) => {
      const headers = new Headers(init?.headers);
      return !headers.has("Authorization");
    })).toBe(true);

    expect(fetched.dataset.fixtures).toHaveLength(1);
    expect(fetched.dataset.fixtures[0]).toMatchObject({
      league_slug: "eng.1",
      league_name: "Premier League",
      kickoff_at: "2024-08-16T19:00:00.000Z",
      home_team: "Arsenal",
      away_team: "Chelsea",
    });
    expect(fetched.dataset.results[0]).toMatchObject({
      home_score: 2,
      away_score: 1,
    });
    expect(fetched.dataset.odds).toEqual(expect.arrayContaining([
      expect.objectContaining({
        phase: "decision",
        market_label: "h2h",
        selection: "Home",
        decimal_odds: 2.1,
      }),
      expect.objectContaining({
        phase: "closing",
        market_label: "h2h",
        selection: "Home",
        decimal_odds: 2,
        source_column: "B365CH",
      }),
    ]));
    expect(fetched.manifest.files[0]).toMatchObject({
      season: "2425",
      league: "E0",
      official_source_url: "https://www.football-data.co.uk/mmz4281/2425/E0.csv",
      github_blob_sha: blobSha,
      byte_length: bytes.byteLength,
      rows_seen: 1,
      fixtures_loaded: 1,
      results_loaded: 1,
    });
    expect(fetched.manifest.source.access).toBe("public GitHub REST API; no API key");
  });
});
