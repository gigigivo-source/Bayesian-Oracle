// Tests for the hard Vault-integrity feed filter: modes A–D drop any
// candidate below `vaultFeedMinGates()` passed integrity gates (default:
// all 4) before the Step-6 hit-rate ordering. A source-less, zero-edge
// Total SOT Under 14.5 never enters the strict result; if that result is empty,
// only an explicitly provisional statistical fallback may return it. A fully
// validated mid-range pick survives with its probability unchanged. Rank E is
// unaffected.

import { afterEach, describe, expect, it } from "vitest";
import {
  selectTopPicks,
  vaultFeedMinGates,
  vaultIntegrityStatus,
} from "./selector";
import type { Market } from "./types";
import type { LambdaSet } from "./lambdas";

const HOME = "Home United";
const AWAY = "Away City";

function market(overrides: Partial<Market> = {}): Market {
  return {
    id: "home-win",
    name: `Match Result: ${HOME} Win`,
    family: "Match Result",
    selection: `${HOME} Win`,
    hitRate: 0.65,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "B",
    confidence: "HIGH",
    disagreementIndex: null,
    rejected: false,
    niche: false,
    ...overrides,
  };
}

function lambdas(): LambdaSet {
  return {
    homeGoals: 2.6, awayGoals: 0.7, // λ-divergence gate passes (max > 2.5, min < 0.8)
    homeCorners: 5, awayCorners: 3,
    homeCards: 2, awayCards: 2,
    homeSot: 4, awaySot: 3.66,
    homeShots: 14, awayShots: 8,
    homeOffsides: 2, awayOffsides: 1,
    homeGoalKicks: 7, awayGoalKicks: 9,
    homeSaves: 2, awaySaves: 5,
    homeThrowIns: 18, awayThrowIns: 16,
    homeFouls: 11, awayFouls: 13,
    aerialTotal: 20, passesTotal: 400,
    interceptionsHome: 8, interceptionsAway: 9,
    dribblingHome: 8, dribblingAway: 5,
    redCardProb: 0.05, penaltyProb: 0.1,
    calibrationNotes: [],
  };
}

/** Directly matched quote (homeML +400 → 20% implied) + shortening movement. */
const favorableContext = {
  odds: { homeML: 400 },
  marketVolatility: {
    dataAvailable: true,
    stable: false,
    direction: "shortening" as const,
    maxMovePctLast6h: 8,
  },
};

function sourceLessSot(): Market {
  return market({
    id: "sot-under-14-5",
    name: "Total SOT O/U 14.5",
    family: "Shots on Target",
    selection: "Under 14.5",
    hitRate: 0.988,
    // no marketOdds: no directly matched bookmaker quote → zero evaluated edge
  });
}

afterEach(() => {
  delete process.env.VAULT_FEED_MIN_GATES;
});

describe("vaultIntegrityStatus (shared pure predicate)", () => {
  it("source-less Total SOT: quote and edge gates fail, modelEdge is null", () => {
    const status = vaultIntegrityStatus(sourceLessSot(), {
      lam: lambdas(),
      homeName: HOME,
      awayName: AWAY,
      context: favorableContext,
    });
    expect(status.hasMatchedQuote).toBe(false);
    expect(status.impliedProbability).toBeNull();
    expect(status.modelEdge).toBeNull();
    expect(status.valueEdge).toBe(false);
    expect(status.passedGates).toBeLessThan(4);
    expect(status.failed).toContain("no directly matched current bookmaker quote");
  });

  it("fully validated pick passes all 4 feed gates", () => {
    const status = vaultIntegrityStatus(market(), {
      lam: lambdas(),
      homeName: HOME,
      awayName: AWAY,
      context: favorableContext,
    });
    expect(status).toMatchObject({
      passedGates: 4,
      totalGates: 4,
      lambdaDivergence: true,
      hasMatchedQuote: true,
      valueEdge: true,
      favorableMovement: true,
    });
    expect(status.failed).toEqual([]);
  });
});

