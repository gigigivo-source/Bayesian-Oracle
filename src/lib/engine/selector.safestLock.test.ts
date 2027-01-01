// SAFEST LOCK — robust worst-case Top Pick contract (contract Option A):
//
//   lockScore = g_empirical(min_{λ∈Λ} P_family(selection | λ))
//
// · the ranked Top-10 list stays pure hit-rate (PR #339) — the lock is a
//   separate pick computed from the full eligible pool;
// · Λ is REAL provider-vs-model disagreement only (never synthetic jitter);
// · direction-aware worst case: Over stressed to λ(1−u), Under to λ(1+u);
// · Poisson families take min vs the size-6 negative binomial (tail guard);
// · abstention below LOCK_MIN_WORST_CASE_P on the PRE-CALIBRATION pWorst
//   (g() caps a 1.00 claim at 0.85, so a calibrated ≥0.85 bar is
//   unreachable — the bar sits on pWorst and the card displays g(pWorst)).

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// SAFEST LOCK contract tests: opt out of the hard Vault-integrity feed
// filter (covered in selector.vaultIntegrity.test.ts) so the lock derives
// from the same ranked pools as before.
beforeAll(() => { process.env.VAULT_FEED_MIN_GATES = "0"; });
afterAll(() => { delete process.env.VAULT_FEED_MIN_GATES; });
import {
  selectTop1Lock,
  selectTopPicks,
  lambdaDisplayMap,
  LOCK_MIN_WORST_CASE_P,
} from "./selector";
import { calibrateAgainstBacktest } from "./calibration";
import {
  negBinomOver,
  negBinomUnder,
  betaBinomOver,
  poissonOver,
  poissonUnder,
} from "./stats";
import type { LambdaSet } from "./lambdas";
import type { Market, SafestLock } from "./types";

const HOME = "Alpha FC";
const AWAY = "Beta United";

function lam(): LambdaSet {
  return {
    homeGoals: 1.6,
    awayGoals: 1.2,
    homeCorners: 5.2,
    awayCorners: 4.4,
    homeCards: 1.9,
    awayCards: 1.7,
    homeSot: 5.1,
    awaySot: 4.2,
    homeShots: 13,
    awayShots: 11,
    homeOffsides: 1.5,
    awayOffsides: 1.3,
    homeGoalKicks: 8,
    awayGoalKicks: 7,
    homeSaves: 3,
    awaySaves: 2.5,
    homeThrowIns: 18,
    awayThrowIns: 16,
    homeFouls: 11,
    awayFouls: 10,
    aerialTotal: 22,
    passesTotal: 460,
    interceptionsHome: 8,
    interceptionsAway: 8,
    dribblingHome: 8,
    dribblingAway: 8,
    redCardProb: 0.1,
    penaltyProb: 0.22,
    calibrationNotes: [],
  };
}

const DISPLAY = lambdaDisplayMap(lam());
// Total goals λ = 1.6 + 1.2 = 2.8 (rounded display map).

let seq = 0;
function market(
  name: string,
  selection: string,
  hitRate: number,
  family = "Goals",
  extra: Partial<Market> = {},
): Market {
  seq += 1;
  return {
    id: `lock-${seq}`,
    name,
    family,
    selection,
    hitRate,
    ciLower: Math.max(0, hitRate - 0.05),
    ciUpper: Math.min(1, hitRate + 0.05),
    ciWidth: 0.1,
    grade: "B",
    confidence: "HIGH",
    rejected: false,
    niche: false,
    ...extra,
  } as unknown as Market;
}

function lock(
  markets: Market[],
  top10: Market[] = markets,
  opts?: Parameters<typeof selectTop1Lock>[2],
  display: Record<string, number> = DISPLAY,
): SafestLock | null {
  return selectTop1Lock(markets, display, opts, top10, HOME, AWAY);
}

