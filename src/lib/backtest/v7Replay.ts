// Pure Legacy / V5 / V6 / V7 replay and Draw Rescue autopsy.
//
// Eligibility is inherited from the V6 replay so every arm uses exactly the
// same rows and the same strict archived inputs. This module never reads an
// archive or a result into a model; it only scores prepared rows.

import { DEFAULT_RHO } from "../data/dixonColes";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import {
  pickV7DrawRescue,
  V7_CATEGORY,
  V7_SAFETY_NET_CATEGORY,
  type V7Pick,
} from "../v7-predictor";
import type { V6Outcome } from "../v6-predictor";
import {
  runV6Replay,
  type V6MistakeAutopsy,
  type V6ReplayOptions,
  type V6ReplayReport,
  type V6ReplayRow,
  type V6ScoredFixture,
} from "./v6Replay";
import {
  exactMcNemarPValue,
  pairedComparison,
  type PairedComparison,
  type V5ArmSummary,
  type V5SkippedFixture,
} from "./v5Replay";

export interface V7ScoredFixture extends V6ScoredFixture {
  v7: V7Pick;
  v7Prediction: Prediction;
  v7Points: number;
  v7OutcomeHit: boolean;
}

export interface V7OutcomePairComparison {
  fixtures: number;
  firstOnlyCorrect: number;
  secondOnlyCorrect: number;
  /** second arm minus first arm, in percentage points. */
  differencePercentagePoints: number;
  mcNemarPValue: number;
}

export interface V7AutopsyExample {
  id: string;
  home: string;
  away: string;
  actual: Actual;
  legacyPrediction: string;
  v5Prediction: string;
  v6Prediction: string;
  v7Prediction: string;
  v6Points: number;
  v7Points: number;
  drawRescueApplied: boolean;
  drawOutcomeRescued: boolean;
  homeXg: number;
  awayXg: number;
  xgGap: number;
  market: {
    bookmaker: string;
    odds: { home: number; draw: number; away: number };
    probabilities: [number, number, number];
    observedAt: string;
    timestampBasis: string;
  };
}

export interface V7MistakeAutopsy {
  wrongOutcome: number;
  wrongExactScore: number;
  exactHits: number;
  v7VsV6: { better: number; worse: number; unchanged: number; pointsDifference: number };
  v7VsLegacy: { better: number; worse: number; unchanged: number; pointsDifference: number };
  /** Rows are V7 predicted H/D/A; columns are actual H/D/A. */
  outcomeMatrix: Record<V6Outcome, Record<V6Outcome, number>>;
  byActualOutcome: Record<V6Outcome, {
    fixtures: number;
    legacyCorrect: number;
    v5Correct: number;
    v6Correct: number;
    v7Correct: number;
  }>;
  drawRescue: {
    activated: number;
    outcomeRescued: number;
    correctRescues: number;
    actualDrawsRescued: number;
    outcomeGainedVsV6: number;
    outcomeLostVsV6: number;
    homeCorrectBefore: number;
    homeCorrectAfter: number;
    awayCorrectBefore: number;
    awayCorrectAfter: number;
  };
  /** A bounded, fixture-level sample; --detail prints every scored fixture. */
  examples: V7AutopsyExample[];
}

export interface V7ReplayReport {
  fixtures: number;
  eligibleFixtures: number;
  skippedFixtures: number;
  skippedByReason: Record<string, number>;
  skipped: V5SkippedFixture[];
  legacy: V5ArmSummary;
  v5: V5ArmSummary;
  v6: V5ArmSummary;
  v7: V5ArmSummary;
  comparisons: V6ReplayReport["comparisons"] & {
    legacyV7: PairedComparison;
    v6V7: PairedComparison;
    v5V7: PairedComparison;
  };
  outcomeComparisons: V6ReplayReport["outcomeComparisons"] & {
    legacyV7: V7OutcomePairComparison;
    v6V7: V7OutcomePairComparison;
    v5V7: V7OutcomePairComparison;
  };
  safetyNetApplied: number;
  v7DrawRescueApplied: number;
  v7DrawOutcomeRescued: number;
  v7SafetyNetDrawApplied: number;
  autopsy: V7MistakeAutopsy;
  v6Autopsy: V6MistakeAutopsy;
  scored: V7ScoredFixture[];
}

export type V7ReplayOptions = V6ReplayOptions;

type Arm = "legacy" | "v5" | "v6" | "v7";

function emptySummary(): V5ArmSummary {
  return {
    fixtures: 0,
    totalPoints: 0,
    exactHits: 0,
    outcomeOnlyHits: 0,
    misses: 0,
    correctOutcomes: 0,
    outcomeHitRate: 0,
  };
}

function outcomeOfScore(score: Actual): V6Outcome {
  return score[0] > score[1] ? "H" : score[0] < score[1] ? "A" : "D";
}

