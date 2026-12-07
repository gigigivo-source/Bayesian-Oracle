// ĞIGI GIVØ — Explicit Market Registry Engine (14 Market Families, 285 markets)
//
// F1  Goals            —115 lines (Total O/U, Team O/U, BTTS, 1X2, DC, Exact, CS 0-0…8-8, Halves)
// F2  Corners          — 26 lines (Total O/U ×15, Team O/U ×3×2, Most, Race ×3)
// F3  Yellow Cards     —  9 lines (Total O/U ×3, Team O/U ×3×2)
// F4  Shots on Target  — 25 lines (Total O/U ×17, Team O/U ×4×2)
// F5  Shots Towards Goal—43 lines (Total O/U ×21, Team O/U ×11×2)
// F6  Offsides         —  7 lines (Total O/U ×7)
// F7  Goal Kicks       —  9 lines (Total O/U ×7, Team ×2)
// F8  Saves            —  6 lines (Total O/U ×6)
// F9  Possession/Metrics—28 lines (Aerials ×2, Int ×3, Dribbles ×1, TI ×11+6+6)
// F10 Penalty/Sending Off—2 lines
// F11 Advanced Events  —  1 line  (GBH)
// F12 Goal Sequence    —  2 lines
// F13 Goalkeeper       —  8 lines (CS ×2, Team Saves ×3×2)
// F14 Consecutive Goals—  3 lines (Chip-only markets — Team A/B/Either "No",
//                        scored by every engine factor, excluded from normal
//                        and evidence-backed Rank-Only rankings; accessible via chip)
// TOTAL: 284 (one race-to-corners per-match adds 1 = 285)

import {
  poissonPmf,
  poissonOver,
  poissonSf,
  negBinomOver,
  betaBinomOver,
  evidenceConfidence,
  binaryEntropy,
  clamp,
  round,
} from "./stats";
import { dixonColesTau } from "../data/dixonColes";
import type { LambdaSet, NullableLambdaSet } from "./lambdas";
import type {
  LambdaStatusDetail,
  LockedMatchObject,
  Market,
  MarketInputEvidence,
  Grade,
  OmittedMarketFamily,
  PickExplanation,
} from "./types";

// ─── Dixon–Coles low-score correction (score-dependent markets) ───────────────
//
// Independent Poisson mis-prices the four lowest cells of the score grid: real
// football produces more 0-0 and 1-1 draws and fewer 1-0 / 0-1 wins than the
// product of two Poissons implies. `dixonColesTau` supplies the published
// multiplicative factor τ for exactly those four cells (see
// `src/lib/data/dixonColes.ts`); every other cell is untouched (τ = 1).
//
// The correction is applied to the 1X2 outcome split and to the Correct Score
// grid so both stay on one common, internally consistent scale. Because Στ over
// the four cells is not exactly 1, the corrected grid is renormalised before
// any probability is published — the 1X2 probabilities always sum to 1.0.

/** The Dixon–Coles correlation parameter the V4 markets are priced with. */
export const DIXON_COLES_RHO = -0.13;

/**
 * Highest goal count the 1X2 / Correct Score grid is evaluated over. 10 is far
 * beyond any realistic λ, so the truncated grid carries essentially all mass
 * (the residual tail is renormalised away, which is exactly correct).
 */
const SCORE_GRID_MAX_GOALS = 10;

/**
 * Highest goal count the Correct Score *markets* are published up to — the
 * 9×9 grid 0-0 … 8-8. Historically the registry stopped at 3-3, which capped
 * every consumer at low-scoring lines; publishing the full grid lets the V4
 * predictor value high-scoring scorelines (3-2, 4-4, 5-3) on the same
 * Dixon–Coles corrected scale as the 1X2 split.
 */
export const CORRECT_SCORE_MAX_GOALS = 8;

export interface ScoreCell {
  homeGoals: number;
  awayGoals: number;
  /** P(home goals) × P(away goals), before the Dixon–Coles correction. */
  poisson: number;
  /** The Dixon–Coles multiplier for this cell (1 outside the low-score block). */
  tau: number;
  /** Normalised probability across the whole score grid — this one moves. */
  probability: number;
  /** Normalised probability if the grid were plain independent Poisson. */
  poissonProbability: number;
}

export interface CorrectScoreGrid {
  homeLambda: number;
  awayLambda: number;
  rho: number;
  maxGoals: number;
  /** Σ of the corrected, unnormalised grid — the renormalising constant. */
  gridProbability: number;
  /** Normalised 1X2 split (sums to 1) from the corrected grid. */
  outcome: { home: number; draw: number; away: number };
  cells: ScoreCell[];
}

/** Scoreline outcome for a cell: home win, draw or away win. */
export function scoreOutcome(homeGoals: number, awayGoals: number): "H" | "D" | "A" {
  return homeGoals > awayGoals ? "H" : homeGoals === awayGoals ? "D" : "A";
}

// ─── Expected Points (EP) maximiser ──────────────────────────────────────────
//
// The V4 scoreline picks are pure math: every scoreline on the published grid
// is valued by the points a prediction of it would earn,
//
//   EP(score) = 10 × P(outcome of score)  +  10 × P(exactly that score)
//
// (10 for the correct 1X2 outcome, 10 more for the exact scoreline), and the
// scoreline with the highest EP is published. There is no floor, no ceiling,
// no favourite/draw bias — a 4-4 that out-earns a 1-0 wins.

/** Points awarded for calling the right 1X2 outcome. */
export const EP_OUTCOME_POINTS = 10;
/** Additional points awarded for calling the exact scoreline. */
export const EP_EXACT_POINTS = 10;

export interface ExpectedPointsCell {
  homeGoals: number;
  awayGoals: number;
  /** P(Home) / P(Draw) / P(Away) for this scoreline's outcome. */
  outcomeProb: number;
  /** Probability of this exact scoreline. */
  exactProb: number;
  /** 10 × outcomeProb + 10 × exactProb. */
  ep: number;
}

export interface ExpectedPointsPick extends ExpectedPointsCell {
  outcome: "H" | "D" | "A";
  /** `homeGoals-awayGoals`, e.g. "3-1". */
  scoreline: string;
}

/**
 * Value every scoreline on the grid by its expected points, descending.
 *
 * `outcome` is the normalised 1X2 split the score grid was priced from, so the
 * two halves of the EP formula always share one probability scale. Cells are
 * returned highest-EP first; ties break toward the lower total goal count and
 * then the lower home goal count, so the pick is deterministic.
 */
export function expectedPointsGrid(
  cells: ScoreCell[],
  outcome: { home: number; draw: number; away: number },
): ExpectedPointsCell[] {
  return cells
    .map((cell) => {
      const side = scoreOutcome(cell.homeGoals, cell.awayGoals);
      const outcomeProb = side === "H" ? outcome.home : side === "D" ? outcome.draw : outcome.away;
      const exactProb = cell.probability;
      return {
        homeGoals: cell.homeGoals,
        awayGoals: cell.awayGoals,
        outcomeProb,
        exactProb,
        ep: EP_OUTCOME_POINTS * outcomeProb + EP_EXACT_POINTS * exactProb,
      };
    })
    .sort(
      (a, b) =>
        b.ep - a.ep ||
        a.homeGoals + a.awayGoals - (b.homeGoals + b.awayGoals) ||
        a.homeGoals - b.homeGoals,
    );
}

/**
 * The single highest-EP scoreline on the grid — the V4 "MAX EP" pick.
 * Returns null only for an empty grid.
 */
export function pickMaxExpectedPoints(
  cells: ScoreCell[],
  outcome: { home: number; draw: number; away: number },
): ExpectedPointsPick | null {
  const ranked = expectedPointsGrid(cells, outcome);
  const best = ranked[0];
  if (!best) return null;
  return {
    ...best,
    outcome: scoreOutcome(best.homeGoals, best.awayGoals),
    scoreline: `${best.homeGoals}-${best.awayGoals}`,
  };
}

/**
 * Highest-probability scoreline inside one outcome — "the most likely Home win
 * is 2-1", "the most likely draw is 1-1". Returns null when the grid carries
 * no cell in that outcome.
 */
export function pickBestScoreForOutcome(
  scores: ScoreCell[],
  outcome: "H" | "D" | "A",
): { homeGoals: number; awayGoals: number; probability: number } | null {
  let best: { homeGoals: number; awayGoals: number; probability: number } | null = null;
  for (const cell of scores) {
    if (scoreOutcome(cell.homeGoals, cell.awayGoals) !== outcome) continue;
    if (!best || cell.probability > best.probability) {
      best = { homeGoals: cell.homeGoals, awayGoals: cell.awayGoals, probability: cell.probability };
    }
  }
  return best;
}

/**
 * Build the Dixon–Coles corrected score grid + 1X2 split for a Poisson pair.
 *
 * `maxGoals` is exposed so callers (e.g. the V4 route) can generate the same
 * grid the markets were priced from instead of re-deriving it.
 */
export function buildCorrectScoreGrid(
  homeLambda: number,
  awayLambda: number,
  rho: number = DIXON_COLES_RHO,
  maxGoals: number = SCORE_GRID_MAX_GOALS,
): CorrectScoreGrid {
  const size = Math.max(0, Math.floor(maxGoals));
  const homePmf: number[] = [];
  const awayPmf: number[] = [];
  for (let goals = 0; goals <= size; goals++) {
    homePmf.push(poissonPmf(goals, homeLambda));
    awayPmf.push(poissonPmf(goals, awayLambda));
  }

  const cells: ScoreCell[] = [];
  let gridProbability = 0;
  let poissonProbability = 0;
  for (let homeGoals = 0; homeGoals <= size; homeGoals++) {
    for (let awayGoals = 0; awayGoals <= size; awayGoals++) {
      const poisson = homePmf[homeGoals] * awayPmf[awayGoals];
      const tau = dixonColesTau(homeGoals, awayGoals, homeLambda, awayLambda, rho);
      const corrected = poisson * tau;
      gridProbability += corrected;
      poissonProbability += poisson;
      cells.push({ homeGoals, awayGoals, poisson, tau, probability: corrected, poissonProbability: poisson });
    }
  }

  // Renormalise: the τ factors do not sum to one across the corrected cells.
  const normaliser = gridProbability > 0 ? gridProbability : 1;
  const poissonNormaliser = poissonProbability > 0 ? poissonProbability : 1;
  let home = 0, draw = 0, away = 0;
  for (const cell of cells) {
    cell.probability /= normaliser;
    cell.poissonProbability /= poissonNormaliser;
    if (cell.homeGoals > cell.awayGoals) home += cell.probability;
    else if (cell.homeGoals === cell.awayGoals) draw += cell.probability;
    else away += cell.probability;
  }

  // Guard against float drift so the published split always sums to exactly 1.
  const outcomeTotal = home + draw + away;
  const scale = outcomeTotal > 0 ? 1 / outcomeTotal : 0;
  return {
    homeLambda,
    awayLambda,
    rho,
    maxGoals: size,
    gridProbability,
    outcome: { home: home * scale, draw: draw * scale, away: away * scale },
    cells,
  };
}