describe("selectTop1Lock — derivation", () => {
  it("derives buffer, σ, worst-case p and calibrated score from the stored display map", () => {
    const m = market("Total Goals O/U 0.5", "Over 0.5", 0.94);
    const result = lock([m]);
    expect(result).not.toBeNull();
    const l = result!;

    expect(l.market.id).toBe(m.id);
    expect(l.model).toBe("poisson");
    expect(l.unit).toBe("goals");
    expect(l.line).toBe(0.5);
    expect(l.lambda).toBeCloseTo(2.8, 6);
    // Direction-aware buffer: Over side = λ − line (native units).
    expect(l.buffer).toBeCloseTo(2.8 - 0.5, 6);
    // Poisson σ = √λ.
    expect(l.sigma).toBeCloseTo(Math.sqrt(2.8), 6);
    // Point estimate is the as-priced hit rate.
    expect(l.pModel).toBe(0.94);
    // Tail guard binds: min(poisson, size-6 NB) at λ = 2.8.
    const nbP = 1 - Math.pow(6 / (6 + 2.8), 6); // P_NB(X ≥ 1)
    expect(l.pWorst).toBeCloseTo(Math.min(poissonOver(0.5, 2.8), nbP), 6);
    expect(l.pWorst).toBeCloseTo(0.8995, 3);
    // Displayed score = empirical backtest map of the worst case.
    expect(l.calibrated).toBeCloseTo(calibrateAgainstBacktest(l.pWorst), 10);
    expect(l.calibrated).toBeCloseTo(0.7896, 3);
    expect(l.band).toBe(0);
    expect(l.rank).toBe(1);
  });

  it("abstains (null) when every candidate's worst-case probability clears no bar", () => {
    // λ total 2.8 against a 4.5 line — even the point estimate is weak, and
    // the tail guard pulls it far below 0.85.
    const weak = market("Total Goals O/U 4.5", "Over 4.5", 0.99);
    const weakCorners = market("Total Corners O/U 10.5", "Over 10.5", 0.97, "Corners");
    expect(lock([weak, weakCorners])).toBeNull();
    // Empty pool abstains too.
    expect(lock([])).toBeNull();
  });

  it("stresses the λ band directionally: Over down, Under up", () => {
    const over = market("Total Goals O/U 0.5", "Over 0.5", 0.94);
    const band0 = lock([over])!;
    const banded = lock([over], [over], { lambdaUncertainty: { goals: 0.2 } })!;
    expect(banded.band).toBeCloseTo(0.2, 6);
    // Over: worst λ = 2.8 × 0.8 = 2.24 — strictly worse than band 0.
    const overWorst = 1 - Math.pow(6 / (6 + 2.8 * 0.8), 6);
    expect(banded.pWorst).toBeCloseTo(Math.min(poissonOver(0.5, 2.24), overWorst), 6);
    expect(banded.pWorst).toBeLessThan(band0.pWorst);

    // Under (cards): worst λ = λ × 1.2 — the Under side is stressed UP.
    const underDisplay = { ...DISPLAY, "λ Home Cards": 0.5, "λ Away Cards": 0.5 };
    const under = market("Total Cards O/U 3.5", "Under 3.5", 0.97, "Yellow Cards");
    const under0 = lock([under], [under], undefined, underDisplay)!;
    const underBanded = lock([under], [under], { lambdaUncertainty: { cards: 0.2 } }, underDisplay)!;
    expect(under0.pWorst).toBeCloseTo(1 - negBinomOver(3.5, 1.0, 6), 6);
    expect(underBanded.pWorst).toBeCloseTo(1 - negBinomOver(3.5, 1.2, 6), 6);
    expect(underBanded.pWorst).toBeLessThan(under0.pWorst);
    expect(under0.buffer).toBeCloseTo(3.5 - 1.0, 6); // Under buffer = line − λ
    expect(under0.model).toBe("negbinom");
  });

  it("excludes integer-line push mass from Under lock probabilities", () => {
    const under = market("Total Goals O/U 6", "Under 6", 0.99);
    const result = lock([under])!;
    const expected = Math.min(poissonUnder(6, 2.8), negBinomUnder(6, 2.8, 6));

    expect(result).not.toBeNull();
    expect(result.pWorst).toBeCloseTo(expected, 6);
    expect(result.pWorst).toBeLessThan(1 - negBinomOver(6, 2.8, 6));
  });

  it("prices corners with the as-priced Beta-Binomial family model", () => {
    const corners = market("Total Corners O/U 3.5", "Over 3.5", 0.96, "Corners");
    const l = lock([corners])!;
    expect(l.model).toBe("betabinom");
    expect(l.lambda).toBeCloseTo(9.6, 6); // 5.2 + 4.4
    expect(l.sigma).toBeGreaterThan(0);
    // No Poisson/NB guard on the priced family — worst case = band only.
    expect(l.pWorst).toBeCloseTo(betaBinomOver(3.5, 9.6, 20), 6);
    expect(l.pWorst).toBeGreaterThanOrEqual(LOCK_MIN_WORST_CASE_P);
  });

  it("pools the full eligible set, picks argmax worst-case p, and reports the served Top-10 rank", () => {
    const goals = market("Total Goals O/U 0.5", "Over 0.5", 0.94);
    const corners = market("Total Corners O/U 5.5", "Over 5.5", 0.96, "Corners");
    const goalsP = 1 - Math.pow(6 / (6 + 2.8), 6);
    const cornersP = betaBinomOver(5.5, 9.6, 20);
    const expectedWinner = goalsP >= cornersP ? goals : corners;

    // Served Top-10 puts the winner at #3 — divergence data must reflect it.
    const served = [corners === expectedWinner ? goals : corners, market("Total Cards O/U 3.5", "Under 3.5", 0.9, "Yellow Cards"), expectedWinner];
    const l = lock([goals, corners], served)!;
    expect(l.market.id).toBe(expectedWinner.id);
    expect(l.rank).toBe(3);
  });

  it("reports rank null when the lock sits outside the served Top-10", () => {
    const goals = market("Total Goals O/U 0.5", "Over 0.5", 0.94);
    const other = market("Total Corners O/U 5.5", "Over 5.5", 0.96, "Corners");
    const l = lock([goals], [other])!;
    expect(l.market.id).toBe(goals.id);
    expect(l.rank).toBeNull();
  });

  it("excludes non-O/U, unverifiable, rejected and non-derivable markets from the pool", () => {
    const noLine = market("Match Result: Alpha FC Win", "Alpha FC Win", 0.99, "Goals");
    const unverifiable = market("1st Half Goals O/U 0.5", "Over 0.5", 0.99);
    const correctScore = market("Correct Score 2-1", "Exactly 2-1", 0.99, "Correct Score");
    const rejected = market("Total Goals O/U 0.5", "Over 0.5", 0.99, "Goals", { rejected: true });
    // Team shots carry no stored λ in the published display map.
    const teamShots = market(`${HOME} Shots O/U 14.5`, "Over 14.5", 0.99, "Shots Towards Goal");

    expect(lock([noLine, unverifiable, correctScore, rejected, teamShots])).toBeNull();
    // Sanity: the same pool plus one derivable market yields that market.
    const valid = market("Total Goals O/U 0.5", "Over 0.5", 0.94);
    const l = lock([noLine, unverifiable, correctScore, rejected, teamShots, valid])!;
    expect(l.market.id).toBe(valid.id);
  });

  it("keeps the abstention bar pre-calibration (g() caps a 1.00 claim at 0.85)", () => {
    expect(LOCK_MIN_WORST_CASE_P).toBe(0.85);
    expect(calibrateAgainstBacktest(1)).toBe(0.85);
    expect(calibrateAgainstBacktest(0.95)).toBeCloseTo(0.83, 6);
  });
});

