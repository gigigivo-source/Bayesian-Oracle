// Experimental Global-EP scoreline selector.
//
// This module is deliberately separate from V4/V5/V6/V7. It starts with the
// same Dixon–Coles grid and 50/50 xG/market outcome blend as V6, but constructs
// a coherent scoreline-level distribution before making a single pick.
//
// For a cell c in outcome o:
//   marketConditional(c) = marketProbability[o] * xgProbability(c) / xgOutcome[o]
//   blendedCell(c)       = 0.5 * xgProbability(c) + 0.5 * marketConditional(c)
//
// Consequently, the blended cells sum to V6's blended outcome probabilities
// (up to floating-point normalization). Every cell is then ranked globally by
//   EP = 10 * P(outcome) + 10 * P(exact cell).
// No outcome lock, Safety Net, Legacy tier, or multi-pick rule participates.

import {
  DEFAULT_RHO,
  dixonColesGrid,
  type DixonColesCell,
} from "./data/dixonColes";
import {
  translateTeamName,
  type MatchXgResolver,
  type Prediction,
  type V2FixtureInput,
} from "./v4-predictor";
import {
  V6_MARKET_WEIGHT,
  V6_MAX_GOALS,
  V6_XG_WEIGHT,
  v6MarketProbabilities,
  type V6MarketInput,
  type V6MarketResolver,
  type V6Options,
  type V6Outcome,
} from "./v6-predictor";

export const GLOBAL_EP_CATEGORY = "GLOBAL EP: COHERENT GRID";
export const GLOBAL_EP_MAX_GOALS = V6_MAX_GOALS;
export const GLOBAL_EP_OUTCOME_POINTS = 10;
export const GLOBAL_EP_EXACT_POINTS = 10;

export type GlobalEpOptions = V6Options;

export interface GlobalEpCell {
  homeGoals: number;
  awayGoals: number;
  outcome: V6Outcome;
  /** Normalized Dixon–Coles xG cell probability before market allocation. */
  xgProbability: number;
  /** Market outcome mass allocated to this cell proportionally within its outcome. */
  marketConditionalProbability: number;
  /** Coherent blended exact-cell probability used by Global-EP. */
  exactProbability: number;
  /** Sum of blended exact-cell probabilities for this cell's outcome. */
  outcomeProbability: number;
  /** 10 * outcomeProbability + 10 * exactProbability. */
  expectedPoints: number;
}

export interface GlobalEpGrid {
  /** All cells, in deterministic global-EP order. */
  cells: GlobalEpCell[];
  xgOutcomeProbabilities: Record<V6Outcome, number>;
  marketOutcomeProbabilities: Record<V6Outcome, number>;
  blendedOutcomeProbabilities: Record<V6Outcome, number>;
}

export interface GlobalEpPick {
  scoreline: string;
  outcome: V6Outcome;
  /** Coherent blended probability of the selected exact cell. */
  exactProbability: number;
  xgExactProbability: number;
  marketConditionalExactProbability: number;
  xgOutcomeProbability: number;
  marketProbability: number;
  blendedProbability: number;
  xgOutcomeProbabilities: Record<V6Outcome, number>;
  marketOutcomeProbabilities: Record<V6Outcome, number>;
  blendedOutcomeProbabilities: Record<V6Outcome, number>;
  expectedPoints: number;
  homeXg: number;
  awayXg: number;
  rho: number;
}

export class GlobalEpInputUnavailableError extends Error {
  readonly reason: "xg" | "market";

  constructor(home: string, away: string, reason: "xg" | "market") {
    super(`${reason === "xg" ? "Pre-match xG" : "Bookmaker 1X2 odds"} unavailable for ${home} vs ${away}; Global-EP will not substitute another model.`);
    this.name = "GlobalEpInputUnavailableError";
    this.reason = reason;
  }
}

const PROBABILITY_EPSILON = 1e-12;
const OUTCOME_ORDER: readonly V6Outcome[] = ["H", "D", "A"];

