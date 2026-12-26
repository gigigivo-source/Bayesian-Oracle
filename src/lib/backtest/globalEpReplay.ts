// Pure Legacy / V5 / V6 / Global-EP replay and scoreline autopsy.
//
// Eligibility is inherited from V6 so every arm uses the same strict archived
// inputs and the same 722-fixture denominator. This module performs no archive
// loading, network access, or result-driven prediction.

import { DEFAULT_RHO } from "../data/dixonColes";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import {
  pickGlobalEp,
  GLOBAL_EP_CATEGORY,
  type GlobalEpPick,
} from "../global-ep-predictor";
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

export interface GlobalEpScoredFixture extends V6ScoredFixture {
  globalEp: GlobalEpPick;
  globalEpPrediction: Prediction;
  globalEpPoints: number;
  globalEpOutcomeHit: boolean;
}

export interface GlobalEpOutcomePairComparison {
  fixtures: number;
  firstOnlyCorrect: number;
  secondOnlyCorrect: number;
  /** second arm minus first arm, in percentage points. */
  differencePercentagePoints: number;
  mcNemarPValue: number;
}

export interface GlobalEpExactPairComparison {
  fixtures: number;
  firstOnlyExact: number;
  secondOnlyExact: number;
  /** second arm minus first arm, in exact-hit count. */
  differenceExactHits: number;
  mcNemarPValue: number;
}

export interface GlobalEpAutopsyExample {
  id: string;
  home: string;
  away: string;
  actual: Actual;
  legacyPrediction: string;
  v5Prediction: string;
  v6Prediction: string;
  globalEpPrediction: string;
  v6Points: number;
  globalEpPoints: number;
  outcomeChangedFromV6: boolean;
  exactChangedFromV6: boolean;
  homeXg: number;
  awayXg: number;
  market: {
    bookmaker: string;
    odds: { home: number; draw: number; away: number };
    probabilities: [number, number, number];
    observedAt: string;
    timestampBasis: string;
  };
}

export interface GlobalEpMistakeAutopsy {
  wrongOutcome: number;
  wrongExactScore: number;
  exactHits: number;
  globalEpVsV6: { better: number; worse: number; unchanged: number; pointsDifference: number };
  globalEpVsLegacy: { better: number; worse: number; unchanged: number; pointsDifference: number };
  /** Rows are Global-EP predicted H/D/A; columns are actual H/D/A. */
  outcomeMatrix: Record<V6Outcome, Record<V6Outcome, number>>;
  byActualOutcome: Record<V6Outcome, {
    fixtures: number;
    legacyCorrect: number;
    v5Correct: number;
    v6Correct: number;
    globalEpCorrect: number;
  }>;
  changesFromV6: {
    outcomeChanged: number;
    exactChanged: number;
    bothChanged: number;
    outcomeGained: number;
    outcomeLost: number;
    homeCorrectBefore: number;
    homeCorrectAfter: number;
    awayCorrectBefore: number;
    awayCorrectAfter: number;
  };
  /** A bounded, fixture-level sample; --detail prints every scored fixture. */
  examples: GlobalEpAutopsyExample[];
}

export interface GlobalEpReplayReport {
  fixtures: number;
  eligibleFixtures: number;
  skippedFixtures: number;
  skippedByReason: Record<string, number>;
  skipped: V5SkippedFixture[];
  legacy: V5ArmSummary;
  v5: V5ArmSummary;
  v6: V5ArmSummary;
  globalEp: V5ArmSummary;
  comparisons: V6ReplayReport["comparisons"] & {
    legacyGlobalEp: PairedComparison;
    v6GlobalEp: PairedComparison;
    v5GlobalEp: PairedComparison;
  };
  outcomeComparisons: V6ReplayReport["outcomeComparisons"] & {
    legacyGlobalEp: GlobalEpOutcomePairComparison;
    v6GlobalEp: GlobalEpOutcomePairComparison;
    v5GlobalEp: GlobalEpOutcomePairComparison;
  };
  exactComparisons: {
    legacyGlobalEp: GlobalEpExactPairComparison;
    v6GlobalEp: GlobalEpExactPairComparison;
    v5GlobalEp: GlobalEpExactPairComparison;
  };
  safetyNetApplied: number;
  autopsy: GlobalEpMistakeAutopsy;
  v6Autopsy: V6MistakeAutopsy;
  scored: GlobalEpScoredFixture[];
}

export type GlobalEpReplayOptions = V6ReplayOptions;

type Arm = "legacy" | "v5" | "v6" | "globalEp";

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

