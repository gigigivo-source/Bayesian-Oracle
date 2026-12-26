// V5 — xG-grounded Dixon–Coles scores with a 10-point safety net.
//
// This module is deliberately separate from the legacy V2 rule tree and the V4
// global-EV selector. V5 uses source-reported pre-match xG as the Poisson
// lambda/mu inputs. It first selects the outcome with the largest inclusive
// probability (the best possible 10-point safety net), then chooses a scoreline
// inside that outcome. The exact-score threshold is a display/strategy rule,
// not a claim that changing scorelines within one outcome changes P(outcome).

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
  type XgPair,
} from "./v4-predictor";

export const V5_SAFETY_NET_THRESHOLD = 0.15;
export const V5_MAX_GOALS = 10;
export const V5_CATEGORY = "V5: XG SAFETY NET";
export const V5_SAFETY_NET_CATEGORY = "V5: SAFETY NET";

export type V5Outcome = "H" | "D" | "A";

export interface V5Pick {
  scoreline: string;
  outcome: V5Outcome;
  /** Probability of the selected exact scoreline. */
  exactProbability: number;
  /** Inclusive probability of the selected H/D/A outcome. */
  outcomeProbability: number;
  /** Diagnostic expected points under the flat 20/10/0 scoring rule. */
  expectedPoints: number;
  /** Modal scoreline inside the selected outcome, before the fallback. */
  modalScoreline: string;
  modalExactProbability: number;
  /** The highest-probability exact cell anywhere on the match grid. */
  overallModalScoreline: string;
  overallModalExactProbability: number;
  /** True when the overall modal exact cell is below 15%. */
  safetyNetApplied: boolean;
  homeXg: number;
  awayXg: number;
  rho: number;
}

export interface V5Options {
  rho?: number;
  maxGoals?: number;
}

export class V5XgUnavailableError extends Error {
  constructor(home: string, away: string) {
    super(`Pre-match xG unavailable for ${home} vs ${away}; V5 will not substitute the legacy rule tree.`);
    this.name = "V5XgUnavailableError";
  }
}

function outcomeOf(cell: DixonColesCell): V5Outcome {
  return cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
}

function scorelineOf(cell: DixonColesCell): string {
  return `${cell.homeGoals}-${cell.awayGoals}`;
}

const PROBABILITY_EPSILON = 1e-12;

function descendingProbability(left: number, right: number): number {
  const difference = right - left;
  return Math.abs(difference) <= PROBABILITY_EPSILON ? 0 : difference;
}

/** Deterministic modal ordering: probability, fewer goals, then home goals. */
function modalCompare(left: DixonColesCell, right: DixonColesCell): number {
  return descendingProbability(left.probability, right.probability) ||
    left.homeGoals + left.awayGoals - (right.homeGoals + right.awayGoals) ||
    left.homeGoals - right.homeGoals ||
    left.awayGoals - right.awayGoals;
}

