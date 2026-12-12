import { describe, expect, it, vi } from "vitest";
import { SOURCE_CAPABILITIES, SOURCE_HANDLERS, REGISTERED_SOURCES } from "./index";
import type { SourceContext } from "./context";
import type { MatchStatsQuery, StatSourceName } from "../types";

const EXPECTED_SOURCE_ORDER: StatSourceName[] = [
  "FotMob", "TheSportsDB", "Bzzoiro", "SofaScoreExtra", "SportScore",
  "FootballStandings", "ClubElo", "Open-Meteo", "ASA Public", "MoviOdds",
  "Oddsmagnet", "OddsBench", "livescoreFootball", "FootballVideos", "StrikerAPI",
  "PitchAPI", "PlayerElo", "KickoffAPI", "FootballLeagues", "FootyStats", "Lumify",
  "FDB4", "FootballMashape", "Transfermarkt", "API-Football", "OpenFootAPI",
  "Highlightly", "Understat", "FBref", "OpenLigaDB", "datafc", "StatsBomb",
  "worldcup2026", "GitHubDatasets",
];

const UNVERIFIED_SCAFFOLDS: StatSourceName[] = [
  "FotMob", "SofaScoreExtra", "FootballStandings", "ClubElo", "Open-Meteo",
  "ASA Public", "MoviOdds", "Oddsmagnet", "OddsBench", "livescoreFootball",
  "FootballVideos", "StrikerAPI", "PitchAPI", "PlayerElo", "KickoffAPI",
  "FootballLeagues", "FootyStats", "Lumify", "FDB4", "FootballMashape",
  "Transfermarkt",
];

const MATCH: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "401879288",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-08-21T19:00:00Z",
  state: "post",
};

function makeContext(): { context: SourceContext; http: ReturnType<typeof vi.fn> } {
  const http = vi.fn(async () => ({ status: "ok" as const, httpStatus: 200, data: {} }));
  const context: SourceContext = {
    http,
    // Even an apparently configured key must not enable an unverified scaffold.
    env: () => "configured-test-key",
    timeoutMs: 3_000,
    now: () => Date.parse("2026-08-21T20:15:00Z"),
    log: vi.fn(),
  };
  return { context, http };
}

describe("canonical stats source registry", () => {
  it("contains the exact 34-name order (12 existing + 22 additions)", () => {
    expect(REGISTERED_SOURCES).toEqual(EXPECTED_SOURCE_ORDER);
    expect(new Set(REGISTERED_SOURCES).size).toBe(34);
    expect(REGISTERED_SOURCES).toHaveLength(34);
  });

  it("keeps undocumented provider scaffolds disabled with no capabilities or network calls", async () => {
    const { context, http } = makeContext();
    for (const sourceName of UNVERIFIED_SCAFFOLDS) {
      const handler = SOURCE_HANDLERS[sourceName];
      expect(handler, `${sourceName} is registered`).toBeDefined();
      expect(handler?.available(MATCH, context), `${sourceName} fails closed`).toBe(false);
      expect(handler?.capabilities, `${sourceName} advertises no unverified fields`).toEqual([]);
      expect(SOURCE_CAPABILITIES[sourceName]).toEqual([]);
      await expect(handler?.fetch(MATCH, context), `${sourceName} does not synthesize a payload`).resolves.toBeNull();
    }
    expect(http).not.toHaveBeenCalled();
  });

  it("keeps the three requested historical-only handlers disabled for every match", () => {
    const { context } = makeContext();
    for (const sourceName of ["StatsBomb", "worldcup2026", "GitHubDatasets"] as const) {
      const handler = SOURCE_HANDLERS[sourceName];
      expect(handler).toBeDefined();
      expect(handler?.available(MATCH, context)).toBe(false);
    }
  });
});
