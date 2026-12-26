// Provider ELIGIBILITY matrix — pins which of the 14 registered sources a
// finished/pre-match fixture can actually reach through its `available()`
// gate, with every standard provider key configured.
//
// Why this exists: the settlement fallback chain only falls back across
// sources that are ELIGIBLE for the match. A source whose gate silently
// narrows (state restriction, league whitelist, slug pattern) reduces the
// effective provider count for corners/cards/shots without failing any other
// test — this suite makes that count a reviewed, pinned contract, so a gate
// regression is a red build instead of a quiet no-data VOID.
//
// Environment: all standard provider keys are granted (see PROVIDER_KEYS);
// custom-override envs (GITHUB_DATASET_URLS, …) stay empty so the matrix
// reflects pure provider logic, not this machine's configuration.
// `http` throws — `available()` is a cheap pre-flight gate and must never
// fetch.

import { describe, expect, it } from "vitest";
import { REGISTERED_SOURCES, SOURCE_HANDLERS } from "./sources";
import type { SourceContext } from "./sources/context";
import type { MatchStatsQuery, StatSourceName } from "./types";

const PROVIDER_KEYS = new Set([
  "RAPIDAPI_KEY",
  "API_FOOTBALL_KEY",
  "FOOTBALL_API_KEY",
  "HIGHLIGHTLY_KEY",
  "STRIKER_API_KEY",
  "PITCH_API_KEY",
  "DATAFCC_ENDPOINT",
  "FOOTBALL_DATA_KEY",
  "BZOOIRO_KEY",
]);

/** Fixed clock so the pre-match `isFutureFixture` checks are deterministic. */
const NOW_MS = Date.parse("2026-12-20T12:00:00Z");

function gateContext(): SourceContext {
  return {
    http: async () => {
      throw new Error("available() must never fetch");
    },
    env: (name) => (PROVIDER_KEYS.has(name) ? "test-key" : ""),
    timeoutMs: 1_000,
    now: () => NOW_MS,
    log: () => {},
  };
}

/** Finished Premier League match with an ESPN-native event id. */
const FINISHED_EPL: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "401",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2026-03-01T15:00:00Z",
  state: "post",
};

/** Finished second-tier English match — the common non-top-five case. */
const FINISHED_CHAMPIONSHIP: MatchStatsQuery = {
  leagueSlug: "eng.2",
  eventId: "402",
  homeTeam: "Leeds",
  awayTeam: "Ipswich",
  date: "2026-03-01T15:00:00Z",
  state: "post",
};

/** Upcoming Premier League match (future kickoff vs the fixed clock). */
const PREMATCH_EPL: MatchStatsQuery = {
  leagueSlug: "eng.1",
  eventId: "403",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2027-06-10T15:00:00Z",
  state: "pre",
};

/**
 * Pinned expectations. Reviewed rationale for every `false`:
 *   · worldcup2026 — fifa.world slugs only.
 *   · OpenLigaDB   — German league shortcuts only (ger.*).
 *   · GitHubDatasets — historical seasons only (dataset window ends 2024-25)
 *     and never pre-match; custom dataset URLs are deliberately ungranted.
 *   · StatsBomb/Understat — top-five-league whitelists (eng.2 is neither).
 *   · state gates    — Highlightly/StatsBomb/worldcup2026/OpenLigaDB/
 *     GitHubDatasets contribute post-match data only. ESPN and Bzzoiro also
 *     expose causal pre-match form/xG averages; ESPN still requires an
 *     ESPN-native numeric event id.
 */
// Typed loosely over the registered subset: StatSourceName also retains the
// deliberately-deregistered FBref/TheSportsDB names, which have no handler
// and are therefore not part of this matrix.
const EXPECTED: Record<string, Record<string, boolean>> = {
  "finished Premier League (post, ESPN-native id)": {
    "SportScore": true,
    "API-Football": true,
    "Bzzoiro": true,
    "ESPN": true,
    "StatsBomb": true,
    "datafc": true,
    "worldcup2026": false,
    "Understat": true,
    "OpenLigaDB": false,
    "Highlightly": true,
    "StrikerAPI": true,
    "PitchAPI": true,
    "GitHubDatasets": false,
    "Football-Data.org": true,
  },
  "finished Championship (post, non-top-five league)": {
    "SportScore": true,
    "API-Football": true,
    "Bzzoiro": true,
    "ESPN": true,
    "StatsBomb": false,
    "datafc": true,
    "worldcup2026": false,
    "Understat": false,
    "OpenLigaDB": false,
    "Highlightly": true,
    "StrikerAPI": true,
    "PitchAPI": true,
    "GitHubDatasets": false,
    "Football-Data.org": true,
  },
  "upcoming Premier League (pre-match, future kickoff)": {
    "SportScore": true,
    "API-Football": true,
    "Bzzoiro": true,
    "ESPN": true,
    "StatsBomb": false,
    "datafc": true,
    "worldcup2026": false,
    "Understat": true,
    "OpenLigaDB": false,
    "Highlightly": false,
    "StrikerAPI": true,
    "PitchAPI": true,
    "GitHubDatasets": false,
    "Football-Data.org": true,
  },
};

const SCENARIOS: Record<string, MatchStatsQuery> = {
  "finished Premier League (post, ESPN-native id)": FINISHED_EPL,
  "finished Championship (post, non-top-five league)": FINISHED_CHAMPIONSHIP,
  "upcoming Premier League (pre-match, future kickoff)": PREMATCH_EPL,
};

describe("provider eligibility matrix (effective fallback width per fixture class)", () => {
  for (const [scenario, match] of Object.entries(SCENARIOS)) {
    it(`pins every source's gate for: ${scenario}`, () => {
      const actual = {} as Record<StatSourceName, boolean>;
      for (const name of REGISTERED_SOURCES) {
        const handler = SOURCE_HANDLERS[name];
        expect(handler, `registered source ${name} has no handler`).toBeDefined();
        actual[name] = handler!.available(match, gateContext());
      }
      expect(actual).toEqual(EXPECTED[scenario]);
    });
  }

  it("keeps at least three eligible stat providers for a finished non-top-five match", () => {
    // The residual width the settlement chain can actually fall back across
    // for the MOST common fixture class (championship / second division):
    // SportScore + API-Football + ESPN + the keyed opt-ins. Dropping below
    // three means a single provider outage starts stranding markets.
    const eligible = REGISTERED_SOURCES.filter(
      (name) => SOURCE_HANDLERS[name]!.available(FINISHED_CHAMPIONSHIP, gateContext()),
    );
    expect(eligible.length).toBeGreaterThanOrEqual(3);
    for (const evergreen of ["SportScore", "API-Football", "ESPN"] as StatSourceName[]) {
      expect(eligible, `${evergreen} must remain eligible for finished matches`).toContain(evergreen);
    }
  });
});