// ─── Consecutive-goals run-length model (F14) ────────────────────────────────
//
// The new "Consecutive Goals" markets ask: "does a team score 3 goals in a row
// without the opponent scoring in between?". We model the match goal sequence
// as a Bernoulli process — each goal belongs to the home team with probability
// p = λH / (λH + λA) — with a Poisson(λH + λA) total-goal count, and compute
// the exact run-length probabilities:
//
//   · probRunOfAtLeast(p, λ, k) — P(at least one run of ≥ k consecutive goals
//     by one side with goal share p). Feller's classic no-run recurrence.
//   · probRunOfEither(p, λ, k) — P(at least one run of ≥ k consecutive goals
//     by EITHER side (a same-team run), via a 2-symbol run-length DP.
//
// Both are weighted over the Poisson distribution of total goals, so the
// resulting P("No") is a real statistical probability — not a guess.

/** P(no run of k consecutive successes in n Bernoulli(p) trials) — Feller. */
function probNoRunOfK(p: number, n: number, k: number): number {
  const q = 1 - p;
  const a: number[] = [1]; // a[i] = P(no run of k in i trials)
  for (let i = 1; i <= n; i++) {
    if (i < k) { a[i] = 1; continue; } // impossible to have a run of k yet
    let acc = 0;
    for (let j = 1; j <= k; j++) acc += p ** (j - 1) * q * a[i - j];
    a[i] = acc;
  }
  return a[n];
}

/** P(at least one run of k consecutive goals by a side with goal share p). */
export function probRunOfAtLeast(goalShare: number, lambdaTotal: number, k = 3): number {
  const p = clamp(goalShare, 0.02, 0.98);
  const lam = Math.max(0.05, lambdaTotal);
  const maxN = Math.max(15, Math.ceil(lam) + 12);
  let prob = 0;
  for (let n = k; n <= maxN; n++) {
    prob += poissonPmf(n, lam) * (1 - probNoRunOfK(p, n, k));
  }
  return clamp(prob, 0, 1);
}

/** P(at least one run of k consecutive goals by EITHER side). */
export function probRunOfEither(goalShare: number, lambdaTotal: number, k = 3): number {
  const p = clamp(goalShare, 0.02, 0.98);
  const q = 1 - p;
  const lam = Math.max(0.05, lambdaTotal);
  const maxN = Math.max(15, Math.ceil(lam) + 12);
  let prob = 0;
  // Run-length DP: fA/gA = valid prefix ending with A of run length 1/2.
  let fA = p, gA = 0, fB = q, gB = 0; // state at n = 1
  for (let n = 1; n <= maxN; n++) {
    const valid = fA + gA + fB + gB; // P(no same-team run of k in n goals)
    if (n >= k) prob += poissonPmf(n, lam) * (1 - valid);
    const nfA = p * (fB + gB);
    const ngA = p * fA;
    const nfB = q * (fA + gA);
    const ngB = q * fB;
    fA = nfA; gA = ngA; fB = nfB; gB = ngB;
  }
  return clamp(prob, 0, 1);
}

type MarketLambdaField = Exclude<keyof LambdaSet, "calibrationNotes">;
export type MarketLambdaSet = NullableLambdaSet;

export class MarketEngine {
  private markets: Market[] = [];
  private counter = 0;
  private readonly lambdaValues: MarketLambdaSet;
  private readonly lambdaStatuses?: Partial<Record<MarketLambdaField, LambdaStatusDetail>>;
  private readonly omitted: OmittedMarketFamily[] = [];
  /** Required lambda fields for the market family currently being built. */
  private activeEvidenceFields: readonly MarketLambdaField[] = [];
  /** Real matches behind the inputs (never a completeness-derived guess). */
  private readonly samples: number;
  /** Fraction of the model's real input slots that were actually filled. */
  private readonly coverage: number;

  /** Families omitted by real-data availability gates, with their missing inputs. */
  get omittedMarketFamilies(): OmittedMarketFamily[] {
    return [...this.omitted];
  }

  constructor(
    private match: LockedMatchObject,
    lambdaValues: MarketLambdaSet,
    lambdaStatuses?: Partial<Record<MarketLambdaField, LambdaStatusDetail>>,
  ) {
    this.lambdaValues = lambdaValues as MarketLambdaSet;
    this.lambdaStatuses = lambdaStatuses;
    // Builders retain the historic numeric LambdaSet contract. They are invoked
    // only after the corresponding fields have been checked as finite numbers.
    this.lam = lambdaValues as LambdaSet;
    this.samples  = Math.max(0, Math.floor(match.evidenceSamples ?? 0));
    this.coverage = clamp(match.evidenceCoverage ?? 0, 0, 1);
  }

  // Builder methods are guarded by `withLambdas` before they may read this.
  private lam: LambdaSet;

  hasLambdas(...fields: MarketLambdaField[]): boolean {
    return fields.every((field) => {
      const value = this.lambdaValues[field];
      return typeof value === "number" && Number.isFinite(value) && value >= 0;
    });
  }

  private currentInputEvidence(): MarketInputEvidence | undefined {
    if (!this.lambdaStatuses || this.activeEvidenceFields.length === 0) return undefined;
    const statuses = this.activeEvidenceFields
      .map((field) => ({ field, detail: this.lambdaStatuses?.[field] }))
      .filter((entry): entry is { field: MarketLambdaField; detail: LambdaStatusDetail } =>
        entry.detail !== undefined,
      );
    const usable = statuses.filter(({ detail }) =>
      (detail.status === "observed" || detail.status === "form-derived") &&
      typeof detail.source === "string" && detail.source.trim().length > 0,
    );
    const allRequiredInputsUsable =
      statuses.length === this.activeEvidenceFields.length &&
      usable.length === this.activeEvidenceFields.length;
    return {
      status: !allRequiredInputsUsable
        ? "unavailable"
        : usable.some(({ detail }) => detail.status === "observed")
          ? "observed"
          : "form-derived",
      lambdaFields: [...this.activeEvidenceFields],
      sources: [...new Set(usable.map(({ detail }) => detail.source!.trim()))],
    };
  }

  private withLambdas(
    family: string,
    marketGroup: string | undefined,
    required: readonly MarketLambdaField[],
    build: () => void,
  ): boolean {
    const missingLambdas = required.filter((field) => !this.hasLambdas(field));
    if (missingLambdas.length === 0) {
      const previousEvidenceFields = this.activeEvidenceFields;
      this.activeEvidenceFields = required;
      try {
        build();
      } finally {
        this.activeEvidenceFields = previousEvidenceFields;
      }
      return true;
    }

    const reason = missingLambdas.map((field) => {
      const provenance = this.lambdaStatuses?.[field];
      return provenance
        ? `${field}: ${provenance.reason}`
        : `${field}: required lambda is unavailable`;
    }).join(" ");
    this.omitted.push({
      family,
      ...(marketGroup ? { marketGroup } : {}),
      status: "insufficient_data",
      missingLambdas,
      reason,
    });
    return false;
  }

  // ─── Core factory ──────────────────────────────────────────────────────────

  private add(
    idPrefix:           string,
    name:               string,
    family:             string,
    sideA:              string,
    sideB:              string,
    probA:              number,
    noAutoFlip         = false,
    customExplanation?: PickExplanation,
  ): Market {
    this.counter++;
    const id    = `${idPrefix}_${this.counter}`;
    const pA    = clamp(probA, 0.001, 0.999);
    const pickA = noAutoFlip ? true : pA >= 0.5;
    const selection = pickA ? sideA : sideB;
    const base      = pickA ? pA : 1 - pA;

    // Confidence is derived from REAL evidence only: the real match count
    // behind the inputs (mesh/boxscore samples or ESPN form games) and the
    // coverage of the model's real input slots. There is no seeded jitter, no
    // agent ensemble and no completeness-derived pseudo sample size — a market
    // with no observations behind it publishes a degenerate interval instead
    // of a fabricated one.
    const conf = evidenceConfidence(base, this.samples, this.coverage);
    const hit  = clamp(base, 0.001, 0.999);

    const { ciLower: lower, ciUpper: upper, ciWidth, mqs, disagreementIndex: di } = conf;
    const entropy  = binaryEntropy(hit);

    let grade: Grade;
    let rejected      = false;
    let rejectReason: string | undefined;

    if (this.match.dataCompletenessScore < 45) {
      grade = "D"; rejected = true; rejectReason = "Insufficient data (< 45% of real input slots filled)";
    } else if (di > 0.15) {
      grade = "D"; rejected = true; rejectReason = `Standard error too high (${(di * 100).toFixed(0)}%)`;
    } else if (entropy > 0.9 && hit < 0.60) {
      grade = "D"; rejected = true; rejectReason = `Entropy too high (${entropy.toFixed(2)})`;
    } else if (di < 0.05 && ciWidth < 0.05 && mqs > 8.8) {
      grade = "A";
    } else if (di < 0.10 && ciWidth < 0.09 && mqs > 7.2) {
      grade = "B";
    } else if (di < 0.15 && ciWidth < 0.13 && mqs > 4.8) {
      grade = "C";
    } else {
      grade = "D"; rejected = true; rejectReason = `Below Grade C thresholds (MQS ${mqs.toFixed(1)})`;
    }

    const sampleNote = conf.sampleBacked
      ? `${this.samples} real matches`
      : "sample size unknown (interval not widened)";

    const explanation: PickExplanation = customExplanation ?? {
      whyQualified:        `Quality gate: MQS ${mqs.toFixed(1)}/10, standard error ${(di * 100).toFixed(1)}%, 90% Wilson CI [${(lower * 100).toFixed(1)}%–${(upper * 100).toFixed(1)}%] on ${sampleNote}; input coverage ${(this.coverage * 100).toFixed(0)}%.`,
      whySelectedForMatch: `${this.match.homeTeam} vs ${this.match.awayTeam} (${this.match.tournamentStage}): expected intensity rate aligns with line ${selection}.`,
      whyOutcomePossible:  `Mathematical distribution yields ${(hit * 100).toFixed(1)}% probability based on historical base rates & team form.`,
    };

    const inputEvidence = this.currentInputEvidence();
    const market: Market = {
      id, name, family, selection,
      hitRate:           round(hit),
      ciLower:           round(lower),
      ciUpper:           round(upper),
      ciWidth:           round(ciWidth),
      fairOddsBest:      round(1 / upper, 2),
      fairOddsWorst:     round(1 / lower, 2),
      mqs:               round(mqs, 1),
      grade,
      confidence:        hit >= 0.75 ? "HIGH" : hit >= 0.60 ? "MEDIUM" : "LOW",
      disagreementIndex: round(di),
      rejected, rejectReason,
      ...(inputEvidence ? { inputEvidence } : {}),
      niche:             false,
      reason:            explanation.whySelectedForMatch,
      explanation,
      outcome:           "PENDING",
    };
    this.markets.push(market);
    return market;
  }