function comparisonPoints(scored: readonly GlobalEpScoredFixture[], arm: Arm, baseline: Arm): PairedComparison {
  return pairedComparison(scored.map((item) => item[`${arm}Points`] - item[`${baseline}Points`]));
}

function outcomePair(
  scored: readonly GlobalEpScoredFixture[],
  first: Arm,
  second: Arm,
): GlobalEpOutcomePairComparison {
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

function exactPair(
  scored: readonly GlobalEpScoredFixture[],
  first: Arm,
  second: Arm,
): GlobalEpExactPairComparison {
  const firstExact = (item: GlobalEpScoredFixture, arm: Arm) => item[`${arm}Points`] === 20;
  const firstOnly = scored.filter((item) => firstExact(item, first) && !firstExact(item, second)).length;
  const secondOnly = scored.filter((item) => !firstExact(item, first) && firstExact(item, second)).length;
  const firstCount = scored.filter((item) => firstExact(item, first)).length;
  const secondCount = scored.filter((item) => firstExact(item, second)).length;
  return {
    fixtures: scored.length,
    firstOnlyExact: firstOnly,
    secondOnlyExact: secondOnly,
    differenceExactHits: secondCount - firstCount,
    mcNemarPValue: exactMcNemarPValue(firstOnly, secondOnly),
  };
}

function makeAutopsy(
  scored: readonly GlobalEpScoredFixture[],
  globalEp: V5ArmSummary,
): GlobalEpMistakeAutopsy {
  const matrix = {
    H: { H: 0, D: 0, A: 0 },
    D: { H: 0, D: 0, A: 0 },
    A: { H: 0, D: 0, A: 0 },
  } as Record<V6Outcome, Record<V6Outcome, number>>;
  const byActualOutcome = {
    H: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, globalEpCorrect: 0 },
    D: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, globalEpCorrect: 0 },
    A: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0, globalEpCorrect: 0 },
  } as Record<V6Outcome, { fixtures: number; legacyCorrect: number; v5Correct: number; v6Correct: number; globalEpCorrect: number }>;
  let v6Better = 0;
  let v6Worse = 0;
  let v6Unchanged = 0;
  let legacyBetter = 0;
  let legacyWorse = 0;
  let legacyUnchanged = 0;
  let outcomeChanged = 0;
  let exactChanged = 0;
  let bothChanged = 0;
  let outcomeGained = 0;
  let outcomeLost = 0;
  let homeCorrectBefore = 0;
  let homeCorrectAfter = 0;
  let awayCorrectBefore = 0;
  let awayCorrectAfter = 0;

  for (const item of scored) {
    const predicted = outcomeOfPrediction(item.globalEpPrediction);
    const actual = outcomeOfScore(item.row.actual);
    const v6Outcome = outcomeOfPrediction(item.v6Prediction);
    const outcomeHasChanged = predicted !== v6Outcome;
    const exactHasChanged = item.globalEpPrediction.Prediction !== item.v6Prediction.Prediction;
    matrix[predicted][actual] += 1;
    const actualSummary = byActualOutcome[actual];
    actualSummary.fixtures += 1;
    if (item.legacyOutcomeHit) actualSummary.legacyCorrect += 1;
    if (item.v5OutcomeHit) actualSummary.v5Correct += 1;
    if (item.v6OutcomeHit) actualSummary.v6Correct += 1;
    if (item.globalEpOutcomeHit) actualSummary.globalEpCorrect += 1;
    if (actual === "H" && item.v6OutcomeHit) homeCorrectBefore += 1;
    if (actual === "H" && item.globalEpOutcomeHit) homeCorrectAfter += 1;
    if (actual === "A" && item.v6OutcomeHit) awayCorrectBefore += 1;
    if (actual === "A" && item.globalEpOutcomeHit) awayCorrectAfter += 1;

    if (item.globalEpPoints > item.v6Points) v6Better += 1;
    else if (item.globalEpPoints < item.v6Points) v6Worse += 1;
    else v6Unchanged += 1;
    if (item.globalEpPoints > item.legacyPoints) legacyBetter += 1;
    else if (item.globalEpPoints < item.legacyPoints) legacyWorse += 1;
    else legacyUnchanged += 1;

    if (outcomeHasChanged) outcomeChanged += 1;
    if (exactHasChanged) exactChanged += 1;
    if (outcomeHasChanged && exactHasChanged) bothChanged += 1;
    if (!item.v6OutcomeHit && item.globalEpOutcomeHit) outcomeGained += 1;
    if (item.v6OutcomeHit && !item.globalEpOutcomeHit) outcomeLost += 1;
  }

  const examples = scored.filter((item) => item.globalEpPoints < 20).slice(0, 25).map((item) => ({
    id: item.row.id,
    home: item.row.home,
    away: item.row.away,
    actual: item.row.actual,
    legacyPrediction: item.legacy.Prediction,
    v5Prediction: item.v5Prediction.Prediction,
    v6Prediction: item.v6Prediction.Prediction,
    globalEpPrediction: item.globalEpPrediction.Prediction,
    v6Points: item.v6Points,
    globalEpPoints: item.globalEpPoints,
    outcomeChangedFromV6: outcomeOfPrediction(item.globalEpPrediction) !== outcomeOfPrediction(item.v6Prediction),
    exactChangedFromV6: item.globalEpPrediction.Prediction !== item.v6Prediction.Prediction,
    homeXg: item.row.homeXg as number,
    awayXg: item.row.awayXg as number,
    market: {
      bookmaker: item.market.bookmaker,
      odds: { ...item.market.odds },
      probabilities: [...item.market.probabilities] as [number, number, number],
      observedAt: item.market.observedAt,
      timestampBasis: item.market.timestampBasis,
    },
  }));

  return {
    wrongOutcome: globalEp.misses,
    wrongExactScore: globalEp.outcomeOnlyHits,
    exactHits: globalEp.exactHits,
    globalEpVsV6: {
      better: v6Better,
      worse: v6Worse,
      unchanged: v6Unchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.globalEpPoints - item.v6Points, 0),
    },
    globalEpVsLegacy: {
      better: legacyBetter,
      worse: legacyWorse,
      unchanged: legacyUnchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.globalEpPoints - item.legacyPoints, 0),
    },
    outcomeMatrix: matrix,
    byActualOutcome,
    changesFromV6: {
      outcomeChanged,
      exactChanged,
      bothChanged,
      outcomeGained,
      outcomeLost,
      homeCorrectBefore,
      homeCorrectAfter,
      awayCorrectBefore,
      awayCorrectAfter,
    },
    examples,
  };
}

