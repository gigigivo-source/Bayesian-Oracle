// ĞIGI GIVØ — CI parity test for the Market Registry.
//
// Enumerates every market the prediction generator can produce (all 14
// families, across multiple league/team-name fixtures — including adversarial
// names like "Home United" / "Draw FC") and asserts that each one:
//
//   1. resolves through the registry by its stable marketId,
//   2. resolves by name + selection through the matchers (the path every
//      stored capture without an id depends on),
//   3. reaches a REAL outcome (never "pending") when supplied ONLY the
//      inputs its entry declares in `requiredStats` — so an evaluate() that
//      reads an undeclared input, or a fixture that cannot decide the line,
//      fails the build,
//   4. produces the identical outcome via both resolution paths, and
//   5. carries the same family label as the generator stamped on it.
//
// If any market fails here, prediction capture and settlement have drifted —
// the suite must fail before the drift can ship.
//
// The reverse direction is checked too: every registry entry is either a
// generator id (reachable from buildAll) or an explicitly allow-listed
// legacy-name entry — no dead kernel branches.

import { describe, expect, it } from "vitest";
import { MarketEngine } from "./markets";
import type { LambdaSet } from "./lambdas";
import type { LockedMatchObject, Market } from "./types";
import {
  MARKET_REGISTRY,
  resolveMarketDefinition,
  registryIdFromMarketId,
  getMarketDefinition,
  type MarketDefinition,
  type RegistryResult,
  type RegistryStats,
  type SideStats,
} from "./registry";

// ─── Fixtures: leagues × team names ──────────────────────────────────────────

function fixture(homeTeam: string, awayTeam: string): LockedMatchObject {
  return {
    homeTeam,
    awayTeam,
    venue: "Test Stadium",
    venueType: "HOME",
    date: "2026-08-24",
    timeUtc: "15:00 UTC",
    tournamentStage: "League Match",
    refereeName: "Test Referee",
    weatherForecast: "Clear",
    keyInjuryFlags: [],
    dataCompletenessScore: 80,
    fallbackMode: false,
  };
}

const FIXTURES: LockedMatchObject[] = [
  fixture("Manchester United", "Arsenal"),   // eng.1 — long shared prefix
  fixture("Real Madrid", "Barcelona"),       // esp.1
  fixture("Flamengo", "Palmeiras"),          // bra.1
  fixture("Home United", "Draw FC"),         // adversarial literal words
];

function lambdas(): LambdaSet {
  return {
    homeGoals: 1.9, awayGoals: 1.2,
    homeCorners: 5.2, awayCorners: 4.4,
    homeCards: 1.9, awayCards: 1.7,
    homeSot: 5.1, awaySot: 4.2,
    homeShots: 13, awayShots: 11,
    homeOffsides: 1.5, awayOffsides: 1.3,
    homeGoalKicks: 8, awayGoalKicks: 7,
    homeSaves: 3, awaySaves: 2.5,
    homeThrowIns: 18, awayThrowIns: 16,
    homeFouls: 11, awayFouls: 10,
    aerialTotal: 22, passesTotal: 460,
    interceptionsHome: 8, interceptionsAway: 8,
    dribblingHome: 8, dribblingAway: 8,
    redCardProb: 0.1, penaltyProb: 0.22,
    calibrationNotes: [],
  };
}

// ─── Decisive synthetic match ─────────────────────────────────────────────────
//
// Every stat populated with values that decide every line the generator can
// publish (no value sits exactly on a generator line unless a PUSH — which
// still counts as resolved — is intended), the final score 3–1, four real
// goal events (with a second-half goal and no accidental 3-run on the home
// side alone… the either-side run of 3 exists on purpose so the consecutive
// kernels exercise their "happened" branch), and a coherent halftime split.

function decisiveSide(home: boolean): SideStats {
  if (home) {
    return {
      corners: 9, yellowCards: 2, redCards: 1, shots: 15, shotsOnTarget: 6,
      fouls: 12, offsides: 3, saves: 4, throwIns: 18, goalKicks: 6,
      possession: 58, penalties: 1, interceptions: 9, dribbles: 12,
      aerials: 18, halfGoals: 2,
    };
  }
  return {
    corners: 2, yellowCards: 1, redCards: 0, shots: 8, shotsOnTarget: 3,
    fouls: 9, offsides: 1, saves: 2, throwIns: 14, goalKicks: 4,
    possession: 42, penalties: 0, interceptions: 7, dribbles: 8,
    aerials: 13, halfGoals: 1,
  };
}

function decisiveStats(): RegistryStats {
  return { home: decisiveSide(true), away: decisiveSide(false) };
}

function decisiveResult(homeName: string, awayName: string): RegistryResult {
  return {
    homeName,
    awayName,
    homeScore: 3,
    awayScore: 1,
    goals: [
      { team: "home", minute: 10 },
      { team: "away", minute: 30 },
      { team: "home", minute: 40 },
      { team: "home", minute: 55 },
    ],
    halftime: { home: 2, away: 1 },
  };
}

