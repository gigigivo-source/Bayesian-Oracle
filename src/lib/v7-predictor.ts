// V7 — bounded Draw Rescue on top of the V6 Hybrid Market selector.
//
// V6 remains the 50/50 xG/market selector. V7 adds one explicit intervention:
// when |homeXg - awayXg| is strictly below 0.3, add 0.10 probability points to
// the blended Draw probability and renormalize. A newly rescued Draw uses the
// canonical Safety Net scoreline 1-1; an already-draw V6 pick is left alone.
// Outside that window, every V6 field and prediction is preserved.

import {
  DEFAULT_RHO,
  dixonColesGrid,
} from "./data/dixonColes";
import {
  translateTeamName,
  type MatchXgResolver,
  type Prediction,
  type V2FixtureInput,
} from "./v4-predictor";
import {
  pickV6Hybrid,
  V6_MAX_GOALS,
  type V6MarketInput,
  type V6MarketResolver,
  type V6Options,
  type V6Outcome,
  type V6Pick,
} from "./v6-predictor";

export const V7_DRAW_RESCUE_XG_GAP = 0.3;
export const V7_DRAW_RESCUE_BOOST = 0.10;
export const V7_SAFETY_NET_DRAW = "1-1" as const;
export const V7_MAX_GOALS = V6_MAX_GOALS;
export const V7_CATEGORY = "V7: DRAW RESCUE";
export const V7_SAFETY_NET_CATEGORY = "V7: SAFETY NET DRAW";

export interface V7Pick extends V6Pick {
  /** The outcome selected by V6 before the Draw Rescue intervention. */
  v6Outcome: V6Outcome;
  xgGap: number;
  /** True when the tight-xG boost was applied to the final blend. */
  drawRescueApplied: boolean;
  /** True only when the boost changed V6 H/A into a Draw. */
  drawOutcomeRescued: boolean;
  /** True when the rescued Draw uses the canonical 1-1 exact line. */
  safetyNetDrawApplied: boolean;
}

export interface V7Options extends V6Options {}

export class V7InputUnavailableError extends Error {
  readonly reason: "xg" | "market";

  constructor(home: string, away: string, reason: "xg" | "market") {
    super(`${reason === "xg" ? "Pre-match xG" : "Bookmaker 1X2 odds"} unavailable for ${home} vs ${away}; V7 will not substitute another model.`);
    this.name = "V7InputUnavailableError";
    this.reason = reason;
  }
}

const PROBABILITY_EPSILON = 1e-12;
const OUTCOME_ORDER: readonly V6Outcome[] = ["H", "D", "A"];

function selectOutcome(probabilities: Record<V6Outcome, number>): V6Outcome | null {
  const best = Math.max(...OUTCOME_ORDER.map((outcome) => probabilities[outcome]));
  const tied = OUTCOME_ORDER.filter((outcome) =>
    Math.abs(probabilities[outcome] - best) <= PROBABILITY_EPSILON);
  return tied[0] ?? null;
}

function normalize(probabilities: Record<V6Outcome, number>): Record<V6Outcome, number> | null {
  const total = probabilities.H + probabilities.D + probabilities.A;
  if (!Number.isFinite(total) || total <= 0) return null;
  return {
    H: probabilities.H / total,
    D: probabilities.D / total,
    A: probabilities.A / total,
  };
}

/**
 * Build a V7 pick from the same pre-match inputs as V6.
 *
 * The boost is deliberately bounded rather than a hard "all tight games are
 * draws" rule. This is important because the xG gap measures means, not the
 * inclusive Draw probability. The fallback is applied only to a newly rescued
 * Draw, never to an existing V6 Draw or to a non-tight fixture.
 */