function outcomeOfPrediction(prediction: Prediction): V6Outcome {
  const [home, away] = prediction.Prediction.split("-").map(Number);
  return home > away ? "H" : home < away ? "A" : "D";
}

function pointsFor(prediction: Prediction, actual: Actual): number {
  return calculateScore([prediction], [actual])[0][0]?.Points ?? 0;
}

function addResult(summary: V5ArmSummary, points: number, outcomeHit: boolean): void {
  summary.fixtures += 1;
  summary.totalPoints += points;
  if (points === 20) summary.exactHits += 1;
  else if (points === 10) summary.outcomeOnlyHits += 1;
  else summary.misses += 1;
  if (outcomeHit) summary.correctOutcomes += 1;
  summary.outcomeHitRate = summary.fixtures > 0
    ? summary.correctOutcomes / summary.fixtures * 100
    : 0;
}

function comparisonPoints(scored: readonly V7ScoredFixture[], arm: Arm, baseline: Arm): PairedComparison {
  return pairedComparison(scored.map((item) => item[`${arm}Points`] - item[`${baseline}Points`]));
}

function outcomePair(
  scored: readonly V7ScoredFixture[],
  first: Arm,
  second: Arm,
): V7OutcomePairComparison {
  const firstOnly = scored.filter((item) => item[`${first}OutcomeHit`] && !item[`${second}OutcomeHit`]).length;
  const secondOnly = scored.filter((item) => !item[`${first}OutcomeHit`] && item[`${second}OutcomeHit`]).length;
  const firstCorrect = scored.filter((item) => item[`${first}OutcomeHit`]).length;
  const secondCorrect = scored.filter((item) => item[`${second}OutcomeHit`]).length;
  return {
    fixtures: scored.length,
    firstOnlyCorrect: firstOnly,
    secondOnlyCorrect: secondOnly,
    differencePercentagePoints: scored.length > 0
      ? (secondCorrect - firstCorrect) / scored.length * 100
      : 0,
    mcNemarPValue: exactMcNemarPValue(firstOnly, secondOnly),
  };
}

function makeAutopsy(scored: readonly V7ScoredFixture[], v7: V5ArmSummary): V7MistakeAutopsy {
  const matrix = {
    H: { H: 0, D: 0, A: 0 },
    D: { H: 0, D: 0, A: 0 },
    A: { H: 0, D: 0, A: 0 },
  } as Record<V6Outcome, Record<V6Outcome, number>>;
  const byActualOutcome = {
    H: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, v7Correct: 0 },
    D: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, v7Correct: 0 },
    A: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, v7Correct: 0 },
  } as Record<V6Outcome, { fixtures: number; legacyCorrect: number; v5Correct: number; v6Correct: number; v7Correct: number }>;
  let v6Better = 0;
  let v6Worse = 0;
  let v6Unchanged = 0;
  let legacyBetter = 0;
  let legacyWorse = 0;
  let legacyUnchanged = 0;
  let activated = 0;
  let rescued = 0;
  let correctRescues = 0;
  let actualDrawsRescued = 0;
  let outcomeGained = 0;
  let outcomeLost = 0;
  let homeCorrectBefore = 0;
  let homeCorrectAfter = 0;
  let awayCorrectBefore = 0;
  let awayCorrectAfter = 0;

  for (const item of scored) {
    const predicted = outcomeOfPrediction(item.v7Prediction);
    const actual = outcomeOfScore(item.row.actual);
    matrix[predicted][actual] += 1;
    const actualSummary = byActualOutcome[actual];
    actualSummary.fixtures += 1;
    if (item.legacyOutcomeHit) actualSummary.legacyCorrect += 1;
    if (item.v5OutcomeHit) actualSummary.v5Correct += 1;
    if (item.v6OutcomeHit) actualSummary.v6Correct += 1;
    if (item.v7OutcomeHit) actualSummary.v7Correct += 1;
    if (actual === "H" && item.v6OutcomeHit) homeCorrectBefore += 1;
    if (actual === "H" && item.v7OutcomeHit) homeCorrectAfter += 1;
    if (actual === "A" && item.v6OutcomeHit) awayCorrectBefore += 1;
    if (actual === "A" && item.v7OutcomeHit) awayCorrectAfter += 1;

    if (item.v7Points > item.v6Points) v6Better += 1;
    else if (item.v7Points < item.v6Points) v6Worse += 1;
    else v6Unchanged += 1;
    if (item.v7Points > item.legacyPoints) legacyBetter += 1;
    else if (item.v7Points < item.legacyPoints) legacyWorse += 1;
    else legacyUnchanged += 1;

    if (item.v7.drawRescueApplied) activated += 1;
    if (item.v7.drawOutcomeRescued) {
      rescued += 1;
      if (item.v7OutcomeHit) correctRescues += 1;
      if (actual === "D") actualDrawsRescued += 1;
    }
    if (!item.v6OutcomeHit && item.v7OutcomeHit) outcomeGained += 1;
    if (item.v6OutcomeHit && !item.v7OutcomeHit) outcomeLost += 1;
  }

  const examples = scored.filter((item) => item.v7Points < 20).slice(0, 25).map((item) => ({
    id: item.row.id,
    home: item.row.home,
    away: item.row.away,
    actual: item.row.actual,
    legacyPrediction: item.legacy.Prediction,
    v5Prediction: item.v5Prediction.Prediction,
    v6Prediction: item.v6Prediction.Prediction,
    v7Prediction: item.v7Prediction.Prediction,
    v6Points: item.v6Points,
    v7Points: item.v7Points,
    drawRescueApplied: item.v7.drawRescueApplied,
    drawOutcomeRescued: item.v7.drawOutcomeRescued,
    homeXg: item.row.homeXg as number,
    awayXg: item.row.awayXg as number,
    xgGap: item.v7.xgGap,
    market: {
      bookmaker: item.market.bookmaker,
      odds: { ...item.market.odds },
      probabilities: [...item.market.probabilities] as [number, number, number],
      observedAt: item.market.observedAt,
      timestampBasis: item.market.timestampBasis,
    },
  }));

  return {
    wrongOutcome: v7.misses,
    wrongExactScore: v7.outcomeOnlyHits,
    exactHits: v7.exactHits,
    v7VsV6: {
      better: v6Better,
      worse: v6Worse,
      unchanged: v6Unchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.v7Points - item.v6Points, 0),
    },
    v7VsLegacy: {
      better: legacyBetter,
      worse: legacyWorse,
      unchanged: legacyUnchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.v7Points - item.legacyPoints, 0),
    },
    outcomeMatrix: matrix,
    byActualOutcome,
    drawRescue: {
      activated,
      outcomeRescued: rescued,
      correctRescues,
      actualDrawsRescued,
      outcomeGainedVsV6: outcomeGained,
      outcomeLostVsV6: outcomeLost,
      homeCorrectBefore,
      homeCorrectAfter,
      awayCorrectBefore,
      awayCorrectAfter,
    },
    examples,
  };
}

