// Stats source registry.
//
// It contains the exact 34-name manifest (12 existing handlers + 22 additions).
// A registry entry is not a claim of live coverage: providers without a verified
// endpoint/payload contract fail closed with available() === false. The ESPN
// fixture/summary feed remains an adjacent engine input, not a source handler.

import type { SourceHandler } from "./context";
import type { StatField, StatSourceName } from "../types";

import { fotmobSource } from "./fotmob";
import { thesportsdbSource } from "./thesportsdb";
import { bzzoiroSource } from "./bzzoiro";
import { sofascoreExtraSource } from "./sofascore_extra";
import { sportscoreSource } from "./sportscore";
import { footballStandingsSource } from "./footballstandings";
import { clubEloSource } from "./clubelo";
import { openMeteoSource } from "./openmeteo";
import { asaPublicSource } from "./asa_public";
import { moviOddsSource } from "./moviodds";
import { oddsmagnetSource } from "./oddsmagnet";
import { oddsBenchSource } from "./oddsbench";
import { livescoreFootballSource } from "./livescorefootball";
import { footballVideosSource } from "./soccervideos";
import { strikerApiSource } from "./strikerapi";
import { pitchApiSource } from "./pitchapi";
import { playerEloSource } from "./playerelo";
import { kickoffApiSource } from "./kickoffapi";
import { footballLeaguesSource } from "./footballleagues";
import { footyStatsSource } from "./footystats";
import { lumifySource } from "./lumify";
import { fdb4Source } from "./fdb4";
import { footballMashapeSource } from "./footballmashape";
import { transfermarktSource } from "./transfermarkt";
import { apiFootballSource } from "./apiFootball";
import { openfootSource } from "./openfoot";
import { highlightlySource } from "./highlightly";
import { understatSource } from "./understat";
import { fbrefSource } from "./fbref";
import { openligadbSource } from "./openligadb";
import { datafcSource } from "./datafc";
import { statsbombSource } from "./statsbomb";
import { worldcup2026Source } from "./worldcup2026";
import { githubDatasetsSource } from "./githubDatasets";

function disabledSource(handler: SourceHandler): SourceHandler {
  return { ...handler, available: () => false };
}

/**
 * Registry/Oracle order follows the supplied reliability list, omitting ESPN
 * because ESPN is already a separate fixture/summary feed and has no
 * SourceHandler in this 34-source statistics manifest. The three historical-only
 * legacy handlers remain registered (so the count is stable) but are disabled.
 */
export const SOURCE_HANDLERS: Partial<Record<StatSourceName, SourceHandler>> = {
  FotMob: fotmobSource,
  TheSportsDB: thesportsdbSource,
  Bzzoiro: bzzoiroSource,
  SofaScoreExtra: sofascoreExtraSource,
  SportScore: sportscoreSource,
  FootballStandings: footballStandingsSource,
  ClubElo: clubEloSource,
  "Open-Meteo": openMeteoSource,
  "ASA Public": asaPublicSource,
  MoviOdds: moviOddsSource,
  Oddsmagnet: oddsmagnetSource,
  OddsBench: oddsBenchSource,
  livescoreFootball: livescoreFootballSource,
  FootballVideos: footballVideosSource,
  StrikerAPI: strikerApiSource,
  PitchAPI: pitchApiSource,
  PlayerElo: playerEloSource,
  KickoffAPI: kickoffApiSource,
  FootballLeagues: footballLeaguesSource,
  FootyStats: footyStatsSource,
  Lumify: lumifySource,
  FDB4: fdb4Source,
  FootballMashape: footballMashapeSource,
  Transfermarkt: transfermarktSource,
  "API-Football": apiFootballSource,
  OpenFootAPI: openfootSource,
  Highlightly: highlightlySource,
  Understat: understatSource,
  FBref: fbrefSource,
  OpenLigaDB: openligadbSource,
  datafc: datafcSource,
  // Historical-only providers are retained in the exact manifest but disabled.
  StatsBomb: disabledSource(statsbombSource),
  worldcup2026: disabledSource(worldcup2026Source),
  GitHubDatasets: disabledSource(githubDatasetsSource),
};

/** Capability matrix: source name → stat fields its normaliser can fill. */
export const SOURCE_CAPABILITIES: Partial<Record<StatSourceName, StatField[]>> = Object.fromEntries(
  (Object.keys(SOURCE_HANDLERS) as StatSourceName[]).map((name) => [
    name,
    SOURCE_HANDLERS[name]?.capabilities ?? [],
  ]),
) as Partial<Record<StatSourceName, StatField[]>>;

/** Reverse matrix: stat field → sources that provide it, in registry order. */
export const STAT_SOURCES: Partial<Record<StatField, StatSourceName[]>> = (() => {
  const map = {} as Partial<Record<StatField, StatSourceName[]>>;
  for (const source of Object.keys(SOURCE_HANDLERS) as StatSourceName[]) {
    for (const stat of SOURCE_HANDLERS[source]?.capabilities ?? []) {
      (map[stat] ??= []).push(source);
    }
  }
  return map;
})();

/** The names of all registered sources, in production Oracle order. */
export const REGISTERED_SOURCES: StatSourceName[] = Object.keys(SOURCE_HANDLERS) as StatSourceName[];