/** Score prepared rows without reading results into V6 or Global-EP. */
export function runGlobalEpReplay(
  rows: readonly V6ReplayRow[],
  options: GlobalEpReplayOptions = {},
): GlobalEpReplayReport {
  const base = runV6Replay(rows, options);
  const rho = options.rho ?? DEFAULT_RHO;
  const maxGoals = options.maxGoals ?? 10;
  const scored: GlobalEpScoredFixture[] = [];
  const globalEp = emptySummary();

  for (const item of base.scored) {
    const homeXg = item.row.homeXg;
    const awayXg = item.row.awayXg;
    if (homeXg === null || awayXg === null) {
      throw new Error(`Global-EP replay lost eligible xG for ${item.row.id}`);
    }
    const globalEpPick = pickGlobalEp(homeXg, awayXg, item.market.odds, rho, maxGoals);
    if (!globalEpPick) throw new Error(`Global-EP prediction unavailable for ${item.row.id}`);
    const globalEpPrediction: Prediction = {
      Match: `${item.row.home} vs ${item.row.away}`,
      Category: GLOBAL_EP_CATEGORY,
      Prediction: globalEpPick.scoreline,
      Target_Pts: 20,
    };
    const globalEpPoints = pointsFor(globalEpPrediction, item.row.actual);
    const globalEpOutcomeHit = outcomeOfPrediction(globalEpPrediction) === outcomeOfScore(item.row.actual);
    addResult(globalEp, globalEpPoints, globalEpOutcomeHit);
    scored.push({
      ...item,
      globalEp: globalEpPick,
      globalEpPrediction,
      globalEpPoints,
      globalEpOutcomeHit,
    });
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
    globalEp,
    comparisons: {
      ...base.comparisons,
      legacyGlobalEp: comparisonPoints(scored, "globalEp", "legacy"),
      v6GlobalEp: comparisonPoints(scored, "globalEp", "v6"),
      v5GlobalEp: comparisonPoints(scored, "globalEp", "v5"),
    },
    outcomeComparisons: {
      ...base.outcomeComparisons,
      legacyGlobalEp: outcomePair(scored, "legacy", "globalEp"),
      v6GlobalEp: outcomePair(scored, "v6", "globalEp"),
      v5GlobalEp: outcomePair(scored, "v5", "globalEp"),
    },
    exactComparisons: {
      legacyGlobalEp: exactPair(scored, "legacy", "globalEp"),
      v6GlobalEp: exactPair(scored, "v6", "globalEp"),
      v5GlobalEp: exactPair(scored, "v5", "globalEp"),
    },
    safetyNetApplied: base.safetyNetApplied,
    autopsy: makeAutopsy(scored, globalEp),
    v6Autopsy: base.autopsy,
    scored,
  };
}