function validXg(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Build V5's pick from xG directly.
 *
 * The outcome is selected by inclusive H/D/A probability, never by a hardcoded
 * team tier or an outcome lock. If the highest exact cell on the whole grid is
 * below 15%, the requested canonical safety-net line is used for that outcome:
 * home 1-0, draw 1-1, away 0-1. Otherwise the modal line within the selected
 * outcome is used. All probabilities come from one normalized grid.
 */
export function pickV5SafetyNet(
  homeXg: number,
  awayXg: number,
  rho: number = DEFAULT_RHO,
  maxGoals: number = V5_MAX_GOALS,
): V5Pick | null {
  if (!validXg(homeXg) || !validXg(awayXg) || !Number.isFinite(rho) ||
      !Number.isFinite(maxGoals) || maxGoals < 1) return null;
  const size = Math.floor(maxGoals);
  const grid = dixonColesGrid(homeXg, awayXg, rho, size);
  if (grid.cells.length === 0) return null;

  const outcomeProbability: Record<V5Outcome, number> = { H: 0, D: 0, A: 0 };
  for (const cell of grid.cells) outcomeProbability[outcomeOf(cell)] += cell.probability;

  const modalOverall = [...grid.cells].sort(modalCompare)[0];
  if (!modalOverall) return null;
  const modalByOutcome = {} as Record<V5Outcome, DixonColesCell>;
  for (const outcome of ["H", "D", "A"] as const) {
    const modal = grid.cells
      .filter((cell) => outcomeOf(cell) === outcome)
      .sort(modalCompare)[0];
    if (!modal) return null;
    modalByOutcome[outcome] = modal;
  }

  // Highest inclusive outcome probability maximizes the expected 10-point
  // safety net. Exact probability is only a deterministic tie-breaker.
  const outcomeOrder: readonly V5Outcome[] = ["H", "D", "A"];
  const overallModalOutcome = outcomeOf(modalOverall);
  const bestOutcomeProbability = Math.max(...outcomeOrder.map((item) => outcomeProbability[item]));
  const tiedOutcomes = outcomeOrder.filter((item) =>
    Math.abs(outcomeProbability[item] - bestOutcomeProbability) <= PROBABILITY_EPSILON);
  // A tie is resolved only among outcomes with the same inclusive probability.
  // Prefer the grid's modal outcome when it is tied; otherwise use modal exact
  // probability and finally the fixed H/D/A order. This is transitive and does
  // not let a lower-probability outcome win through a comparator tie-break.
  const outcome = [...tiedOutcomes].sort((left, right) =>
    descendingProbability(modalByOutcome[left].probability, modalByOutcome[right].probability) ||
    Number(right === overallModalOutcome) - Number(left === overallModalOutcome) ||
    outcomeOrder.indexOf(left) - outcomeOrder.indexOf(right),
  )[0];
  if (!outcome) return null;
  const modal = modalByOutcome[outcome];
  const safetyNetApplied = modalOverall.probability < V5_SAFETY_NET_THRESHOLD;
  const canonicalScore: Record<V5Outcome, string> = { H: "1-0", D: "1-1", A: "0-1" };
  const chosen = safetyNetApplied
    ? grid.cells.find((cell) => scorelineOf(cell) === canonicalScore[outcome])
    : modal;
  if (!chosen) return null;

  return {
    scoreline: scorelineOf(chosen),
    outcome,
    exactProbability: chosen.probability,
    outcomeProbability: outcomeProbability[outcome],
    expectedPoints: 10 * outcomeProbability[outcome] + 10 * chosen.probability,
    modalScoreline: scorelineOf(modal),
    modalExactProbability: modal.probability,
    overallModalScoreline: scorelineOf(modalOverall),
    overallModalExactProbability: modalOverall.probability,
    safetyNetApplied,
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

/**
 * Generate V5 predictions with an index-aligned xG resolver.
 *
 * Missing, invalid, or throwing resolver input is an explicit error. In
 * particular, this function never falls back to generateV2Predictions.
 */
export function generateV5Predictions(
  fixtures: readonly V2FixtureInput[],
  xg?: MatchXgResolver | null,
  options: V5Options | number = {},
): Prediction[] {
  const resolvedOptions = typeof options === "number" ? { rho: options } : options;
  const rho = resolvedOptions.rho ?? DEFAULT_RHO;
  const maxGoals = resolvedOptions.maxGoals ?? V5_MAX_GOALS;
  return fixtures.map((fixture, index) => {
    const [home, away] = fixturePair(fixture);
    let pair: XgPair | null = null;
    if (xg) {
      try {
        pair = xg(index, home, away);
      } catch {
        pair = null;
      }
    }
    if (!pair || !validXg(pair[0]) || !validXg(pair[1])) {
      throw new V5XgUnavailableError(home, away);
    }
    const pick = pickV5SafetyNet(pair[0], pair[1], rho, maxGoals);
    if (!pick) throw new V5XgUnavailableError(home, away);
    return {
      Match: `${home} vs ${away}`,
      Category: pick.safetyNetApplied ? V5_SAFETY_NET_CATEGORY : V5_CATEGORY,
      Prediction: pick.scoreline,
      Target_Pts: pick.safetyNetApplied ? 10 : 20,
    };
  });
}