function validXg(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function outcomeOf(cell: DixonColesCell): V6Outcome {
  return cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
}

function compareDescending(left: number, right: number): number {
  const difference = right - left;
  return Math.abs(difference) <= PROBABILITY_EPSILON ? 0 : difference;
}

/** Deterministic global ordering, matching the existing EP grid convention. */
function compareCells(left: GlobalEpCell, right: GlobalEpCell): number {
  return compareDescending(left.expectedPoints, right.expectedPoints) ||
    left.homeGoals + left.awayGoals - (right.homeGoals + right.awayGoals) ||
    left.homeGoals - right.homeGoals ||
    left.awayGoals - right.awayGoals;
}

/** Return a sorted copy without mutating the coherent grid. */
export function rankGlobalEpCells(cells: readonly GlobalEpCell[]): GlobalEpCell[] {
  return [...cells].sort(compareCells);
}

/**
 * Build the coherent cell distribution and its global-EP ranking.
 *
 * If an xG outcome has zero mass while its market outcome has positive mass,
 * proportional allocation is undefined. That degenerate input returns null;
 * no uniform or outcome-lock fallback is substituted.
 */
export function buildGlobalEpGrid(
  homeXg: number,
  awayXg: number,
  market: V6MarketInput,
  rho: number = DEFAULT_RHO,
  maxGoals: number = GLOBAL_EP_MAX_GOALS,
): GlobalEpGrid | null {
  const marketProbabilities = v6MarketProbabilities(market);
  if (!validXg(homeXg) || !validXg(awayXg) || !marketProbabilities ||
      !Number.isFinite(rho) || !Number.isFinite(maxGoals) || maxGoals < 1) return null;
  const source = dixonColesGrid(homeXg, awayXg, rho, Math.floor(maxGoals));
  if (source.cells.length === 0) return null;

  const xgOutcome: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
  for (const cell of source.cells) xgOutcome[outcomeOf(cell)] += cell.probability;
  if (OUTCOME_ORDER.some((outcome) =>
    !Number.isFinite(xgOutcome[outcome]) || xgOutcome[outcome] < 0)) return null;

  // A positive market outcome with zero xG mass cannot be allocated
  // proportionally. Fail closed rather than silently changing the model.
  for (const outcome of OUTCOME_ORDER) {
    if (xgOutcome[outcome] === 0 && marketProbabilities[outcome] > 0) return null;
  }

  const rawCells: Omit<GlobalEpCell, "outcomeProbability" | "expectedPoints">[] = [];
  for (const cell of source.cells) {
    const outcome = outcomeOf(cell);
    const outcomeMass = xgOutcome[outcome];
    const conditional = outcomeMass > 0 ? cell.probability / outcomeMass : 0;
    const marketConditional = marketProbabilities[outcome] * conditional;
    const raw = V6_XG_WEIGHT * cell.probability + V6_MARKET_WEIGHT * marketConditional;
    if (!Number.isFinite(raw) || raw < 0) return null;
    rawCells.push({
      homeGoals: cell.homeGoals,
      awayGoals: cell.awayGoals,
      outcome,
      xgProbability: cell.probability,
      marketConditionalProbability: marketConditional,
      exactProbability: raw,
    });
  }

  const rawTotal = rawCells.reduce((sum, cell) => sum + cell.exactProbability, 0);
  if (!Number.isFinite(rawTotal) || rawTotal <= 0) return null;
  const blendedOutcome: Record<V6Outcome, number> = { H: 0, D: 0, A: 0 };
  const cells = rawCells.map((cell) => {
    const exactProbability = cell.exactProbability / rawTotal;
    blendedOutcome[cell.outcome] += exactProbability;
    return { ...cell, exactProbability };
  });
  for (const outcome of OUTCOME_ORDER) {
    if (!Number.isFinite(blendedOutcome[outcome])) return null;
  }

  const ranked = rankGlobalEpCells(cells.map((cell) => ({
    ...cell,
    outcomeProbability: blendedOutcome[cell.outcome],
    expectedPoints: GLOBAL_EP_OUTCOME_POINTS * blendedOutcome[cell.outcome] +
      GLOBAL_EP_EXACT_POINTS * cell.exactProbability,
  })));
  return {
    cells: ranked,
    xgOutcomeProbabilities: { ...xgOutcome },
    marketOutcomeProbabilities: { ...marketProbabilities },
    blendedOutcomeProbabilities: blendedOutcome,
  };
}

/** Build one Global-EP pick using the same inputs as V6. */
export function pickGlobalEp(
  homeXg: number,
  awayXg: number,
  market: V6MarketInput,
  rho: number = DEFAULT_RHO,
  maxGoals: number = GLOBAL_EP_MAX_GOALS,
): GlobalEpPick | null {
  const grid = buildGlobalEpGrid(homeXg, awayXg, market, rho, maxGoals);
  const best = grid?.cells[0];
  if (!grid || !best) return null;
  return {
    scoreline: `${best.homeGoals}-${best.awayGoals}`,
    outcome: best.outcome,
    exactProbability: best.exactProbability,
    xgExactProbability: best.xgProbability,
    marketConditionalExactProbability: best.marketConditionalProbability,
    xgOutcomeProbability: grid.xgOutcomeProbabilities[best.outcome],
    marketProbability: grid.marketOutcomeProbabilities[best.outcome],
    blendedProbability: grid.blendedOutcomeProbabilities[best.outcome],
    xgOutcomeProbabilities: { ...grid.xgOutcomeProbabilities },
    marketOutcomeProbabilities: { ...grid.marketOutcomeProbabilities },
    blendedOutcomeProbabilities: { ...grid.blendedOutcomeProbabilities },
    expectedPoints: best.expectedPoints,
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

/** Generate Global-EP predictions with index-aligned xG and market resolvers. */
export function generateGlobalEpPredictions(
  fixtures: readonly V2FixtureInput[],
  xg?: MatchXgResolver | null,
  market?: V6MarketResolver | null,
  options: GlobalEpOptions | number = {},
): Prediction[] {
  const resolvedOptions = typeof options === "number" ? { rho: options } : options;
  const rho = resolvedOptions.rho ?? DEFAULT_RHO;
  const maxGoals = resolvedOptions.maxGoals ?? GLOBAL_EP_MAX_GOALS;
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
      throw new GlobalEpInputUnavailableError(home, away, "xg");
    }
    try {
      marketInput = market?.(index, home, away) ?? null;
    } catch {
      marketInput = null;
    }
    const pick = marketInput ? pickGlobalEp(pair[0], pair[1], marketInput, rho, maxGoals) : null;
    if (!pick) throw new GlobalEpInputUnavailableError(home, away, "market");
    return {
      Match: `${home} vs ${away}`,
      Category: GLOBAL_EP_CATEGORY,
      Prediction: pick.scoreline,
      Target_Pts: 20,
    };
  });
}