export function pickV7DrawRescue(
  homeXg: number,
  awayXg: number,
  market: V6MarketInput,
  rho: number = DEFAULT_RHO,
  maxGoals: number = V7_MAX_GOALS,
): V7Pick | null {
  const v6 = pickV6Hybrid(homeXg, awayXg, market, rho, maxGoals);
  if (!v6) return null;
  const xgGap = Math.abs(homeXg - awayXg);
  const base: V7Pick = {
    ...v6,
    v6Outcome: v6.outcome,
    xgGap,
    drawRescueApplied: false,
    drawOutcomeRescued: false,
    safetyNetDrawApplied: false,
  };
  // Strictly below the threshold: a gap of exactly 0.3 is not rescued.
  if (!(xgGap < V7_DRAW_RESCUE_XG_GAP)) return base;

  const boosted = normalize({
    H: v6.blendedOutcomeProbabilities.H,
    D: v6.blendedOutcomeProbabilities.D + V7_DRAW_RESCUE_BOOST,
    A: v6.blendedOutcomeProbabilities.A,
  });
  if (!boosted) return null;
  const outcome = selectOutcome(boosted);
  if (!outcome) return null;
  const drawOutcomeRescued = outcome === "D" && v6.outcome !== "D";

  let scoreline = v6.scoreline;
  let exactProbability = v6.exactProbability;
  if (drawOutcomeRescued) {
    const grid = dixonColesGrid(homeXg, awayXg, rho, Math.floor(maxGoals));
    const safetyNet = grid.cells.find((cell) => cell.homeGoals === 1 && cell.awayGoals === 1);
    if (!safetyNet) return null;
    scoreline = V7_SAFETY_NET_DRAW;
    exactProbability = safetyNet.probability;
  }

  return {
    ...v6,
    scoreline,
    outcome,
    exactProbability,
    xgOutcomeProbability: v6.xgOutcomeProbabilities[outcome],
    marketProbability: v6.marketOutcomeProbabilities[outcome],
    blendedProbability: boosted[outcome],
    blendedOutcomeProbabilities: boosted,
    expectedPoints: 10 * boosted[outcome] + 10 * exactProbability,
    v6Outcome: v6.outcome,
    xgGap,
    drawRescueApplied: true,
    drawOutcomeRescued,
    safetyNetDrawApplied: drawOutcomeRescued,
  };
}

function fixturePair(fixture: V2FixtureInput): [string, string] {
  return Array.isArray(fixture)
    ? [translateTeamName(fixture[0]), translateTeamName(fixture[1])]
    : [translateTeamName(fixture.home), translateTeamName(fixture.away)];
}

/** Generate V7 predictions with index-aligned xG and market resolvers. */
export function generateV7Predictions(
  fixtures: readonly V2FixtureInput[],
  xg?: MatchXgResolver | null,
  market?: V6MarketResolver | null,
  options: V7Options | number = {},
): Prediction[] {
  const resolvedOptions = typeof options === "number" ? { rho: options } : options;
  const rho = resolvedOptions.rho ?? DEFAULT_RHO;
  const maxGoals = resolvedOptions.maxGoals ?? V7_MAX_GOALS;
  return fixtures.map((fixture, index) => {
    const [home, away] = fixturePair(fixture);
    let pair: readonly [number, number] | null = null;
    let marketInput: V6MarketInput | null = null;
    try {
      pair = xg?.(index, home, away) ?? null;
    } catch {
      pair = null;
    }
    if (!pair || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[0] < 0 || pair[1] < 0) {
      throw new V7InputUnavailableError(home, away, "xg");
    }
    try {
      marketInput = market?.(index, home, away) ?? null;
    } catch {
      marketInput = null;
    }
    const pick = marketInput ? pickV7DrawRescue(pair[0], pair[1], marketInput, rho, maxGoals) : null;
    if (!pick) throw new V7InputUnavailableError(home, away, "market");
    return {
      Match: `${home} vs ${away}`,
      Category: pick.safetyNetDrawApplied ? V7_SAFETY_NET_CATEGORY : V7_CATEGORY,
      Prediction: pick.scoreline,
      Target_Pts: 20,
    };
  });
}