/** Stats containing ONLY the inputs the entry declares — nothing else. */
function statsForDefinition(def: MarketDefinition): RegistryStats {
  const full = decisiveStats();
  const declared = new Set(def.requiredStats.filter((k) => k !== "goalEvents"));
  const strip = (side: SideStats): SideStats => {
    const out: SideStats = { ...side };
    for (const key of Object.keys(out) as Array<keyof SideStats>) {
      if (!declared.has(key)) out[key] = null;
    }
    return out;
  };
  return { home: strip(full.home), away: strip(full.away) };
}

/** Result containing goal events ONLY when the entry declares them. */
function resultForDefinition(def: MarketDefinition, homeName: string, awayName: string): RegistryResult {
  const result = decisiveResult(homeName, awayName);
  if (!def.requiredStats.includes("goalEvents")) delete result.goals;
  return result;
}

/** All generated markets for one fixture. */
function generatedMarkets(match: LockedMatchObject): Market[] {
  return new MarketEngine(match, lambdas()).buildAll();
}

// ─── Registry entry coverage (generator → registry) ──────────────────────────

describe("Market Registry parity — every generated market resolves", () => {
  for (const match of FIXTURES) {
    const label = `${match.homeTeam} vs ${match.awayTeam}`;

    it(`resolves, decides, and agrees for every market: ${label}`, () => {
      const markets = generatedMarkets(match);
      expect(markets.length).toBeGreaterThanOrEqual(280);

      for (const market of markets) {
        const context = `${market.id} "${market.name}" [${market.selection}] (${label})`;

        // 1. Stable-id dispatch — the settlement contract.
        const registryId = registryIdFromMarketId(market.id);
        const byId = getMarketDefinition(registryId);
        expect(byId, `no registry entry for id ${context}`).not.toBeNull();

        // 2. Name+selection dispatch — the stored-capture contract.
        const result = decisiveResult(match.homeTeam, match.awayTeam);
        const byName = resolveMarketDefinition(
          { marketName: market.name, selection: market.selection },
          result,
        );
        expect(byName, `no registry matcher for ${context}`).not.toBeNull();

        // 5. Family labels stay in lock-step with the generator.
        expect(byId!.family, `family drift for ${context}`).toBe(market.family);
        expect(byName!.family, `family drift (name path) for ${context}`).toBe(market.family);

        // 3. With ONLY the declared inputs, the leg reaches a real outcome.
        const defResult = resultForDefinition(byId!, match.homeTeam, match.awayTeam);
        const evaluation = byId!.evaluate(statsForDefinition(byId!), defResult, {
          marketName: market.name,
          selection: market.selection,
          marketId: market.id,
          graceElapsed: false,
        });
        expect(
          evaluation.outcome,
          `unresolvable market ${context} — requiredStats=${JSON.stringify(byId!.requiredStats)}`,
        ).not.toBe("pending");
        expect(["won", "lost", "void"]).toContain(evaluation.outcome);

        // 4. Both resolution paths make the identical decision.
        const nameEvaluation = byName!.evaluate(statsForDefinition(byName!), defResult, {
          marketName: market.name,
          selection: market.selection,
          marketId: market.id,
          graceElapsed: false,
        });
        expect(nameEvaluation, `id/name path disagreement for ${context}`).toEqual(evaluation);
      }
    });
  }
});

// ─── Reverse coverage (registry → generator) ────────────────────────────────

/** Entries whose names are legacy/oracle-only — no generator id today. */
const LEGACY_ONLY_ENTRIES = new Set([
  "DNB",                     // oracle "Draw No Bet" + legacy legs
  "FOUL_TOT",                // legacy "Total Fouls O/U" captures
  "ODD_EVEN",                // legacy odd/even totals
  "CLEAN_SHEET",             // oracle "{team} Clean Sheet"
  "GSEQ_LEGACY",             // legacy "4+ Consecutive…" run lengths
  "LEGACY_SCORE_SELECTION",  // book-style selection-only scoreline legs
]);

describe("Market Registry reverse coverage", () => {
  it("has no duplicate entry ids", () => {
    const ids = MARKET_REGISTRY.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every entry is either reachable from the generator or allow-listed legacy", () => {
    const generatedIds = new Set(
      FIXTURES.flatMap((match) => generatedMarkets(match).map((m) => registryIdFromMarketId(m.id))),
    );
    const dead = MARKET_REGISTRY.filter(
      (d) => !generatedIds.has(d.id) && !LEGACY_ONLY_ENTRIES.has(d.id),
    ).map((d) => d.id);
    expect(dead, `registry entries no generator can produce: ${dead.join(", ")}`).toEqual([]);
  });

  it("every generated id resolves to exactly one entry (id-map integrity)", () => {
    const generatedIds = new Set(
      FIXTURES.flatMap((match) => generatedMarkets(match).map((m) => registryIdFromMarketId(m.id))),
    );
    for (const id of generatedIds) {
      expect(getMarketDefinition(id), `missing entry for generated id ${id}`).not.toBeNull();
    }
  });
});
