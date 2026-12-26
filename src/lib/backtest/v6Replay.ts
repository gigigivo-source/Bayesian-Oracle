// Pure Legacy / V5 / V6 Hybrid Market replay and mistake autopsy.
//
// All three arms are scored on the intersection of their valid inputs. In
// particular, a missing bookmaker line skips the whole paired row rather than
// giving Legacy or V5 a different denominator. The module performs no archive
// loading, network access, or result-driven prediction.

import { DEFAULT_RHO } from "../data/dixonColes";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import {
  pickV5SafetyNet,
  V5_CATEGORY,
  V5_SAFETY_NET_CATEGORY,
  type V5Pick,
} from "../v5-predictor";
import {
  pickV6Hybrid,
  V6_CATEGORY,
  type V6Outcome,
  type V6Pick,
} from "../v6-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import {
  exactMcNemarPValue,
  pairedComparison,
  type PairedComparison,
  type V5ArmSummary,
  type V5ReplayRow,
  type V5SkippedFixture,
} from "./v5Replay";

export interface V6ReplayRow extends V5ReplayRow {
  /** The complete same-book decision line selected by the archive adapter. */
  v6Market: ArchivedDecisionMarket | null;
}

export interface V6ScoredFixture {
  row: V5ReplayRow;
  legacy: Prediction;
  v5: V5Pick;
  v5Prediction: Prediction;
  v6: V6Pick;
  v6Prediction: Prediction;
  market: ArchivedDecisionMarket;
  legacyPoints: number;
  v5Points: number;
  v6Points: number;
  legacyOutcomeHit: boolean;
  v5OutcomeHit: boolean;
  v6OutcomeHit: boolean;
}

export interface OutcomePairComparison {
  fixtures: number;
  firstOnlyCorrect: number;
  secondOnlyCorrect: number;
  differencePercentagePoints: number;
  mcNemarPValue: number;
}