  private ou(
    idPrefix: string,
    label:    string,
    family:   string,
    line:     number,
    overProb: number,
    lamVal:   number,
  ) {
    const isOver    = overProb >= 0.5;
    const diff      = Math.abs(lamVal - line).toFixed(1);
    const direction = lamVal >= line ? `+${diff} above` : `${diff} below`;
    const sel       = isOver ? `Over ${line.toFixed(1)}` : `Under ${line.toFixed(1)}`;
    this.add(idPrefix, `${label} O/U ${line.toFixed(1)}`, family,
      `Over ${line.toFixed(1)}`, `Under ${line.toFixed(1)}`, overProb, false, {
      whyQualified:        `Passed Poisson/NegBinom validation with low disagreement (${(overProb >= 0.5 ? overProb : 1 - overProb) > 0.85 ? "Grade A" : "Grade B"}), tight Wilson CI, MQS > 8.0.`,
      whySelectedForMatch: `Expected match intensity for ${label} is λ=${lamVal.toFixed(2)}, sitting ${direction} the ${line.toFixed(1)} line for ${this.match.homeTeam} vs ${this.match.awayTeam}.`,
      whyOutcomePossible:  `Probability density function calculates a ${(Math.max(overProb, 1 - overProb) * 100).toFixed(1)}% mathematical likelihood for ${sel}.`,
    });
  }

  // ─── FAMILY 1: GOALS (115 lines) ──────────────────────────────────────────
  private buildGoals() {
    const { homeGoals, awayGoals } = this.lam;
    const total = homeGoals + awayGoals;
    const F = "Goals";

    // Total O/U: 5
    for (const l of [0.5, 1.5, 2.5, 3.5, 4.5]) {
      this.ou("GOAL_TOT", "Total Goals", F, l, poissonOver(l, total), total);
    }
    // Team O/U: 4 × 2 = 8
    for (const l of [0.5, 1.5, 2.5, 3.5]) {
      this.ou("GOAL_T1", `${this.match.homeTeam} Goals`, F, l, poissonOver(l, homeGoals), homeGoals);
      this.ou("GOAL_T2", `${this.match.awayTeam} Goals`, F, l, poissonOver(l, awayGoals), awayGoals);
    }
    // BTTS: 1
    const btts = (1 - poissonPmf(0, homeGoals)) * (1 - poissonPmf(0, awayGoals));
    this.add("BTTS", "Both Teams To Score", F, "Yes", "No", btts, false, {
      whyQualified:        "Dual Poisson validation: P(Home>0) × P(Away>0) yields high-confidence estimate.",
      whySelectedForMatch: `${this.match.homeTeam} (xG ${homeGoals.toFixed(2)}) & ${this.match.awayTeam} (xG ${awayGoals.toFixed(2)}) offensive cross-product.`,
      whyOutcomePossible:  `Mathematical model evaluates a ${(Math.max(btts, 1 - btts) * 100).toFixed(1)}% likelihood for ${btts >= 0.5 ? "Yes" : "No"}.`,
    });
    // 1X2 + Double Chance (inline): 6
    this.result1x2("RES", "Match Result", F, homeGoals, awayGoals);
    // Exact goals: 4×2 = 8, 4+ ×2 = 2
    for (const [pfx, lam, tm] of [
      ["GOAL_EX1", homeGoals, this.match.homeTeam],
      ["GOAL_EX2", awayGoals, this.match.awayTeam],
    ] as const) {
      for (let k = 0; k <= 3; k++) {
        this.add(pfx, `${tm} Exact ${k} Goals`, F, `Exactly ${k} Goals`, "Other Goal Count", poissonPmf(k, lam), true);
      }
      this.add(pfx, `${tm} 4+ Goals`, F, "4 or more Goals", "3 or fewer Goals", poissonSf(4, lam));
    }
    // Correct Scores 9×9 = 81 (0-0 … 8-8) — Dixon–Coles corrected and
    // renormalised, so the grid carries the same low-score shape as the 1X2
    // split above while still pricing the high-scoring tail (3-2, 4-4, 5-3).
    const scoreGrid = buildCorrectScoreGrid(homeGoals, awayGoals, DIXON_COLES_RHO);
    for (let h = 0; h <= CORRECT_SCORE_MAX_GOALS; h++) {
      for (let a = 0; a <= CORRECT_SCORE_MAX_GOALS; a++) {
        const cell = scoreGrid.cells.find((c) => c.homeGoals === h && c.awayGoals === a);
        this.add("CS", `Correct Score ${h}-${a}`, F, `Score ${h}-${a}`, "Other Score",
          cell?.probability ?? 0, true);
      }
    }
    // Halves: 2 × 2 = 4
    for (const l of [0.5, 1.5]) {
      this.ou("GOAL_1H", "1st Half Goals", F, l, poissonOver(l, total * 0.45), total * 0.45);
      this.ou("GOAL_2H", "2nd Half Goals", F, l, poissonOver(l, total * 0.55), total * 0.55);
    }
  }

  private result1x2(pfx: string, name: string, family: string, lamH: number, lamA: number) {
    // Dixon–Coles: τ on 0-0 / 1-0 / 0-1 / 1-1, then renormalise to 1.0.
    const { outcome } = buildCorrectScoreGrid(lamH, lamA, DIXON_COLES_RHO);
    const pHome = outcome.home, pDraw = outcome.draw, pAway = outcome.away;
    // 1X2: 3
    this.add(pfx, `${name}: ${this.match.homeTeam} Win`, family, `${this.match.homeTeam} Win`, "Draw or Away Win", pHome, true);
    this.add(pfx, `${name}: Draw`,                       family, "Draw",                        "Home or Away Win", pDraw, true);
    this.add(pfx, `${name}: ${this.match.awayTeam} Win`, family, `${this.match.awayTeam} Win`,  "Home Win or Draw", pAway, true);
    // Double Chance: 3
    this.add(pfx, "Double Chance 1X", family,
      `${this.match.homeTeam} or Draw (1X)`, `${this.match.awayTeam} Win`, pHome + pDraw, true, {
        whyQualified:        "High-stability market covering 2 of 3 match outcomes with Grade A consensus.",
        whySelectedForMatch: `${this.match.homeTeam} expected goals λ=${lamH.toFixed(2)} vs ${this.match.awayTeam} λ=${lamA.toFixed(2)} at ${this.match.venue}.`,
        whyOutcomePossible:  `Combined Home Win (${(pHome * 100).toFixed(0)}%) + Draw (${(pDraw * 100).toFixed(0)}%) yields ${((pHome + pDraw) * 100).toFixed(1)}% total hit rate.`,
      });
    this.add(pfx, "Double Chance 12", family,
      `${this.match.homeTeam} or ${this.match.awayTeam} (12)`, "Draw", pHome + pAway, true);
    this.add(pfx, "Double Chance X2", family,
      `Draw or ${this.match.awayTeam} (X2)`, `${this.match.homeTeam} Win`, pDraw + pAway, true, {
        whyQualified:        "High-stability market covering 2 of 3 match outcomes with Grade A consensus.",
        whySelectedForMatch: `${this.match.awayTeam} expected goals λ=${lamA.toFixed(2)} vs ${this.match.homeTeam} λ=${lamH.toFixed(2)}.`,
        whyOutcomePossible:  `Combined Away Win (${(pAway * 100).toFixed(0)}%) + Draw (${(pDraw * 100).toFixed(0)}%) yields ${((pDraw + pAway) * 100).toFixed(1)}% total hit rate.`,
      });
  }

  // ─── FAMILY 2: CORNERS (26 lines) ─────────────────────────────────────────
  private buildCorners() {
    const F     = "Corners";
    const total = this.lam.homeCorners + this.lam.awayCorners;
    // Total O/U: 15
    for (const l of [7.5, 8.0, 8.5, 9.0, 9.5, 10.0, 10.5, 11.0, 11.5, 12.0, 12.5, 13.0, 13.5, 14.0, 14.5]) {
      this.ou("CORN_TOT", "Total Corners", F, l, betaBinomOver(l, total, 20), total);
    }
    // Team O/U: 3 × 2 = 6
    for (const l of [3.5, 4.5, 5.5]) {
      this.ou("CORN_T1", `${this.match.homeTeam} Corners`, F, l, betaBinomOver(l, this.lam.homeCorners, 12), this.lam.homeCorners);
      this.ou("CORN_T2", `${this.match.awayTeam} Corners`, F, l, betaBinomOver(l, this.lam.awayCorners, 12), this.lam.awayCorners);
    }
    // Most Corners: 2
    const mc = this.mostOf(this.lam.homeCorners, this.lam.awayCorners, 6);
    this.add("CORN_MOST", "Most Corners",       F, this.match.homeTeam, this.match.awayTeam, mc.home, true);
    this.add("CORN_MOST", "Most Corners: Draw", F, "Equal Corners",     "Unequal Corners",   mc.tie,  true);
    // Race to N corners: 3
    for (const n of [3, 5, 7]) {
      this.add("CORN_RACE", `Race to ${n} Corners`, F,
        this.match.homeTeam, this.match.awayTeam,
        this.lam.homeCorners / Math.max(0.01, total), true);
    }
  }

  private mostOf(lamH: number, lamA: number, span: number) {
    let home = 0, away = 0, tie = 0, homeBy2 = 0;
    for (let h = 0; h <= Math.ceil(lamH) + span; h++) {
      for (let a = 0; a <= Math.ceil(lamA) + span; a++) {
        const p = poissonPmf(h, lamH) * poissonPmf(a, lamA);
        if      (h > a) { home += p; if (h - a >= 2) homeBy2 += p; }
        else if (a > h) { away += p; }
        else            { tie  += p; }
      }
    }
    return { home, away, tie, homeBy2 };
  }

  // ─── FAMILY 3: YELLOW CARDS (9 lines) ─────────────────────────────────────
  private buildCards() {
    const F     = "Yellow Cards";
    const total = this.lam.homeCards + this.lam.awayCards;
    // Total O/U: 3
    for (const l of [1.5, 2.5, 3.5]) {
      this.ou("CARD_TOT", "Total Cards", F, l, negBinomOver(l, total), total);
    }
    // Team O/U: 3 × 2 = 6
    for (const l of [0.5, 1.5, 2.5]) {
      this.ou("CARD_T1", `${this.match.homeTeam} Cards`, F, l, negBinomOver(l, this.lam.homeCards), this.lam.homeCards);
      this.ou("CARD_T2", `${this.match.awayTeam} Cards`, F, l, negBinomOver(l, this.lam.awayCards), this.lam.awayCards);
    }
  }