describe("selectTopPicks — SAFEST LOCK attachment (contract Option A)", () => {
  function strongPool(): Market[] {
    return [
      market("Total Goals O/U 0.5", "Over 0.5", 0.97),
      market("Total Corners O/U 5.5", "Over 5.5", 0.95, "Corners"),
      market("Total Cards O/U 3.5", "Under 3.5", 0.93, "Yellow Cards"),
      market("Total SOT O/U 5.5", "Over 5.5", 0.91, "Shots on Target"),
      market("Total Shots O/U 18.5", "Over 18.5", 0.89, "Shots Towards Goal"),
      market("Match Result: Draw", "Draw", 0.4, "Goals"),
      market("Total Goals O/U 3.5", "Over 3.5", 0.6, "Goals"),
      market("Total Corners O/U 8.5", "Under 8.5", 0.58, "Corners"),
    ];
  }

  const MODES = ["A", "B", "C", "D"] as const;

  it.each(MODES)("mode %s attaches a lock derived from the full eligible pool", (mode) => {
    const pool = strongPool();
    const res = selectTopPicks(pool, lam(), HOME, AWAY, undefined, {
      rankingMode: mode,
      confidence: { policy: "flag" },
    });
    expect(res.lock).toBeDefined();
    expect(res.lock).not.toBeNull();
    const l = res.lock!;
    // The list stays pure hit-rate — the lock is a separate derivation and
    // must still map back to a real pool member and served rank when present.
    expect(pool.some((m) => m.id === l.market.id)).toBe(true);
    if (l.rank !== null) {
      expect(res.top10[l.rank - 1]?.id).toBe(l.market.id);
    }
    // Abstention contract: a rendered lock always clears the worst-case bar.
    expect(l.pWorst).toBeGreaterThanOrEqual(LOCK_MIN_WORST_CASE_P);
  });

  it("mode E (Vault) never attaches a lock", () => {
    const res = selectTopPicks(strongPool(), lam(), HOME, AWAY, undefined, {
      rankingMode: "E",
      confidence: { policy: "flag" },
    });
    expect(res.lock).toBeUndefined();
  });

  it("never crowns a lock when no O/U market is eligible (unverifiable-only pool)", () => {
    const pool = [market("Correct Score 2-1", "Exactly 2-1", 0.99, "Correct Score")];
    const res = selectTopPicks(pool, lam(), HOME, AWAY, undefined, {
      rankingMode: "B",
      confidence: { policy: "flag" },
    });
    // Nothing derivable → abstention, regardless of what the list contains.
    expect(res.lock).toBeNull();
  });

  it("does not crown a lock when the ranking skips (empty Top-10)", () => {
    const res = selectTopPicks([], lam(), HOME, AWAY, undefined, {
      rankingMode: "B",
      confidence: { policy: "flag" },
    });
    expect(res.top10).toHaveLength(0);
    expect(res.lock).toBeNull();
  });
});
