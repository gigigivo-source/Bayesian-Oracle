// ĞIGI GIVØ — Stats source registry.
//
// Registers the 16 native canonical match-stat normalizers in priority order.
// This map is intentionally TeamStats-only. The broader typed, multi-feed
// canonical source-handler registry (including odds, fixtures, standings, Elo,
// datasets, and scouting) is in ./canonical.ts. League-, state-, and
// identifier-scoped stat handlers use cheap no-network availability gates.
// ESPN contributes native-event summary boxscores; FBref includes pre-match
// season-to-date corners/cards; GitHubDatasets is a historical fallback.

import type { SourceHandler } from "./context";
import type { StatField, StatSourceName } from "../types";

import { sportscoreSource } from "./sportscore";
import { apiFootballSource } from "./apiFootball";
import { bzzoiroSource } from "./bzzoiro";
import { espnSource } from "./espn";
import { statsbombSource } from "./statsbomb";
import { datafcSource } from "./datafc";
import { worldcup2026Source } from "./worldcup2026";
import { fbrefSource } from "./fbref";
import { thesportsdbSource } from "./thesportsdb";
import { understatSource } from "./understat";
import { openligadbSource } from "./openligadb";
import { highlightlySource } from "./highlightly";
import { strikerApiSource } from "./strikerApi";
import { pitchApiSource } from "./pitchApi";
import { githubDatasetsSource } from "./githubDatasets";
import { footballDataOrgSource } from "./footballDataOrg";

/**
 * All registered source handlers, keyed by canonical name.
 * Partial: deregistered sources are absent and the aggregator records them as
 * "no handler registered" without making a network request.
 */
export const SOURCE_HANDLERS: Partial<Record<StatSourceName, SourceHandler>> = {
  "SportScore": sportscoreSource,
  "API-Football": apiFootballSource,
  // Bzzoiro supplies post-match xG/xGA only; live and pre-match rolling xG
  // remain in the existing, separately attributed enrichment paths.
  "Bzzoiro": bzzoiroSource,
  // ESPN summary boxscore fallback: accepts only ESPN-native event IDs and
  // skips pre-match fixtures; all contributed fields retain ESPN attribution.
  "ESPN": espnSource,
  // Active xG/shots fallback for completed top-five-league matches. Open data
  // is primarily historical; available() gates upcoming fixtures before fetch.
  "StatsBomb": statsbombSource,
  // Keyed/self-hosted sidecar; inert until DATAFCC_ENDPOINT is configured.
  "datafc": datafcSource,
  // Registered for completed World Cup fixtures only; gated by tournament slug.
  "worldcup2026": worldcup2026Source,
  // Active mapped-league xG/shots fallback: match reports post-match, plus one
  // pre-match squad-average request for corners/cards.
  "FBref": fbrefSource,
  // Uses the public free test key when THESPORTSDB_KEY is unset (rate-limited).
  "TheSportsDB": thesportsdbSource,
  // Active Big-Five xG source: completed fixtures use match events; upcoming
  // fixtures use only team averages from completed season rows before kickoff.
  "Understat": understatSource,
  // German leagues only; only goals/goal-conceded/clean-sheet are currently
  // normalized. The handler's league gate prevents unrelated network probes.
  "OpenLigaDB": openligadbSource,
  // Keyed opt-in and fail-soft; no probe without HIGHLIGHTLY_KEY.
  "Highlightly": highlightlySource,
  // Resolve a documented league/date fixture to a provider-native game ID;
  // stats-only (including xG), with odds deliberately excluded.
  "StrikerAPI": strikerApiSource,
  // Resolve a unique UTC-date fixture and use only its verified full-match stats.
  "PitchAPI": pitchApiSource,
  // Active historical goals/cards fallback; pre-match and unsupported seasons
  // are gated without network traffic.
  "GitHubDatasets": githubDatasetsSource,
  // Free-tier result source; only verified final goals are normalized.
  "Football-Data.org": footballDataOrgSource,
};

/** Capability matrix: source name → stat fields its normaliser can fill. */
export const SOURCE_CAPABILITIES: Partial<Record<StatSourceName, StatField[]>> = Object.fromEntries(
  (Object.keys(SOURCE_HANDLERS) as StatSourceName[]).map((name) => [
    name,
    SOURCE_HANDLERS[name]?.capabilities ?? [],
  ]),
) as Partial<Record<StatSourceName, StatField[]>>;

/** Reverse matrix: stat field → sources that provide it, in priority order. */
export const STAT_SOURCES: Partial<Record<StatField, StatSourceName[]>> = (() => {
  const map = {} as Partial<Record<StatField, StatSourceName[]>>;
  for (const source of Object.keys(SOURCE_HANDLERS) as StatSourceName[]) {
    for (const stat of SOURCE_HANDLERS[source]?.capabilities ?? []) {
      (map[stat] ??= []).push(source);
    }
  }
  return map;
})();

/** The names of all registered sources, in priority/registration order. */
export const REGISTERED_SOURCES: StatSourceName[] = Object.keys(SOURCE_HANDLERS) as StatSourceName[];