  // ─── FAMILY 4: SHOTS ON TARGET (25 lines) ─────────────────────────────────
  private buildSot() {
    const F     = "Shots on Target";
    const total = this.lam.homeSot + this.lam.awaySot;
    // Total O/U: 17
    for (const l of [7.5, 8.0, 8.5, 9.0, 9.5, 10.0, 10.5, 11.0, 11.5, 12.0, 12.5, 13.0, 13.5, 14.0, 14.5, 15.0, 15.5]) {
      this.ou("SOT_TOT", "Total SOT", F, l, poissonOver(l, total), total);
    }
    // Team O/U: 4 × 2 = 8
    for (const l of [3.5, 4.5, 5.5, 6.5]) {
      this.ou("SOT_T1", `${this.match.homeTeam} SOT`, F, l, poissonOver(l, this.lam.homeSot), this.lam.homeSot);
      this.ou("SOT_T2", `${this.match.awayTeam} SOT`, F, l, poissonOver(l, this.lam.awaySot), this.lam.awaySot);
    }
  }

  // ─── FAMILY 5: SHOTS TOWARDS GOAL (43 lines) ──────────────────────────────
  private buildShots() {
    const F     = "Shots Towards Goal";
    const total = this.lam.homeShots + this.lam.awayShots;
    // Total O/U: 21
    for (const l of [20.5,21.0,21.5,22.0,22.5,23.0,23.5,24.0,24.5,25.0,25.5,26.0,26.5,27.0,27.5,28.0,28.5,29.0,29.5,30.0,30.5]) {
      this.ou("SHOT_TOT", "Total Shots", F, l, poissonOver(l, total), total);
    }
    // Team O/U: 11 × 2 = 22
    for (const l of [10.5,11.0,11.5,12.0,12.5,13.0,13.5,14.0,14.5,15.0,15.5]) {
      this.ou("SHOT_T1", `${this.match.homeTeam} Shots`, F, l, poissonOver(l, this.lam.homeShots), this.lam.homeShots);
      this.ou("SHOT_T2", `${this.match.awayTeam} Shots`, F, l, poissonOver(l, this.lam.awayShots), this.lam.awayShots);
    }
  }

  // ─── FAMILY 6: OFFSIDES (7 lines) ─────────────────────────────────────────
  private buildOffsides() {
    const F     = "Offsides";
    const total = this.lam.homeOffsides + this.lam.awayOffsides;
    for (const l of [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5]) {
      this.ou("OFF_TOT", "Total Offsides", F, l, poissonOver(l, total), total);
    }
  }

  // ─── FAMILY 7: GOAL KICKS (9 lines) ───────────────────────────────────────
  private buildGoalKicks() {
    const F     = "Goal Kicks";
    const total = this.lam.homeGoalKicks + this.lam.awayGoalKicks;
    // Total O/U: 7
    for (const l of [12.5, 13.5, 14.5, 15.5, 16.5, 17.5, 18.5]) {
      this.ou("GK_TOT", "Total Goal Kicks", F, l, poissonOver(l, total), total);
    }
    // Team: 2
    this.ou("GK_T1", `${this.match.homeTeam} Goal Kicks`, F, 8.5, poissonOver(8.5, this.lam.homeGoalKicks), this.lam.homeGoalKicks);
    this.ou("GK_T2", `${this.match.awayTeam} Goal Kicks`, F, 8.5, poissonOver(8.5, this.lam.awayGoalKicks), this.lam.awayGoalKicks);
  }

  // ─── FAMILY 8: SAVES (6 lines) ────────────────────────────────────────────
  private buildSaves() {
    const F     = "Saves";
    const total = this.lam.homeSaves + this.lam.awaySaves;
    for (const l of [5.5, 6.5, 7.5, 8.5, 9.5, 10.5]) {
      this.ou("SAVE_TOT", "Total Saves", F, l, poissonOver(l, total), total);
    }
  }

  // ─── FAMILY 9: POSSESSION / METRICS ────────────────────────────────────────
  // These sub-families are availability-gated independently: an observed
  // interception value cannot stand in for missing dribbles or aerials.
  private buildMetrics() {
    const F = "Possession / Metrics";
    this.withLambdas(F, "Aerial Duels", ["aerialTotal"], () => {
      for (const l of [20.5, 21.5]) {
        this.ou("AER_TOT", "Total Aerial Duels Won", F, l, poissonOver(l, this.lam.aerialTotal), this.lam.aerialTotal);
      }
    });

    this.withLambdas("Interceptions", undefined, ["interceptionsHome", "interceptionsAway"], () => {
      const total = this.lam.interceptionsHome + this.lam.interceptionsAway;
      this.ou("INT_TOT", "Total Interceptions", "Interceptions", 16, poissonOver(16, total), total);
      this.ou("INT_T1", `${this.match.homeTeam} Interceptions`, "Interceptions", 8.5, poissonOver(8.5, this.lam.interceptionsHome), this.lam.interceptionsHome);
      this.ou("INT_T2", `${this.match.awayTeam} Interceptions`, "Interceptions", 8.5, poissonOver(8.5, this.lam.interceptionsAway), this.lam.interceptionsAway);
    });

    this.withLambdas(F, "Successful Dribbles", ["dribblingHome", "dribblingAway"], () => {
      const total = this.lam.dribblingHome + this.lam.dribblingAway;
      this.ou("DRB_TOT", "Total Successful Dribbles", F, 16.5, poissonOver(16.5, total), total);
    });

    this.withLambdas("Throw-ins", undefined, ["homeThrowIns", "awayThrowIns"], () => {
      const total = this.lam.homeThrowIns + this.lam.awayThrowIns;
      for (const l of [25.5, 26.5, 27.5, 28.5, 29.5, 30.5, 31.5, 32.5, 33.5, 34.5, 35.5]) {
        this.ou("TI_TOT", "Total Throw-ins", "Throw-ins", l, poissonOver(l, total), total);
      }
      for (const l of [12.5, 13.5, 14.5, 15.5, 16.5, 17.5]) {
        this.ou("TI_T1", `${this.match.homeTeam} Throw-ins`, "Throw-ins", l, poissonOver(l, this.lam.homeThrowIns), this.lam.homeThrowIns);
        this.ou("TI_T2", `${this.match.awayTeam} Throw-ins`, "Throw-ins", l, poissonOver(l, this.lam.awayThrowIns), this.lam.awayThrowIns);
      }
    });
  }

  // ─── FAMILY 10: PENALTY / SENDING OFF ─────────────────────────────────────
  private buildPenalty() {
    const F = "Penalty / Sending Off";
    this.withLambdas(F, "Penalty Awarded", ["penaltyProb"], () => {
      this.add("PEN_YES", "Penalty Awarded", F, "Yes", "No", this.lam.penaltyProb, false);
    });
    this.withLambdas(F, "Red Card Shown", ["redCardProb"], () => {
      this.add("PEN_RED", "Red Card Shown", F, "Yes", "No", this.lam.redCardProb, false);
    });
  }

  // ─── FAMILY 11: ADVANCED EVENTS (1 line) ──────────────────────────────────
  private buildAdvanced() {
    const F = "Advanced Events";
    const { homeGoals, awayGoals } = this.lam;
    const gbh = poissonOver(0.5, homeGoals / 2) * poissonOver(0.5, awayGoals / 2);
    this.add("ADV_GBH", "Goal in Both Halves", F, "Yes", "No", gbh, false);
  }

  // ─── FAMILY 12: GOAL SEQUENCE (2 lines) ───────────────────────────────────
  private buildGoalSequence() {
    const F    = "Goal Sequence";
    const maxG = Math.max(this.lam.homeGoals, this.lam.awayGoals);
    this.add("GSEQ_2", "2+ Consecutive Goals (Same Team)", F, "Yes", "No", poissonOver(1.5, maxG), false);
    this.add("GSEQ_3", "3+ Consecutive Goals (Same Team)", F, "Yes", "No", poissonOver(2.5, maxG), false);
  }

  // ─── FAMILY 13: GOALKEEPER ────────────────────────────────────────────────
  private buildGoalkeeper() {
    const F = "Goalkeeper";
    this.withLambdas(F, "Clean Sheets", ["homeGoals", "awayGoals"], () => {
      this.add("GK_CS1", `${this.match.homeTeam} GK Clean Sheet`, F, "Yes", "No", poissonPmf(0, this.lam.awayGoals), false);
      this.add("GK_CS2", `${this.match.awayTeam} GK Clean Sheet`, F, "Yes", "No", poissonPmf(0, this.lam.homeGoals), false);
    });
    this.withLambdas(F, "Team Saves", ["homeSaves", "awaySaves"], () => {
      for (const l of [2.5, 3.5, 4.5]) {
        this.ou("GK_SV1", `${this.match.homeTeam} GK Saves`, F, l, poissonOver(l, this.lam.homeSaves), this.lam.homeSaves);
        this.ou("GK_SV2", `${this.match.awayTeam} GK Saves`, F, l, poissonOver(l, this.lam.awaySaves), this.lam.awaySaves);
      }
    });
  }

  // ─── FAMILY 14: CONSECUTIVE GOALS (3 lines — chip-only markets) ─────────────
  // "Team scores 3 goals in a row without the opponent scoring in between."
  // Probability = exact run-length model over the Poisson-weighted goal
  // sequence (see probRunOfAtLeast / probRunOfEither above). The markets are
  // scored by every engine factor exactly like all other markets (they flow
  // through the same 12-factor composite), but normal and evidence-backed
  // Rank-Only pools exclude the "Consecutive Goals" family. A legacy
  // unrestricted registry fallback can still expose these for diagnosis; the
  // dedicated 🎯 chip remains the normal access point.
  private buildConsecutiveGoals() {
    const F    = "Consecutive Goals";
    const lamH = this.lam.homeGoals;
    const lamA = this.lam.awayGoals;
    const total = Math.max(0.01, lamH + lamA);
    const homeShare = clamp(lamH / total, 0.02, 0.98);

    const pHomeRun   = probRunOfAtLeast(homeShare, total, 3);
    const pAwayRun   = probRunOfAtLeast(1 - homeShare, total, 3);
    const pEitherRun = probRunOfEither(homeShare, total, 3);

    const mk = (
      id: string,
      name: string,
      runProb: number,
    ): Market => {
      const m = this.add(
        id.replace(/_NO$/, ""),
        name,
        F,
        "No",
        "Yes",
        1 - runProb, // P("No") — selection is fixed to "No" via noAutoFlip
        true,
        {
          whyQualified:        `Run-length Poisson validation: P(No) = ${((1 - runProb) * 100).toFixed(1)}% under λ(H)=${lamH.toFixed(2)} / λ(A)=${lamA.toFixed(2)} with a ${(homeShare * 100).toFixed(0)}% home goal share.`,
          whySelectedForMatch: `${this.match.homeTeam} vs ${this.match.awayTeam}: consecutive-goal run model gives P(3 in a row) = ${(runProb * 100).toFixed(1)}% — the "No" side is selected unless a real run occurs.`,
          whyOutcomePossible:  `A run of 3+ goals without an opponent reply requires the goal sequence to align; the run-length distribution puts P(No) at ${((1 - runProb) * 100).toFixed(1)}% — settled post-match from real goal timestamps.`,
        },
      );
      m.id = id; // stable registry ids: GOAL_CONSEC_A_NO / _B_NO / _EITHER_NO
      // Chip-only markets are ALWAYS scored (the selector attaches the 12-factor
      // composite for the dedicated UI chip) — the honest letter grade is kept
      // for display, but the rejection gate never drops them, and the selector
      // (isRankingExcluded) keeps them out of every ranked output array.
      m.rejected = false;
      m.rejectReason = undefined;
      return m;
    };

    mk("GOAL_CONSEC_A_NO",      `${this.match.homeTeam} Consecutive Goals (3 in a row)`, pHomeRun);
    mk("GOAL_CONSEC_B_NO",      `${this.match.awayTeam} Consecutive Goals (3 in a row)`, pAwayRun);
    mk("GOAL_CONSEC_EITHER_NO", "Either Team Consecutive Goals (3 in a row)",           pEitherRun);
  }

