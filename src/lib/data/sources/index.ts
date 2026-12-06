// ĞIGI GIVØ — Stats source registry.
//
// Registers every source currently considered safe to try, in the same order
// as the aggregator's priority list. League- and state-scoped handlers use
// cheap no-network availability gates, so they are skipped outside the data
// they can actually provide. FBref and GitHubDatasets remain deregistered for
// the reported/verified availability and performance issues recorded below.

import type { SourceHandler } from "./context";
import type { StatField, StatSourceName } from "../types";

import { sportscoreSource } from "./sportscore";
import { apiFootballSource } from "./apiFootball";
import { openfootSource } from "./openfoot";
import { statsbombSource } from "./statsbomb";
import { datafcSource } from "./datafc";
import { worldcup2026Source } from "./worldcup2026";
// import { fbrefSource } from "./fbref";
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
  // Enabled for completed top-five-league matches only. Open data is primarily
  // historical; available() prevents speculative lookups for upcoming fixtures.
  "StatsBomb": statsbombSource,
  // Keyed/self-hosted sidecar; inert until DATAFCC_ENDPOINT is configured.
  "datafc": datafcSource,
  // Registered for completed World Cup fixtures only; gated by tournament slug.
  "worldcup2026": worldcup2026Source,
  // DISABLED — FBref was reported to return 403 from deployed egress despite
  // browser headers. The handler also throttles to one request/second; re-enable
  // only after confirming the production egress path can reach the site.
  // "FBref": fbrefSource,
  // Uses the public free test key when THESPORTSDB_KEY is unset (rate-limited).
  "TheSportsDB": thesportsdbSource,
  // Enabled for completed Big-5 matches only. This is match-event xG, not a
  // pre-match season-average source; a missing/current schedule fails softly.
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
