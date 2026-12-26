// V6 — Hybrid Market selector.
//
// The outcome is a 50/50 blend of the xG/Poisson inclusive outcome probability
// and a de-vigged bookmaker 1X2 probability. The exact score is then selected
// from the xG grid inside the locked outcome. No legacy tier or Safety Net
// fallback participates in V6.

import {
  DEFAULT_RHO,
  dixonColesGrid,
  type DixonColesCell,
} from "./data/dixonColes";
import {
  impliedProbabilities,
  translateTeamName,
  type MatchOdds,
  type MatchXgResolver,
  type Prediction,
  type V2FixtureInput,
} from "./v4-predictor";

export const V6_MARKET_WEIGHT = 0.5;
export const V6_XG_WEIGHT = 0.5;
export const V6_MAX_GOALS = 10;
export const V6_CATEGORY = "V6: HYBRID MARKET";

export type V6Outcome = "H" | "D" | "A";

export interface V6MarketProbabilities {
  H: number;
  D: number;
  A: number;
}

export type V6MarketInput = MatchOdds | V6MarketProbabilities;
export type V6MarketResolver = (
  index: number,
  home: string,
  away: string,
) => V6MarketInput | null;

export interface V6Pick {
  scoreline: string;
  outcome: V6Outcome;
  exactProbability: number;
  xgOutcomeProbability: number;
  marketProbability: number;
  blendedProbability: number;
  /** Full diagnostic distributions used for the outcome lock and autopsy. */
  xgOutcomeProbabilities: Record<V6Outcome, number>;
  marketOutcomeProbabilities: Record<V6Outcome, number>;
  blendedOutcomeProbabilities: Record<V6Outcome, number>;
  expectedPoints: number;
  homeXg: number;
  awayXg: number;
  rho: number;
}

export interface V6Options {
  rho?: number;
  maxGoals?: number;
}

export class V6InputUnavailableError extends Error {
  readonly reason: "xg" | "market";

  constructor(home: string, away: string, reason: "xg" | "market") {
    super(`${reason === "xg" ? "Pre-match xG" : "Bookmaker 1X2 odds"} unavailable for ${home} vs ${away}; V6 will not substitute another model.`);
    this.name = "V6InputUnavailableError";
    this.reason = reason;
  }
}