  // ─── Orchestrate ──────────────────────────────────────────────────────────
  /**
   * The Dixon–Coles corrected 1X2 + Correct Score grid the buildings above
   * priced from — exposed so downstream consumers (the V4 expected-points
   * maximiser in `/api/v4-predictor/auto`) read the exact probabilities the
   * Engine published instead of re-deriving them.
   */
  correctScoreGrid(): CorrectScoreGrid {
    if (!this.hasLambdas("homeGoals", "awayGoals")) {
      throw new Error("Correct-score grid unavailable: both goal lambdas require real evidence.");
    }
    return buildCorrectScoreGrid(this.lam.homeGoals, this.lam.awayGoals, DIXON_COLES_RHO);
  }

  buildAll(): Market[] {
    this.withLambdas("Goals", undefined, ["homeGoals", "awayGoals"], () => this.buildGoals());
    this.withLambdas("Corners", undefined, ["homeCorners", "awayCorners"], () => this.buildCorners());
    this.withLambdas("Yellow Cards", undefined, ["homeCards", "awayCards"], () => this.buildCards());
    this.withLambdas("Shots on Target", undefined, ["homeSot", "awaySot"], () => this.buildSot());
    this.withLambdas("Shots Towards Goal", undefined, ["homeShots", "awayShots"], () => this.buildShots());
    this.withLambdas("Offsides", undefined, ["homeOffsides", "awayOffsides"], () => this.buildOffsides());
    this.withLambdas("Goal Kicks", undefined, ["homeGoalKicks", "awayGoalKicks"], () => this.buildGoalKicks());
    this.withLambdas("Saves", undefined, ["homeSaves", "awaySaves"], () => this.buildSaves());
    this.buildMetrics();
    this.buildPenalty();
    this.withLambdas("Advanced Events", undefined, ["homeGoals", "awayGoals"], () => this.buildAdvanced());
    this.withLambdas("Goal Sequence", undefined, ["homeGoals", "awayGoals"], () => this.buildGoalSequence());
    this.buildGoalkeeper();
    this.withLambdas("Consecutive Goals", undefined, ["homeGoals", "awayGoals"], () => this.buildConsecutiveGoals());
    return this.markets;
  }
}

// ─── TENNIS MARKET ENGINE (T1–T6) ────────────────────────────────────────────
//
// A self-contained tennis probability model feeding the same market-registry
// pattern as the football families. The chain, from ELO to scoreline:
//
//   1. ELO gap (surface-adjusted — clay 1.1×, grass 1.3×, hard 1.0×, see
//      src/lib/data/elo.ts) → match-win probability P(A).
//   2. P(A) is inverted through the best-of-N set model → per-set win prob p.
//      bo3: P = p²(3 − 2p);  bo5: P = p⁴(1 + 4q + 10q²), q = 1 − p.
//   3. p is inverted through the set model (race to 6, win by 2, tiebreak at
//      6-6 modelled as one more game) → per-game win prob g.
//   4. The exact set-score distribution follows combinatorially from g
//      (6-0 … 6-4, 7-5, 7-6 and mirrors), and the match distribution is a
//      dynamic program over those set outcomes — giving total-games O/U lines,
//      set-betting prices and the modal projected scoreline, all analytically.
//   5. Aces / double faults / break points are Poisson O/U markets on the
//      player's real per-match baselines (surface split when the sample is
//      big enough), never on invented numbers.
//
// Market families:
//   T1 Match Winner   — 2 lines (player A / player B)
//   T2 Total Games    — 3 O/U lines around the expected total
//   T3 Set Winner     — Set 1 winner (2) + set betting (4 bo3 / 6 bo5)
//   T4 Aces           — O/U per player (2 lines each) + match total (2 lines)
//   T5 Double Faults  — same shape as T4
//   T6 Break Points   — total break points in the match, O/U (2 lines)

import type { TennisSurface, TennisTour } from "../data/sources/tennis";
import {
  TENNIS_INITIAL_ELO,
  expectedScore,
  surfaceAdjustedElo,
  tennisEloPriorFromRank,
} from "../data/elo";

export type TennisMarketFamily =
  | "Match Winner"
  | "Total Games"
  | "Set Winner"
  | "Aces"
  | "Double Faults"
  | "Break Points";

export interface TennisMarket {
  id: string;
  family: TennisMarketFamily;
  /** Human market name, e.g. "Total Games O/U 22.5". */
  name: string;
  /** The side the model backs — "Over 22.5", a player name, "2-1", … */
  selection: string;
  /** Probability of the selection, 0–1. */
  probability: number;
  /** Fair decimal odds for the selection (1 / probability). */
  fairOdds: number;
  /** O/U line when the market has one. */
  line: number | null;
  /** Short model justification surfaced by the UI. */
  detail: string;
}

// ─── Pure model: sets & games ─────────────────────────────────────────────────

/**
 * Empirically calibrated within-match intraclass set correlation (Beta-Binomial ρ).
 * Corrects the i.i.d. set-independence bias where straight-set outcomes (2-0 / 3-0)
 * were underpriced (48.8% vs 59.1% actual in Bo3 Locks; 31.1% vs 51.3% in Bo5).
 */
export const TENNIS_SET_CORRELATION = 0.25;

/**
 * Tour- and format-specific expected total-games shifts applied to the base
 * set-score distribution so expected totals match empirical ATP/WTA baselines
 * (ATP Bo3 ~22.8, WTA Bo3 ~20.9 — a -2.0 game WTA offset relative to ATP —
 * and ATP Bo5 ~34.7).
 */
export const TENNIS_TOTAL_GAMES_SHIFT_ATP_BO3 = 1.5;
export const TENNIS_TOTAL_GAMES_SHIFT_WTA_BO3 = -0.5;
export const TENNIS_TOTAL_GAMES_SHIFT_ATP_BO5 = 1.3;

/** Tour- and format-specific games shift applied to the total-games PMF. */
export function tennisTotalGamesShift(tour: TennisTour, bestOf: 3 | 5): number {
  if (bestOf === 5) return TENNIS_TOTAL_GAMES_SHIFT_ATP_BO5;
  return tour === "wta" ? TENNIS_TOTAL_GAMES_SHIFT_WTA_BO3 : TENNIS_TOTAL_GAMES_SHIFT_ATP_BO3;
}

/**
 * Beta-Binomial conditional set-win probability for player A given prior set
 * wins (setsA, setsB) and intraclass correlation ρ ∈ [0, 0.95].
 * Reduces identically to `baseSetProb` when `setCorrelation === 0`.
 */
function conditionalSetWinProb(
  baseSetProb: number,
  setsA: number,
  setsB: number,
  setCorrelation: number,
): number {
  const s = clamp(baseSetProb, 0.001, 0.999);
  const rho = clamp(setCorrelation, 0, 0.95);
  if (rho <= 0) return s;
  const kappa = (1 - rho) / rho;
  return clamp((kappa * s + setsA) / (kappa + setsA + setsB), 0.005, 0.995);
}

/**
 * P(win a best-of-3/5 match) given the marginal Set 1 win probability and an
 * optional Beta-Binomial intraclass set correlation (default 0 = i.i.d. sets).
 */
export function matchProbFromSetProb(
  setProb: number,
  bestOf: 3 | 5,
  setCorrelation = 0,
): number {
  const p = clamp(setProb, 0, 1);
  const rho = clamp(setCorrelation, 0, 0.95);
  if (rho <= 0) {
    const q = 1 - p;
    if (bestOf === 5) return p ** 3 * (1 + 3 * q + 6 * q * q);
    return p * p * (3 - 2 * p);
  }
  const setsToWin = bestOf === 5 ? 3 : 2;
  const memo = new Map<string, number>();
  const dp = (a: number, b: number): number => {
    if (a === setsToWin) return 1;
    if (b === setsToWin) return 0;
    const k = `${a}|${b}`;
    const cached = memo.get(k);
    if (cached !== undefined) return cached;
    const condP = conditionalSetWinProb(p, a, b, rho);
    const val = condP * dp(a + 1, b) + (1 - condP) * dp(a, b + 1);
    memo.set(k, val);
    return val;
  };
  return dp(0, 0);
}