describe("hard Vault-integrity feed filter (modes A–D)", () => {
  it("uses a flagged statistical fallback for the source-less pick in every mode A–D", () => {
    for (const rankingMode of ["A", "B", "C", "D"] as const) {
      const result = selectTopPicks([sourceLessSot()], lambdas(), HOME, AWAY, undefined, {
        rankingMode,
        context: favorableContext,
        confidence: { policy: "flag" },
      });
      expect(result.top1.map((pick) => pick.id), `mode ${rankingMode}`).toEqual(["sot-under-14-5"]);
      expect(result.top10.map((pick) => pick.id), `mode ${rankingMode}`).toEqual(["sot-under-14-5"]);
      expect(result.top10[0]).toMatchObject({
        status: "PROVISIONAL",
        degraded: true,
      });
      expect(result.top10[0].degradationReason).toContain("no directly matched current bookmaker quote");
      expect(result.top10[0].degradationReason).toContain("not Vault-qualified");
      expect(result.lock, `mode ${rankingMode}`).toBeNull();
    }
  });

  it("keeps a fully validated mid-range pick, probability unchanged", () => {
    const result = selectTopPicks([sourceLessSot(), market()], lambdas(), HOME, AWAY, undefined, {
      rankingMode: "B",
      context: favorableContext,
      confidence: { policy: "flag" },
    });
    expect(result.top10.map((p) => p.id)).toEqual(["home-win"]);
    expect(result.top1[0].id).toBe("home-win");
    expect(result.top10[0].hitRate).toBe(0.65);
    expect(result.top10[0].status).toBeUndefined();
    expect(result.top10[0].degraded).toBeUndefined();
  });

  it("keeps Rank D on strict consensus evidence when another candidate needs fallback", () => {
    const result = selectTopPicks([sourceLessSot(), market()], lambdas(), HOME, AWAY, undefined, {
      rankingMode: "D",
      context: favorableContext,
      confidence: { policy: "flag" },
    });

    expect(result.top10.map((pick) => pick.id)).toEqual(["home-win"]);
    expect(result.top10[0].status).toBeUndefined();
    expect(result.top10[0].degraded).toBeUndefined();
  });

  it("retains the strict empty payload when fallback is disabled for a probe", () => {
    const result = selectTopPicks([sourceLessSot()], lambdas(), HOME, AWAY, undefined, {
      rankingMode: "B",
      context: favorableContext,
      confidence: { policy: "flag" },
      allowVaultIntegrityFallback: false,
    });
    expect(result.top1).toEqual([]);
    expect(result.top3).toEqual([]);
    expect(result.top5).toEqual([]);
    expect(result.top10).toEqual([]);
    expect(result.skipped).toContain("Vault integrity gates");
  });

  it("does not use fallback to bypass the calibration floor or verifiability gate", () => {
    const belowFloor = selectTopPicks(
      [{ ...sourceLessSot(), hitRate: 0.4 }],
      lambdas(), HOME, AWAY, undefined,
      { rankingMode: "B", context: favorableContext, confidence: { policy: "flag" } },
    );
    expect(belowFloor.top10).toEqual([]);
    expect(belowFloor.skipped).toContain("fallback calibration floor");

    const unverifiable = selectTopPicks(
      [{
        ...sourceLessSot(),
        name: "Correct Score: 2-1",
        family: "Correct Score",
        selection: "2-1",
      }],
      lambdas(), HOME, AWAY, undefined,
      { rankingMode: "B", context: favorableContext, confidence: { policy: "flag" } },
    );
    expect(unverifiable.top10).toEqual([]);
    expect(unverifiable.skipped).toContain("verifiable");
  });

  it("keeps the legacy env override distinct from provisional fallback", () => {
    expect(vaultFeedMinGates()).toBe(4);
    process.env.VAULT_FEED_MIN_GATES = "0";
    expect(vaultFeedMinGates()).toBe(0);
    const result = selectTopPicks([sourceLessSot()], lambdas(), HOME, AWAY, undefined, {
      rankingMode: "B",
      context: favorableContext,
      confidence: { policy: "flag" },
    });
    expect(result.top1.map((p) => p.id)).toEqual(["sot-under-14-5"]);
    expect(result.top10[0].status).toBeUndefined();
    expect(result.top10[0].degraded).toBeUndefined();
    process.env.VAULT_FEED_MIN_GATES = "not-a-number";
    expect(vaultFeedMinGates()).toBe(4);
  });

  it("Rank E keeps its provisional behaviour for the same source-less pick", () => {
    const result = selectTopPicks([sourceLessSot()], lambdas(), HOME, AWAY, undefined, {
      rankingMode: "E",
      context: favorableContext,
      confidence: { policy: "flag" },
    });
    // E is a protocol shortlist: provisional candidates are still shown,
    // explicitly marked unqualified — the hard filter applies to A–D feeds.
    expect(result.top10.map((p) => p.id)).toEqual(["sot-under-14-5"]);
    expect(result.top10[0].rankEStatus?.qualified).toBe(false);
    expect(result.top10[0].status).toBeUndefined();
    expect(result.top10[0].degraded).toBeUndefined();
  });
});