function validXg(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function validProbability(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Convert decimal 1X2 odds to normalized probabilities, or validate an
 * already-normalized probability triple. Mixed-book lines are never accepted.
 */
export function v6MarketProbabilities(input: V6MarketInput): V6MarketProbabilities | null {
  if ("home" in input) {
    const odds = input as MatchOdds;
    if (![odds.home, odds.draw, odds.away].every((value) =>
      Number.isFinite(value) && value > 1)) return null;
    const overround = 1 / odds.home + 1 / odds.draw + 1 / odds.away;
    if (!Number.isFinite(overround) || overround <= 1 || overround > 1.30) return null;
    const probabilities = impliedProbabilities(odds);
    if (!probabilities) return null;
    return { H: probabilities[0], D: probabilities[1], A: probabilities[2] };
  }

  const { H, D, A } = input as V6MarketProbabilities;
  if (![H, D, A].every(validProbability)) return null;
  const total = H + D + A;
  if (!Number.isFinite(total) || total <= 0) return null;
  return { H: H / total, D: D / total, A: A / total };
}

function outcomeOf(cell: DixonColesCell): V6Outcome {
  return cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
}

const PROBABILITY_EPSILON = 1e-12;
const OUTCOME_ORDER: readonly V6Outcome[] = ["H", "D", "A"];

function compareDescending(left: number, right: number): number {
  const difference = right - left;
  return Math.abs(difference) <= PROBABILITY_EPSILON ? 0 : difference;
}

function modalCompare(left: DixonColesCell, right: DixonColesCell): number {
  return compareDescending(left.probability, right.probability) ||
    left.homeGoals + left.awayGoals - (right.homeGoals + right.awayGoals) ||
    left.homeGoals - right.homeGoals ||
    left.awayGoals - right.awayGoals;
}

/** Build one V6 pick from pre-match xG and a complete market line. */
export function pickV6Hybrid(
  homeXg: number,
  awayXg: number,
  market: V6MarketInput,
  rho: number = DEFAULT_RHO,
  maxGoals: number = V6_MAX_GOALS,
): V6Pick | null {
  const marketProbabilities = v6MarketProbabilities(market);
  if (!validXg(homeXg) || !validXg(awayXg) || !marketProbabilities ||
      !Number.isFinite(rho) || !Number.isFinite(maxGoals) || maxGoals < 1) return null;
  const grid = dixonColesGrid(homeXg, awayXg, rho, Math.floor(maxGoals));
  if (grid.cells.length === 0) return null;

  const xgOutcome: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
  for (const cell of grid.cells) xgOutcome[outcomeOf(cell)] += cell.probability;
  const blended: Record<V6Outcome, number> = {
    H: V6_XG_WEIGHT * xgOutcome.H + V6_MARKET_WEIGHT * marketProbabilities.H,
    D: V6_XG_WEIGHT * xgOutcome.D + V6_MARKET_WEIGHT * marketProbabilities.D,
    A: V6_XG_WEIGHT * xgOutcome.A + V6_MARKET_WEIGHT * marketProbabilities.A,
  };
  const best = Math.max(...OUTCOME_ORDER.map((outcome) => blended[outcome]));
  const tied = OUTCOME_ORDER.filter((outcome) =>
    Math.abs(blended[outcome] - best) <= PROBABILITY_EPSILON);
  // Exact ties are resolved only by the declared H/D/A order; no legacy tier
  // or Safety Net rule participates in the lock.
  const outcome = tied[0];
  if (!outcome) return null;

  const modal = grid.cells
    .filter((cell) => outcomeOf(cell) === outcome)
    .sort(modalCompare)[0];
  if (!modal) return null;
  return {
    scoreline: `${modal.homeGoals}-${modal.awayGoals}`,
    outcome,
    exactProbability: modal.probability,
    xgOutcomeProbability: xgOutcome[outcome],
    marketProbability: marketProbabilities[outcome],
    blendedProbability: blended[outcome],
    xgOutcomeProbabilities: { ...xgOutcome },
    marketOutcomeProbabilities: { ...marketProbabilities },
    blendedOutcomeProbabilities: { ...blended },
    expectedPoints: 10 * blended[outcome] + 10 * modal.probability,
    homeXg,
    awayXg,
    rho,
  };
}

function fixturePair(fixture: V2FixtureInput): [string, string] {
  return Array.isArray(fixture)
    ? [translateTeamName(fixture[0]), translateTeamName(fixture[1])]
    : [translateTeamName(fixture.home), translateTeamName(fixture.away)];
}

/** Generate V6 predictions with index-aligned xG and market resolvers. */
export function generateV6Predictions(
  fixtures: readonly V2FixtureInput[],
  xg?: MatchXgResolver | null,
  market?: V6MarketResolver | null,
  options: V6Options | number = {},
): Prediction[] {
  const resolvedOptions = typeof options === "number" ? { rho: options } : options;
  const rho = resolvedOptions.rho ?? DEFAULT_RHO;
  const maxGoals = resolvedOptions.maxGoals ?? V6_MAX_GOALS;
  return fixtures.map((fixture, index) => {
    const [home, away] = fixturePair(fixture);
    let pair: readonly [number, number] | null = null;
    let marketInput: V6MarketInput | null = null;
    try {
      pair = xg?.(index, home, away) ?? null;
    } catch {
      pair = null;
    }
    if (!pair || !validXg(pair[0]) || !validXg(pair[1])) {
      throw new V6InputUnavailableError(home, away, "xg");
    }
    try {
      marketInput = market?.(index, home, away) ?? null;
    } catch {
      marketInput = null;
    }
    const pick = marketInput ? pickV6Hybrid(pair[0], pair[1], marketInput, rho, maxGoals) : null;
    if (!pick) throw new V6InputUnavailableError(home, away, "market");
    return {
      Match: `${home} vs ${away}`,
      Category: V6_CATEGORY,
      Prediction: pick.scoreline,
      Target_Pts: 20,
    };
  });
}