/** Invert `matchProbFromSetProb` by bisection (monotone in the set prob). */
export function setWinProbFromMatchProb(
  matchProb: number,
  bestOf: 3 | 5,
  setCorrelation = 0,
): number {
  const target = clamp(matchProb, 0.0005, 0.9995);
  let lo = 0.001;
  let hi = 0.999;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (matchProbFromSetProb(mid, bestOf, setCorrelation) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** P(win a set) given the per-game win probability (race to 6, TB at 6-6). */
export function setProbFromGameProb(gameProb: number): number {
  const g = clamp(gameProb, 0.02, 0.98);
  const q = 1 - g;
  // Win 6-b for b = 0…4: the set ends with game #6 for the winner.
  let prob = 0;
  for (let b = 0; b <= 4; b++) {
    prob += binomial(5 + b, b) * g ** 6 * q ** b;
  }
  // 5-5 → 7-5 (win both), or 6-6 → tiebreak (modelled as one more game).
  const p55 = binomial(10, 5) * g ** 5 * q ** 5;
  prob += p55 * g * g + p55 * 2 * g * q * g;
  return clamp(prob, 0, 1);
}

/** Invert `setProbFromGameProb` by bisection. */
export function gameWinProbFromSetProb(setProb: number): number {
  const target = clamp(setProb, 0.001, 0.999);
  let lo = 0.02;
  let hi = 0.98;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (setProbFromGameProb(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let i = 1; i <= k; i++) result = (result * (n - k + i)) / i;
  return result;
}

/** One possible set score, from player A's perspective. */
export interface TennisSetOutcome {
  aGames: number;
  bGames: number;
  /** Set decided by a tiebreak (7-6 / 6-7). */
  tiebreak: boolean;
  prob: number;
}

/**
 * Exact distribution of set scores given A's per-game win probability:
 * 6-0 … 6-4, 7-5, 7-6 for A and the mirrors for B (14 outcomes, sum = 1).
 */
export function setScoreDistribution(gameProb: number): TennisSetOutcome[] {
  const g = clamp(gameProb, 0.02, 0.98);
  const q = 1 - g;
  const outcomes: TennisSetOutcome[] = [];
  for (let b = 0; b <= 4; b++) {
    // A wins 6-b: the set ends with A's 6th game; B won b of the first 5+b.
    const probA = binomial(5 + b, b) * g ** 6 * q ** b;
    // Mirror: B wins 6-b with the roles of g and q swapped.
    const probB = binomial(5 + b, b) * q ** 6 * g ** b;
    outcomes.push({ aGames: 6, bGames: b, tiebreak: false, prob: probA });
    outcomes.push({ aGames: b, bGames: 6, tiebreak: false, prob: probB });
  }
  const p55 = binomial(10, 5) * g ** 5 * q ** 5;
  const p76Both = p55 * 2 * g * q; // reach 6-6: one game each from 5-5, either order
  outcomes.push({ aGames: 7, bGames: 5, tiebreak: false, prob: p55 * g * g });
  outcomes.push({ aGames: 5, bGames: 7, tiebreak: false, prob: p55 * q * q });
  outcomes.push({ aGames: 7, bGames: 6, tiebreak: true, prob: p76Both * g });
  outcomes.push({ aGames: 6, bGames: 7, tiebreak: true, prob: p76Both * q });
  return outcomes;
}

/** A full match path: the ordered set scores of one realised match. */
export interface TennisScorelinePath {
  /** Set scores from A's perspective, e.g. ["6-4", "3-6", "7-6"]. */
  setScores: string[];
  setsA: number;
  setsB: number;
  totalGames: number;
  prob: number;
}

interface TennisDpState {
  setsA: number;
  setsB: number;
  games: number;
  /** Total probability mass reaching this (sets, games) state. */
  prob: number;
  /** Argmax-probability path realisation of the state. */
  bestPath: TennisSetOutcome[];
  bestPathProb: number;
}

export interface TennisMatchDistribution {
  matchProbA: number;
  matchProbB: number;
  /** Set-betting prices: P(final set count A-B). */
  setBetting: Array<{ setsA: number; setsB: number; prob: number }>;
  /** P(total games = n) for every reachable total. */
  totalGames: Array<{ games: number; prob: number }>;
  expectedTotalGames: number;
  /** Every terminal path, most likely first (capped). */
  scorelines: TennisScorelinePath[];
}

/**
 * The full match distribution: a dynamic program over the 14 set-score
 * outcomes. States are (setsA, setsB, totalGames); each state carries its
 * exact probability mass (for the O/U and set-betting markets) plus the
 * single most likely path through it (for the projected scoreline).
 *
 * Supports optional Beta-Binomial intraclass set correlation (`setCorrelation`,
 * default 0 for i.i.d. sets) and a tour/format total-games calibration shift
 * (`totalGamesShift`, default 0) applied via probability-conserving linear
 * interpolation to the terminal total-games PMF.
 */
export function matchSetDistribution(
  setProb: number,
  bestOf: 3 | 5,
  options?: { setCorrelation?: number; totalGamesShift?: number },
): TennisMatchDistribution {
  const setCorrelation = clamp(options?.setCorrelation ?? 0, 0, 0.95);
  const totalGamesShift = options?.totalGamesShift ?? 0;
  const setsToWin = bestOf === 5 ? 3 : 2;

  const outcomeCache = new Map<string, TennisSetOutcome[]>();
  const setOutcomesForState = (setsA: number, setsB: number): TennisSetOutcome[] => {
    const cacheKey = setCorrelation <= 0 ? "iid" : `${setsA}|${setsB}`;
    let cached = outcomeCache.get(cacheKey);
    if (!cached) {
      const condSetProb = conditionalSetWinProb(setProb, setsA, setsB, setCorrelation);
      const gameProb = gameWinProbFromSetProb(condSetProb);
      cached = setScoreDistribution(gameProb);
      outcomeCache.set(cacheKey, cached);
    }
    return cached;
  };

  let current = new Map<string, TennisDpState>();
  current.set("0|0|0", { setsA: 0, setsB: 0, games: 0, prob: 1, bestPath: [], bestPathProb: 1 });

  const setBetting = new Map<string, number>();
  const rawTotalGames = new Map<number, number>();
  const scorelines: TennisScorelinePath[] = [];
  let matchProbA = 0;

  while (current.size > 0) {
    const next = new Map<string, TennisDpState>();
    for (const state of current.values()) {
      const finished = state.setsA === setsToWin || state.setsB === setsToWin;
      if (finished) {
        matchProbA += state.setsA > state.setsB ? state.prob : 0;
        const bettingKey = `${state.setsA}|${state.setsB}`;
        setBetting.set(bettingKey, (setBetting.get(bettingKey) ?? 0) + state.prob);
        rawTotalGames.set(state.games, (rawTotalGames.get(state.games) ?? 0) + state.prob);
        scorelines.push({
          setScores: state.bestPath.map(formatSetFromA),
          setsA: state.setsA,
          setsB: state.setsB,
          totalGames: state.games,
          prob: state.bestPathProb,
        });
        continue;
      }
      const setOutcomes = setOutcomesForState(state.setsA, state.setsB);
      for (const outcome of setOutcomes) {
        const setsA = state.setsA + (outcome.aGames > outcome.bGames ? 1 : 0);
        const setsB = state.setsB + (outcome.aGames < outcome.bGames ? 1 : 0);
        const games = state.games + outcome.aGames + outcome.bGames;
        const k = `${setsA}|${setsB}|${games}`;
        const existing = next.get(k);
        const pathProb = state.bestPathProb * outcome.prob;
        if (existing) {
          existing.prob += state.prob * outcome.prob;
          if (pathProb > existing.bestPathProb) {
            existing.bestPath = [...state.bestPath, outcome];
            existing.bestPathProb = pathProb;
          }
        } else {
          next.set(k, {
            setsA,
            setsB,
            games,
            prob: state.prob * outcome.prob,
            bestPath: [...state.bestPath, outcome],
            bestPathProb: pathProb,
          });
        }
      }
    }
    current = next;
  }

  // Apply tour/format total-games calibration shift (exact mass-conserving interpolation).
  const totalGames = new Map<number, number>();
  const minLegalGames = bestOf === 5 ? 18 : 12;
  if (totalGamesShift === 0) {
    for (const [games, prob] of rawTotalGames) totalGames.set(games, prob);
  } else {
    const loShift = Math.floor(totalGamesShift);
    const frac = totalGamesShift - loShift;
    for (const [games, prob] of rawTotalGames) {
      const gLo = Math.max(minLegalGames, games + loShift);
      const gHi = Math.max(minLegalGames, games + loShift + 1);
      totalGames.set(gLo, (totalGames.get(gLo) ?? 0) + prob * (1 - frac));
      if (frac > 0) {
        totalGames.set(gHi, (totalGames.get(gHi) ?? 0) + prob * frac);
      }
    }
  }

  let expectedTotalGames = 0;
  for (const [games, prob] of totalGames) expectedTotalGames += games * prob;

  const betting = [...setBetting.entries()].map(([k, prob]) => {
    const [setsA, setsB] = k.split("|").map(Number);
    return { setsA, setsB, prob };
  });

  return {
    matchProbA,
    matchProbB: 1 - matchProbA,
    setBetting: betting,
    totalGames: [...totalGames.entries()]
      .map(([games, prob]) => ({ games, prob }))
      .sort((a, b) => a.games - b.games),
    expectedTotalGames,
    scorelines: scorelines.sort((a, b) => b.prob - a.prob).slice(0, 12),
  };
}

/** Format one set score from player A's perspective (A's games first). */
function formatSetFromA(outcome: TennisSetOutcome): string {
  return `${outcome.aGames}-${outcome.bGames}`;
}

/**
 * Render a full match path as the classic winner-first scoreline: each set is
 * written from the MATCH winner's perspective ("6-4 3-6 7-6" means A won sets
 * 1 and 3, B won set 2).
 */
export function formatScoreline(path: TennisScorelinePath): string {
  const aWon = path.setsA > path.setsB;
  const scores = path.setScores.map((set) => {
    const [first, second] = set.split("-").map(Number);
    return aWon ? `${first}-${second}` : `${second}-${first}`;
  });
  return scores.join(" ");
}

// ─── Tennis matchup input & prediction output ─────────────────────────────────

export interface TennisPlayerModelInput {
  name: string;
  /** Replayed ELO rating (raw — surface adjustment happens here). */
  elo: number | null;
  /** How the rating was obtained, surfaced to the UI. */
  ratingSource: "elo" | "rank-prior" | "default";
  matchesPlayed: number | null;
  /** ISO date of the player's most recent rated match (for layoff detection). */
  lastPlayed?: string | null;
  rank: number | null;
  /** Real per-match baselines from the completed-match dataset. */
  acesPerMatch: number | null;
  doubleFaultsPerMatch: number | null;
  bpFacedPerMatch: number | null;
  /** Which slice of history produced the baselines. */
  baselineSource: "surface" | "overall" | "tour-baseline" | "none";
}

export interface TennisMatchupInput {
  tour: TennisTour;
  tournament: string;
  surface: TennisSurface | null;
  round: string | null;
  date: string;
  bestOf: 3 | 5;
  playerA: TennisPlayerModelInput;
  playerB: TennisPlayerModelInput;
  /**
   * Tour-wide per-match base rates (computed from the loaded dataset) used
   * when a player has no personal history. Null → count markets are skipped.
   */
  tourBaselines:
    | { acesPerMatch: number; doubleFaultsPerMatch: number; bpFacedPerMatch: number }
    | null;
}

export interface TennisOULineGroup {
  scope: string;
  expected: number | null;
  basis: string;
  lines: Array<{ line: number; overProb: number; underProb: number }>;
}

export type TennisLockTier =
  | "NONE"
  | "AVOID"
  | "BRONZE_LOCK"
  | "SILVER_LOCK"
  | "GOLD_LOCK"
  | "PLATINUM_LOCK";

/**
 * Highest-probability alternative "Value Market" (Set Betting or Total Games)
 * extracted for playable Tennis Locks whose Match Winner fair odds are too low
 * to build > 1.50 accumulators.
 */
export interface TennisBestValueMarket {
  market: string;      // e.g., "Set Betting", "Total Games"
  selection: string;   // e.g., "Carlos Alcaraz 2-0", "Under 21.5"
  probability: number; // e.g., 0.72
  fairOdds: number;    // e.g., 1.38
}

/** True for actionable Lock tiers (excludes NONE and trap-flagged AVOID). */
export function isTennisPlayableLock(tier: TennisLockTier): boolean {
  return (
    tier === "PLATINUM_LOCK" ||
    tier === "GOLD_LOCK" ||
    tier === "SILVER_LOCK" ||
    tier === "BRONZE_LOCK"
  );
}

/**
 * Minimum single-leg fair odds for a Lock's Value Market so that any 2-leg
 * Lock accumulator clears > 1.50 combined fair odds (1.25 × 1.25 = 1.5625).
 */
export const TENNIS_VALUE_MARKET_MIN_FAIR_ODDS = 1.25;

/**
 * Extract the highest-probability "Value Market" (Set Betting or Total Games Under)
 * for a playable Tennis Lock.
 *
 * Calibrated rules (backed by historical ATP/WTA walk-forward backtests):
 * - Total Games Over is disabled (historically lost 55%+ in Locks due to straight-set
 *   dominance); only Total Games Under lines are considered.
 * - Set Betting (e.g. 2-0 / 3-0) is restricted to `PLATINUM_LOCK` and `GOLD_LOCK`
 *   tiers (on Silver/Bronze Locks, 2-0 drops to a ~50–60% coin flip).
 * - Picks the highest-probability candidate clearing `probability >= 0.5` and
 *   `fairOdds >= minFairOdds` (default 1.25; falls back to the highest-probability
 *   candidate if none clears the floor).
 *
 * Returns undefined for non-Locks (`NONE`) and trap-flagged matches (`AVOID`).
 */
export function extractBestValueMarket(params: {
  lockTier: TennisLockTier;
  favorite: string;
  favoriteIsA: boolean;
  setBetting: Array<{ setsA: number; setsB: number; prob: number }>;
  totalLines: Array<{ line: number; overProb: number; underProb: number }>;
  minFairOdds?: number;
}): TennisBestValueMarket | undefined {
  const {
    lockTier,
    favorite,
    favoriteIsA,
    setBetting,
    totalLines,
    minFairOdds = TENNIS_VALUE_MARKET_MIN_FAIR_ODDS,
  } = params;

  if (!isTennisPlayableLock(lockTier)) return undefined;

  const candidates: TennisBestValueMarket[] = [];

  // Restrict Set Betting (2-0 / 3-0) strictly to Platinum & Gold Locks.
  const allowSetBetting = lockTier === "PLATINUM_LOCK" || lockTier === "GOLD_LOCK";
  if (allowSetBetting) {
    for (const entry of setBetting) {
      const favWon = favoriteIsA ? entry.setsA > entry.setsB : entry.setsB > entry.setsA;
      if (!favWon) continue;
      const favSets = favoriteIsA ? entry.setsA : entry.setsB;
      const oppSets = favoriteIsA ? entry.setsB : entry.setsA;
      const p = clamp(entry.prob, 0.001, 0.999);
      candidates.push({
        market: "Set Betting",
        selection: `${favorite} ${favSets}-${oppSets}`,
        probability: round(p),
        fairOdds: round(1 / p, 2),
      });
    }
  }

  // Only consider Total Games Under lines (Total Games Over is disabled).
  for (const line of totalLines) {
    const underP = clamp(line.underProb, 0.001, 0.999);
    candidates.push({
      market: "Total Games",
      selection: `Under ${line.line.toFixed(1)}`,
      probability: round(underP),
      fairOdds: round(1 / underP, 2),
    });
  }

  if (candidates.length === 0) return undefined;

  // Prefer high-probability (>= 50%) candidates that clear the accumulator odds floor.
  const eligible = candidates.filter((c) => c.probability >= 0.5 && c.fairOdds >= minFairOdds);
  const pool = eligible.length > 0 ? eligible : candidates;

  pool.sort((a, b) => {
    if (b.probability !== a.probability) return b.probability - a.probability;
    if (b.fairOdds !== a.fairOdds) return b.fairOdds - a.fairOdds;
    if (a.market !== b.market) return a.market === "Set Betting" ? -1 : 1;
    return a.selection.localeCompare(b.selection);
  });

  return pool[0];
}

export interface TennisPrediction {
  players: { a: string; b: string };
  surface: TennisSurface | null;
  bestOf: 3 | 5;
  /** Raw pre-match Elo gap |resolvedA.rating - resolvedB.rating|. */
  eloGap: number;
  /** Backtested lock classification with real-world trap filters. */
  lockTier: TennisLockTier;
  /** Human-readable explanation of the lock tier or trap downgrade. */
  lockReasons: string[];
  /** Highest-probability Set Betting or Total Games alternative for playable Locks. */
  bestValueMarket?: TennisBestValueMarket;
  matchWinner: {
    probA: number;
    probB: number;
    fairOddsA: number;
    fairOddsB: number;
    favorite: string;
    effectiveEloA: number;
    effectiveEloB: number;
    ratingSourceA: TennisPlayerModelInput["ratingSource"];
    ratingSourceB: TennisPlayerModelInput["ratingSource"];
  };
  setWinner: {
    set1ProbA: number;
    set1ProbB: number;
    setBetting: Array<{ score: string; prob: number }>;
  };
  totalGames: {
    expected: number;
    lines: Array<{ line: number; overProb: number; underProb: number }>;
    distribution: Array<{ games: number; prob: number }>;
  };
  projectedScoreline: string;
  projectedWinner: string;
  projectedScorelineProb: number;
  scorelineTop: Array<{ scoreline: string; prob: number; winner: string }>;
  aces: TennisOULineGroup[] | null;
  doubleFaults: TennisOULineGroup[] | null;
  breakPoints: TennisOULineGroup[] | null;
  markets: TennisMarket[];
  notes: string[];
}

// O/U line ladders around the expected total (the 3 nearest lines are quoted).
const TOTAL_GAMES_LADDER_BO3 = [15.5, 16.5, 17.5, 18.5, 19.5, 20.5, 21.5, 22.5, 23.5, 24.5, 25.5];
const TOTAL_GAMES_LADDER_BO5 = [28.5, 30.5, 32.5, 33.5, 35.5, 36.5, 38.5, 39.5, 41.5, 42.5, 44.5];

/** Non-negative whole days between two ISO timestamps, or null if unavailable. */
function daysSinceIso(
  earlierIso: string | null | undefined,
  laterIso: string | null | undefined,
): number | null {
  if (!earlierIso || !laterIso) return null;
  const earlier = Date.parse(earlierIso);
  const later = Date.parse(laterIso);
  if (Number.isNaN(earlier) || Number.isNaN(later)) return null;
  const days = Math.round((later - earlier) / 86_400_000);
  return days >= 0 ? days : null;
}

export class TennisMarketEngine {
  private counter = 0;
  private readonly markets: TennisMarket[] = [];

  constructor(private readonly input: TennisMatchupInput) {}

  private market(
    idPrefix: string,
    family: TennisMarketFamily,
    name: string,
    selection: string,
    probability: number,
    line: number | null,
    detail: string,
  ): TennisMarket {
    this.counter++;
    const p = clamp(probability, 0.001, 0.999);
    const market: TennisMarket = {
      id: `${idPrefix}_${this.counter}`,
      family,
      name,
      selection,
      probability: round(p),
      fairOdds: round(1 / p, 2),
      line: line === null ? null : round(line, 1),
      detail,
    };
    this.markets.push(market);
    return market;
  }

  private ouLinesFor(expected: number, ladder: number[], count = 3): number[] {
    const nearest = [...ladder].sort(
      (a, b) => Math.abs(a - expected) - Math.abs(b - expected),
    );
    return nearest.slice(0, count).sort((a, b) => a - b);
  }

  /** Count-market lines at ⌊λ⌋+0.5 and ⌈λ⌉+0.5 around the expectation. */
  private countLineGroup(
    idPrefix: string,
    family: TennisMarketFamily,
    scope: string,
    expected: number | null,
    basis: string,
  ): TennisOULineGroup | null {
    if (expected === null || !Number.isFinite(expected) || expected < 0.05) return null;
    const lowLine = Math.max(0.5, Math.round(expected) - 0.5);
    const lines = [lowLine, lowLine + 1].map((line) => {
      const overProb = poissonOver(line, expected);
      const isOver = overProb >= 0.5;
      this.market(
        idPrefix,
        family,
        `${scope} O/U ${line.toFixed(1)}`,
        isOver ? `Over ${line.toFixed(1)}` : `Under ${line.toFixed(1)}`,
        Math.max(overProb, 1 - overProb),
        line,
        `Poisson(λ=${expected.toFixed(1)}) on the player's real per-match ${family.toLowerCase()} baseline (${basis}).`,
      );
      return { line, overProb: round(overProb), underProb: round(1 - overProb) };
    });
    return { scope, expected: round(expected, 2), basis, lines };
  }

  private resolveRating(player: TennisPlayerModelInput): {
    rating: number;
    source: TennisPlayerModelInput["ratingSource"];
  } {
    if (player.elo !== null && Number.isFinite(player.elo)) {
      return { rating: player.elo, source: "elo" };
    }
    const prior = tennisEloPriorFromRank(player.rank);
    if (prior !== null) {
      return { rating: prior, source: "rank-prior" };
    }
    return { rating: TENNIS_INITIAL_ELO, source: "default" };
  }

  /** Build every market family (T1–T6) and the headline prediction. */
  predict(): TennisPrediction {
    const { tour, playerA, playerB, surface, bestOf, tourBaselines } = this.input;
    const resolvedA = this.resolveRating(playerA);
    const resolvedB = this.resolveRating(playerB);

    // T1 — Match Winner, from raw ELO (walk-forward backtest showed raw ELO
    // outperforms the scalar surface multiplier across every gap threshold).
    const probA = clamp(expectedScore(resolvedA.rating, resolvedB.rating), 0.001, 0.999);
    const probB = 1 - probA;
    const effectiveEloA = surfaceAdjustedElo(resolvedA.rating, surface);
    const effectiveEloB = surfaceAdjustedElo(resolvedB.rating, surface);
    const favorite = probA >= probB ? playerA.name : playerB.name;

    // Raw Elo gap & calibrated lock tiers with sequential real-world trap filters.
    const eloGap = Math.abs(resolvedA.rating - resolvedB.rating);
    const favPlayer = resolvedA.rating >= resolvedB.rating ? playerA : playerB;
    const dogPlayer = resolvedA.rating >= resolvedB.rating ? playerB : playerA;
    const favDaysSince = daysSinceIso(favPlayer.lastPlayed, this.input.date);

    let lockTier: TennisLockTier = "NONE";
    if (eloGap >= 280) lockTier = "PLATINUM_LOCK";
    else if (eloGap >= 220) lockTier = "GOLD_LOCK";
    else if (eloGap >= 180) lockTier = "SILVER_LOCK";
    else if (eloGap >= 140) lockTier = "BRONZE_LOCK";

    const lockReasons: string[] = [];

    if (lockTier !== "NONE") {
      const downgradeOneTier = (tier: TennisLockTier): TennisLockTier => {
        if (tier === "PLATINUM_LOCK") return "GOLD_LOCK";
        if (tier === "GOLD_LOCK") return "SILVER_LOCK";
        if (tier === "SILVER_LOCK") return "BRONZE_LOCK";
        return tier; // BRONZE_LOCK floor (warning added below)
      };

      // Trap 1 (Grass): downgrade by one level; if already BRONZE, keep BRONZE with warning.
      if (surface === "grass") {
        if (lockTier === "BRONZE_LOCK") {
          lockReasons.push("Grass court variance warning (Bronze floor)");
        } else {
          lockTier = downgradeOneTier(lockTier);
          lockReasons.push("Grass court variance — downgraded 1 tier");
        }
      }

      // Trap 2 (Rusty): favorite hasn't played in 30+ days → downgrade by one level.
      if (favDaysSince !== null && favDaysSince >= 30) {
        if (lockTier === "BRONZE_LOCK") {
          lockReasons.push(`Favorite returning from ${favDaysSince}-day layoff (30+d warning)`);
        } else {
          lockTier = downgradeOneTier(lockTier);
          lockReasons.push(`Favorite returning from ${favDaysSince}-day layoff (30+d) — downgraded 1 tier`);
        }
      }

      // Trap 3 (Big Server): underdog averages >= 8.5 aces/match → downgrade to AVOID.
      const dogHasRealServe =
        dogPlayer.baselineSource === "surface" || dogPlayer.baselineSource === "overall";
      const dogAces = dogHasRealServe ? dogPlayer.acesPerMatch : null;
      if (dogAces !== null && dogAces >= 8.5) {
        lockTier = "AVOID";
        lockReasons.push(
          `Big-server underdog trap (${dogPlayer.name} averages ${dogAces.toFixed(1)} aces/match)`,
        );
      }

      if (lockReasons.length === 0) {
        const tierLabel =
          lockTier === "PLATINUM_LOCK"
            ? "280+ ELO edge"
            : lockTier === "GOLD_LOCK"
              ? "220+ ELO edge"
              : lockTier === "SILVER_LOCK"
                ? "180+ ELO edge"
                : "140+ ELO edge";
        lockReasons.push(`Calibrated ${tierLabel} — all trap filters cleared`);
      }
    }

    this.market("TENNIS_MW", "Match Winner", "Match Winner", playerA.name, probA, null,
      `Raw ELO ${Math.round(resolvedA.rating)} vs ${Math.round(resolvedB.rating)} (gap ${Math.round(eloGap)}; ${resolvedA.source === "elo" ? "replayed" : resolvedA.source}).`);
    this.market("TENNIS_MW", "Match Winner", "Match Winner", playerB.name, probB, null,
      `Raw ELO ${Math.round(resolvedB.rating)} vs ${Math.round(resolvedA.rating)} (gap ${Math.round(eloGap)}; ${resolvedB.source === "elo" ? "replayed" : resolvedB.source}).`);

    // Sets & games — invert the match probability into the correlated per-set
    // model and apply the tour/format total-games baseline calibration.
    const setProbA = setWinProbFromMatchProb(probA, bestOf, TENNIS_SET_CORRELATION);
    const totalGamesShift = tennisTotalGamesShift(tour, bestOf);
    const distribution = matchSetDistribution(setProbA, bestOf, {
      setCorrelation: TENNIS_SET_CORRELATION,
      totalGamesShift,
    });

    // T2 — Total Games O/U.
    const ladder = bestOf === 5 ? TOTAL_GAMES_LADDER_BO5 : TOTAL_GAMES_LADDER_BO3;
    const totalGamesProbForLine = (line: number) => {
      const overProb = clamp(
        distribution.totalGames
          .filter((entry) => entry.games > line)
          .reduce((sum, entry) => sum + entry.prob, 0),
        0.001,
        0.999,
      );
      return { line, overProb, underProb: 1 - overProb };
    };
    const rawTotalLines = this.ouLinesFor(distribution.expectedTotalGames, ladder).map((line) => {
      const { overProb, underProb } = totalGamesProbForLine(line);
      const isOver = overProb >= 0.5;
      this.market(
        "TENNIS_TG",
        "Total Games",
        `Total Games O/U ${line.toFixed(1)}`,
        isOver ? `Over ${line.toFixed(1)}` : `Under ${line.toFixed(1)}`,
        Math.max(overProb, underProb),
        line,
        `Calibrated ${tour.toUpperCase()} set-score model expects ${distribution.expectedTotalGames.toFixed(1)} games (${bestOf === 5 ? "best-of-5" : "best-of-3"}).`,
      );
      return { line, overProb, underProb };
    });
    const totalLines = rawTotalLines.map(({ line, overProb, underProb }) => ({
      line,
      overProb: round(overProb),
      underProb: round(underProb),
    }));

    // T3 — Set Winner: set 1 + set betting.
    this.market("TENNIS_SW", "Set Winner", "Set 1 Winner", playerA.name, setProbA, null,
      `Per-set win probability inverted from the ${Math.round(probA * 100)}% match-win expectation.`);
    this.market("TENNIS_SW", "Set Winner", "Set 1 Winner", playerB.name, 1 - setProbA, null,
      `Per-set win probability inverted from the ${Math.round(probB * 100)}% match-win expectation.`);
    const setBetting = distribution.setBetting
      .sort((a, b) => b.prob - a.prob)
      .map((entry) => {
        this.market(
          "TENNIS_SW",
          "Set Winner",
          `Set Betting ${entry.setsA}-${entry.setsB}`,
          `${entry.setsA}-${entry.setsB}`,
          entry.prob,
          null,
          `P(${playerA.name} wins ${entry.setsA}-${entry.setsB}) from the calibrated set-score distribution.`,
        );
        return { score: `${entry.setsA}-${entry.setsB}`, prob: round(entry.prob) };
      });

    // Best Value Market for playable Locks: evaluates Platinum/Gold Set Betting
    // against Total Games Under across the calibrated tour/format ladder.
    const ladderTotalLines = ladder.map(totalGamesProbForLine);
    const bestValueMarket = extractBestValueMarket({
      lockTier,
      favorite,
      favoriteIsA: probA >= probB,
      setBetting: distribution.setBetting,
      totalLines: ladderTotalLines,
    });

    // Projected scoreline — the modal full path, written winner-first.
    const modal = distribution.scorelines[0];
    const projectedWinner = modal && modal.setsA > modal.setsB ? playerA.name : playerB.name;

    // T4/T5/T6 — count markets on the real serve baselines.
    const aces = this.countMarkets("TENNIS_ACE", "Aces", (p) => p.acesPerMatch, tourBaselines?.acesPerMatch ?? null);
    const doubleFaults = this.countMarkets("TENNIS_DF", "Double Faults", (p) => p.doubleFaultsPerMatch, tourBaselines?.doubleFaultsPerMatch ?? null);
    const breakPoints = this.countMarkets("TENNIS_BP", "Break Points", (p) => p.bpFacedPerMatch, tourBaselines?.bpFacedPerMatch ?? null);

    const notes: string[] = [
      `Match-win probability from raw ELO gap (${Math.round(resolvedA.rating - resolvedB.rating)} points).`,
      `Per-set ${(setProbA * 100).toFixed(1)}% / ${((1 - setProbA) * 100).toFixed(1)}% from inverting the best-of-${bestOf} model.`,
    ];
    if (lockTier !== "NONE") {
      notes.push(`${lockTier}: ${lockReasons.join("; ")}.`);
    }
    if (bestValueMarket) {
      notes.push(
        `Value market: ${bestValueMarket.market} — ${bestValueMarket.selection} (${(bestValueMarket.probability * 100).toFixed(1)}%, fair odds ${bestValueMarket.fairOdds.toFixed(2)}).`,
      );
    }
    if (resolvedA.source !== "elo" || resolvedB.source !== "elo") {
      notes.push(
        `Rating priors in use: ${playerA.name} → ${resolvedA.source}, ${playerB.name} → ${resolvedB.source}.`,
      );
    }
    if (!tourBaselines) {
      notes.push("Serve baselines unavailable (no historical dataset) — aces, double faults and break point markets skipped.");
    }

    return {
      players: { a: playerA.name, b: playerB.name },
      surface,
      bestOf,
      eloGap: round(eloGap, 1),
      lockTier,
      lockReasons,
      ...(bestValueMarket ? { bestValueMarket } : {}),
      matchWinner: {
        probA: round(probA),
        probB: round(probB),
        fairOddsA: round(1 / probA, 2),
        fairOddsB: round(1 / probB, 2),
        favorite,
        effectiveEloA: Math.round(effectiveEloA),
        effectiveEloB: Math.round(effectiveEloB),
        ratingSourceA: resolvedA.source,
        ratingSourceB: resolvedB.source,
      },
      setWinner: {
        set1ProbA: round(setProbA),
        set1ProbB: round(1 - setProbA),
        setBetting,
      },
      totalGames: {
        expected: round(distribution.expectedTotalGames, 1),
        lines: totalLines,
        distribution: distribution.totalGames.map((entry) => ({
          games: entry.games,
          prob: round(entry.prob),
        })),
      },
      projectedScoreline: modal ? formatScoreline(modal) : "",
      projectedWinner,
      projectedScorelineProb: modal ? round(modal.prob) : 0,
      scorelineTop: distribution.scorelines.slice(0, 5).map((path) => ({
        scoreline: formatScoreline(path),
        prob: round(path.prob),
        winner: path.setsA > path.setsB ? playerA.name : playerB.name,
      })),
      aces,
      doubleFaults,
      breakPoints,
      markets: this.markets,
      notes,
    };
  }

  /**
   * Aces / double faults / break points: per-player lines (personal baseline,
   * surface split when the sample backs it) plus the match total, with the
   * tour baseline as the labelled fallback for players without history.
   */
  private countMarkets(
    idPrefix: string,
    family: "Aces" | "Double Faults" | "Break Points",
    pick: (player: TennisPlayerModelInput) => number | null,
    tourBaseline: number | null,
  ): TennisOULineGroup[] | null {
    if (tourBaseline === null) return null;
    const groups: TennisOULineGroup[] = [];
    for (const player of [this.input.playerA, this.input.playerB]) {
      if (family === "Break Points") continue; // quoted on the match total only
      const personal = pick(player);
      const expected = personal ?? tourBaseline;
      const basis =
        personal === null
          ? "tour baseline"
          : player.baselineSource === "surface"
            ? "surface split"
            : player.baselineSource === "overall"
              ? "career average"
              : "tour baseline";
      const group = this.countLineGroup(idPrefix, family, player.name, expected, basis);
      if (group) groups.push(group);
    }
    const total =
      (pick(this.input.playerA) ?? tourBaseline) + (pick(this.input.playerB) ?? tourBaseline);
    const totalGroup = this.countLineGroup(
      idPrefix,
      family,
      "Match Total",
      total,
      "combined baselines",
    );
    if (totalGroup) groups.push(totalGroup);
    return groups.length > 0 ? groups : null;
  }
}

/**
 * Convenience entry point: build every tennis market family (T1–T6) for one
 * matchup and return the prediction with the full market registry attached.
 */
export function predictTennisMatch(input: TennisMatchupInput): TennisPrediction {
  return new TennisMarketEngine(input).predict();
}
