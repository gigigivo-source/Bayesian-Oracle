import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadHistoricalArchive } from "./historicalArchive";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "oracle-phase9-archive-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeArchive(root: string, csv: string, shaOverride?: string): Promise<void> {
  const relativePath = "football-data/2425/E0.csv";
  const filePath = join(root, relativePath);
  await mkdir(join(root, "football-data", "2425"), { recursive: true });
  await writeFile(filePath, csv, "utf8");
  const sha256 = shaOverride ?? createHash("sha256").update(csv).digest("hex");
  await writeFile(join(root, "manifest.json"), JSON.stringify({
    schema_version: 1,
    fetched_at: "2026-12-05T00:00:00.000Z",
    source: {
      name: "football-data.co.uk",
      homepage: "https://www.football-data.co.uk/",
      mirror_url: "https://github.com/Char2mant/futbol-veri-aynasi",
      mirror_commit: "2045659b042b705b79f7e05040421ee8c5929906",
      access: "public GitHub REST API; no API key",
      attribution: "football-data.co.uk",
    },
    seasons: ["2425"],
    leagues: ["E0"],
    files: [{
      season: "2425",
      league: "E0",
      path: relativePath,
      official_source_url: "https://www.football-data.co.uk/mmz4281/2425/E0.csv",
      mirror_file_url: "https://github.com/Char2mant/futbol-veri-aynasi",
      github_blob_sha: "blob-sha",
      sha256,
      byte_length: Buffer.byteLength(csv),
      rows_seen: 1,
      fixtures_loaded: 1,
      fixtures_skipped: 0,
      decision_odds_loaded: 3,
      closing_odds_loaded: 3,
      results_loaded: 1,
      timezone: "Europe/London",
      warnings: [],
    }],
  }, null, 2), "utf8");
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("Phase 9 historical archive loader", () => {
  it("checksum-verifies downloaded CSVs and combines them through the Phase 8 canonical loader", async () => {
    const root = await temporaryDirectory();
    const csv = [
      "Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,B365H,B365D,B365A,B365CH,B365CD,B365CA",
      "E0,16/08/2024,20:00,Arsenal,Chelsea,2,1,2.10,3.30,3.80,2.00,3.40,4.00",
    ].join("\n");
    await writeArchive(root, csv);

    const loaded = await loadHistoricalArchive(root);
    expect(loaded.metadata).toMatchObject({
      fixtures_loaded: 1,
      fixtures_skipped: 0,
      decision_odds_loaded: 3,
      closing_odds_loaded: 3,
      results_loaded: 1,
    });
    expect(loaded.dataset.fixtures[0]).toMatchObject({
      league_slug: "eng.1",
      kickoff_at: "2024-08-16T19:00:00.000Z",
      home_team: "Arsenal",
    });
    expect(loaded.dataset.results[0]).toMatchObject({ home_score: 2, away_score: 1 });
    expect(loaded.dataset.odds).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "closing", source_column: "B365CH", decimal_odds: 2 }),
    ]));
    expect(loaded.dataset.fixtures[0]?.pre_match_observations).toEqual([]);
  });

  it("refuses to replay a CSV whose downloaded bytes no longer match the manifest", async () => {
    const root = await temporaryDirectory();
    const csv = [
      "Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG",
      "E0,16/08/2024,20:00,Arsenal,Chelsea,2,1",
    ].join("\n");
    await writeArchive(root, csv, "0".repeat(64));

    await expect(loadHistoricalArchive(root)).rejects.toThrow(/checksum mismatch/);
  });
});