export interface V6AutopsyExample {
  id: string;
  home: string;
  away: string;
  actual: Actual;
  legacyPrediction: string;
  v5Prediction: string;
  v6Prediction: string;
  points: number;
  mistake: "wrong_outcome" | "wrong_exact_score";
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

export interface V6MistakeAutopsy {
  wrongOutcome: number;
  wrongExactScore: number;
  exactHits: number;
  v6VsV5: { better: number; worse: number; unchanged: number; pointsDifference: number };
  v6VsLegacy: { better: number; worse: number; unchanged: number; pointsDifference: number };
  /** Rows are predicted H/D/A; columns are actual H/D/A. */
  outcomeMatrix: Record<V6Outcome, Record<V6Outcome, number>>;
  /** Correct-outcome counts split by the actual result, for all three arms. */
  byActualOutcome: Record<V6Outcome, {
    fixtures: number;
    legacyCorrect: number;
    v5Correct: number;
    v6Correct: number;
  }>;
  marketXgDisagreement: {
    fixtures: number;
    correctOutcomes: number;
    wrongOutcomes: number;
  };
  /** A bounded, fixture-level sample; --detail prints every scored fixture. */
  examples: V6AutopsyExample[];
}

export interface V6ReplayReport {
  fixtures: number;
  eligibleFixtures: number;
  skippedFixtures: number;
  skippedByReason: Record<string, number>;
  skipped: V5SkippedFixture[];
  legacy: V5ArmSummary;
  v5: V5ArmSummary;
  v6: V5ArmSummary;
  /** Points differences are first arm minus second arm's comparator as named. */
  comparisons: {
    legacyV5: PairedComparison;
    legacyV6: PairedComparison;
    v5V6: PairedComparison;
  };
  outcomeComparisons: {
    legacyV5: OutcomePairComparison;
    legacyV6: OutcomePairComparison;
    v5V6: OutcomePairComparison;
  };
  safetyNetApplied: number;
  autopsy: V6MistakeAutopsy;
  scored: V6ScoredFixture[];
}

export interface V6ReplayOptions {
  rho?: number;
  maxGoals?: number;
}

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

function validScore(value: Actual | null | undefined): value is Actual {
  return Array.isArray(value) && value.length === 2 &&
    Number.isSafeInteger(value[0]) && Number.isSafeInteger(value[1]) &&
    value[0] >= 0 && value[1] >= 0;
}

function validPrediction(value: Prediction | null | undefined): value is Prediction {
  return Boolean(value && typeof value.Prediction === "string" &&
    /^\d+-\d+$/.test(value.Prediction) &&
    value.Prediction.split("-").every((part) => Number.isSafeInteger(Number(part))));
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

function outcomePair(
  scored: readonly V6ScoredFixture[],
  first: "legacy" | "v5" | "v6",
  second: "legacy" | "v5" | "v6",
): OutcomePairComparison {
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

function favorite(probabilities: Record<V6Outcome, number>): V6Outcome {
  const order: readonly V6Outcome[] = ["H", "D", "A"];
  let best = order[0];
  for (const outcome of order.slice(1)) {
    if (probabilities[outcome] > probabilities[best]) best = outcome;
  }
  return best;
}

function comparisonPoints(scored: readonly V6ScoredFixture[], arm: "v5" | "v6", baseline: "legacy" | "v5") {
  return pairedComparison(scored.map((item) => item[`${arm}Points`] - item[`${baseline}Points`]));
}

function makeAutopsy(scored: readonly V6ScoredFixture[], v6: V5ArmSummary): V6MistakeAutopsy {
  const matrix = {
    H: { H: 0, D: 0, A: 0 },
    D: { H: 0, D: 0, A: 0 },
    A: { H: 0, D: 0, A: 0 },
  } as Record<V6Outcome, Record<V6Outcome, number>>;
  const byActualOutcome = {
    H: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0 },
    D: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0 },
    A: { fixtures: 0, legacyCorrect: 0, v5Correct: 0, v6Correct: 0 },
  } as Record<V6Outcome, { fixtures: number; legacyCorrect: number; v5Correct: number; v6Correct: number }>;
  let disagreement = 0;
  let disagreementCorrect = 0;
  let disagreementWrong = 0;
  let v5Better = 0;
  let v5Worse = 0;
  let v5Unchanged = 0;
  let legacyBetter = 0;
  let legacyWorse = 0;
  let legacyUnchanged = 0;

  for (const item of scored) {
    const predicted = outcomeOfPrediction(item.v6Prediction);
    const actual = outcomeOfScore(item.row.actual);
    matrix[predicted][actual] += 1;
    const actualSummary = byActualOutcome[actual];
    actualSummary.fixtures += 1;
    if (item.legacyOutcomeHit) actualSummary.legacyCorrect += 1;
    if (item.v5OutcomeHit) actualSummary.v5Correct += 1;
    if (item.v6OutcomeHit) actualSummary.v6Correct += 1;
    if (favorite(item.v6.xgOutcomeProbabilities) !== favorite(item.v6.marketOutcomeProbabilities)) {
      disagreement += 1;
      if (item.v6OutcomeHit) disagreementCorrect += 1;
      else disagreementWrong += 1;
    }
    if (item.v6Points > item.v5Points) v5Better += 1;
    else if (item.v6Points < item.v5Points) v5Worse += 1;
    else v5Unchanged += 1;
    if (item.v6Points > item.legacyPoints) legacyBetter += 1;
    else if (item.v6Points < item.legacyPoints) legacyWorse += 1;
    else legacyUnchanged += 1;
  }

  const examples = scored.filter((item) => item.v6Points < 20).slice(0, 25).map((item) => ({
    id: item.row.id,
    home: item.row.home,
    away: item.row.away,
    actual: item.row.actual,
    legacyPrediction: item.legacy.Prediction,
    v5Prediction: item.v5Prediction.Prediction,
    v6Prediction: item.v6Prediction.Prediction,
    points: item.v6Points,
    mistake: item.v6Points === 0 ? "wrong_outcome" as const : "wrong_exact_score" as const,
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
    wrongOutcome: v6.misses,
    wrongExactScore: v6.outcomeOnlyHits,
    exactHits: v6.exactHits,
    v6VsV5: {
      better: v5Better,
      worse: v5Worse,
      unchanged: v5Unchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.v6Points - item.v5Points, 0),
    },
    v6VsLegacy: {
      better: legacyBetter,
      worse: legacyWorse,
      unchanged: legacyUnchanged,
      pointsDifference: scored.reduce((sum, item) => sum + item.v6Points - item.legacyPoints, 0),
    },
    outcomeMatrix: matrix,
    byActualOutcome,
    marketXgDisagreement: {
      fixtures: disagreement,
      correctOutcomes: disagreementCorrect,
      wrongOutcomes: disagreementWrong,
    },
    examples,
  };
}

/** Score a prepared set of rows without reading results into either model. */
export function runV6Replay(
  rows: readonly V6ReplayRow[],
  options: V6ReplayOptions = {},
): V6ReplayReport {
  const legacy = emptySummary();
  const v5 = emptySummary();
  const v6 = emptySummary();
  const scored: V6ScoredFixture[] = [];
  const skipped: V5SkippedFixture[] = [];
  const skippedByReason: Record<string, number> = {};
  const rho = options.rho ?? DEFAULT_RHO;
  const maxGoals = options.maxGoals ?? 10;

  for (const row of rows) {
    const skip = (reason: string) => {
      skipped.push({ id: row.id, home: row.home, away: row.away, reason });
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    };
    if (!validScore(row.actual)) {
      skip("invalid_final_score");
      continue;
    }
    if (!row.legacyPrediction || !validPrediction(row.legacyPrediction)) {
      skip("legacy_prediction_unavailable");
      continue;
    }
    if (row.homeXg === null || row.awayXg === null ||
        !Number.isFinite(row.homeXg) || !Number.isFinite(row.awayXg) ||
        row.homeXg < 0 || row.awayXg < 0) {
      skip("pre_match_xg_unavailable");
      continue;
    }
    if (!row.v6Market || row.v6Market.fixtureId !== row.id) {
      skip("bookmaker_1x2_unavailable");
      continue;
    }
    const v5Pick = pickV5SafetyNet(row.homeXg, row.awayXg, rho, maxGoals);
    if (!v5Pick) {
      skip("v5_prediction_unavailable");
      continue;
    }
    const v6Pick = pickV6Hybrid(row.homeXg, row.awayXg, row.v6Market.odds, rho, maxGoals);
    if (!v6Pick) {
      skip("v6_prediction_unavailable");
      continue;
    }
    const v5Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: v5Pick.safetyNetApplied ? V5_SAFETY_NET_CATEGORY : V5_CATEGORY,
      Prediction: v5Pick.scoreline,
      Target_Pts: v5Pick.safetyNetApplied ? 10 : 20,
    };
    const v6Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: V6_CATEGORY,
      Prediction: v6Pick.scoreline,
      Target_Pts: 20,
    };
    const legacyPoints = pointsFor(row.legacyPrediction, row.actual);
    const v5Points = pointsFor(v5Prediction, row.actual);
    const v6Points = pointsFor(v6Prediction, row.actual);
    const legacyOutcomeHit = outcomeOfPrediction(row.legacyPrediction) === outcomeOfScore(row.actual);
    const v5OutcomeHit = outcomeOfPrediction(v5Prediction) === outcomeOfScore(row.actual);
    const v6OutcomeHit = outcomeOfPrediction(v6Prediction) === outcomeOfScore(row.actual);
    addResult(legacy, legacyPoints, legacyOutcomeHit);
    addResult(v5, v5Points, v5OutcomeHit);
    addResult(v6, v6Points, v6OutcomeHit);
    scored.push({
      row: {
        id: row.id,
        home: row.home,
        away: row.away,
        kickoffAt: row.kickoffAt,
        actual: row.actual,
        homeXg: row.homeXg,
        awayXg: row.awayXg,
        legacyPrediction: row.legacyPrediction,
        ...(row.season ? { season: row.season } : {}),
      },
      legacy: row.legacyPrediction,
      v5: v5Pick,
      v5Prediction,
      v6: v6Pick,
      v6Prediction,
      market: row.v6Market,
      legacyPoints,
      v5Points,
      v6Points,
      legacyOutcomeHit,
      v5OutcomeHit,
      v6OutcomeHit,
    });
  }

  return {
    fixtures: rows.length,
    eligibleFixtures: scored.length,
    skippedFixtures: skipped.length,
    skippedByReason,
    skipped,
    legacy,
    v5,
    v6,
    comparisons: {
      legacyV5: pairedComparison(scored.map((item) => item.v5Points - item.legacyPoints)),
      legacyV6: comparisonPoints(scored, "v6", "legacy"),
      v5V6: comparisonPoints(scored, "v6", "v5"),
    },
    outcomeComparisons: {
      legacyV5: outcomePair(scored, "legacy", "v5"),
      legacyV6: outcomePair(scored, "legacy", "v6"),
      v5V6: outcomePair(scored, "v5", "v6"),
    },
    safetyNetApplied: scored.filter((item) => item.v5.safetyNetApplied).length,
    autopsy: makeAutopsy(scored, v6),
    scored,
  };
}