/** Score prepared rows without reading results into either V6 or V7. */
export function runV7Replay(
  rows: readonly V6ReplayRow[],
  options: V7ReplayOptions = {},
): V7ReplayReport {
  const base = runV6Replay(rows, options);
  const rho = options.rho ?? DEFAULT_RHO;
  const maxGoals = options.maxGoals ?? 10;
  const scored: V7ScoredFixture[] = [];
  const v7 = emptySummary();

  for (const item of base.scored) {
    const homeXg = item.row.homeXg;
    const awayXg = item.row.awayXg;
    if (homeXg === null || awayXg === null) {
      throw new Error(`V7 replay lost eligible xG for ${item.row.id}`);
    }
    const v7Pick = pickV7DrawRescue(homeXg, awayXg, item.market.odds, rho, maxGoals);
    if (!v7Pick) throw new Error(`V7 prediction unavailable for ${item.row.id}`);
    const v7Prediction: Prediction = {
      Match: `${item.row.home} vs ${item.row.away}`,
      Category: v7Pick.safetyNetDrawApplied ? V7_SAFETY_NET_CATEGORY : V7_CATEGORY,
      Prediction: v7Pick.scoreline,
      Target_Pts: 20,
    };
    const v7Points = pointsFor(v7Prediction, item.row.actual);
    const v7OutcomeHit = outcomeOfPrediction(v7Prediction) === outcomeOfScore(item.row.actual);
    addResult(v7, v7Points, v7OutcomeHit);
    scored.push({ ...item, v7: v7Pick, v7Prediction, v7Points, v7OutcomeHit });
  }

  return {
    fixtures: base.fixtures,
    eligibleFixtures: base.eligibleFixtures,
    skippedFixtures: base.skippedFixtures,
    skippedByReason: base.skippedByReason,
    skipped: base.skipped,
    legacy: base.legacy,
    v5: base.v5,
    v6: base.v6,
    v7,
    comparisons: {
      ...base.comparisons,
      legacyV7: comparisonPoints(scored, "v7", "legacy"),
      v6V7: comparisonPoints(scored, "v7", "v6"),
      v5V7: comparisonPoints(scored, "v7", "v5"),
    },
    outcomeComparisons: {
      ...base.outcomeComparisons,
      legacyV7: outcomePair(scored, "legacy", "v7"),
      v6V7: outcomePair(scored, "v6", "v7"),
      v5V7: outcomePair(scored, "v5", "v7"),
    },
    safetyNetApplied: base.safetyNetApplied,
    v7DrawRescueApplied: scored.filter((item) => item.v7.drawRescueApplied).length,
    v7DrawOutcomeRescued: scored.filter((item) => item.v7.drawOutcomeRescued).length,
    v7SafetyNetDrawApplied: scored.filter((item) => item.v7.safetyNetDrawApplied).length,
    autopsy: makeAutopsy(scored, v7),
    v6Autopsy: base.autopsy,
    scored,
  };
}
