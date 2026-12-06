// ĞIGI GIVØ — Stats source registry.
//
// Registers every source currently considered safe to try, in the same order
// as the aggregator's priority list. League- and state-scoped handlers use
// cheap no-network availability gates, so they are skipped outside the data
// they can actually provide. FBref is enabled for mapped leagues, including
// pre-match season-to-date corners/cards. GitHubDatasets remains disabled until
// its configured large-file URL and timeout budget are verified.

import type { SourceHandler } from "./context";
import type { StatField, StatSourceName } from "../types";

import { sportscoreSource } from "./sportscore";
import { apiFootballSource } from "./apiFootball";
import { openfootSource } from "./openfoot";
import { statsbombSource } from "./statsbomb";
import { datafcSource } from "./datafc";
import { worldcup2026Source } from "./worldcup2026";
import { fbrefSource } from "./fbref";
import { thesportsdbSource } from "./thesportsdb";
import { understatSource } from "./understat";
import { openligadbSource } from "./openligadb";
import { highlightlySource } from "./highlightly";
// import { githubDatasetsSource } from "./githubDatasets";

/**
 * All registered source handlers, keyed by canonical name.
 * Partial: deregistered sources are absent and the aggregator records them as
 * "no handler registered" without making a network request.
 */
export const SOURCE_HANDLERS: Partial<Record<StatSourceName, SourceHandler>> = {
  "SportScore": sportscoreSource,
  "API-Football": apiFootballSource,
  "OpenFootAPI": openfootSource,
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
  // Active Big-5 xG/shots fallback for completed matches only (not pre-match
  // averages); missing/current schedule data fails softly.
  "Understat": understatSource,
  // German leagues only; only goals/goal-conceded/clean-sheet are currently
  // normalized. The handler's league gate prevents unrelated network probes.
  "OpenLigaDB": openligadbSource,
  // Keyed opt-in and fail-soft; no probe without HIGHLIGHTLY_KEY.
  "Highlightly": highlightlySource,
  // DISABLED — the configured main/data/matches.csv URL is 404; the checked
  // master tree has no consolidated matches.csv (data is split into datasets).
  // The handler also needs a large download and a 20s minimum timeout, beyond
  // the normal source budget. Re-enable only with a verified URL and budget.
  // "GitHubDatasets": githubDatasetsSource,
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
