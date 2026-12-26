// Pure V5 replay and paired comparison primitives.
//
// The data loader is intentionally separate: this module never reads a result
// into a model and never performs network or database work. A row is scored
// only when both arms have a valid, pre-match prediction and a final score.

import { DEFAULT_RHO } from "../data/dixonColes";
import {
  calculateScore,
  type Actual,
  type Prediction,
} from "../v4-predictor";
import {
  pickV5SafetyNet,
  V5_SAFETY_NET_THRESHOLD,
  type V5Pick,
} from "../v5-predictor";

export interface V5ReplayRow {
  id: string;
  home: string;
  away: string;
  kickoffAt: string;
  actual: Actual;
  /** Pre-kickoff xG for the home side, not the current match's realised xG. */
  homeXg: number | null;
  /** Pre-kickoff xG for the away side, not the current match's realised xG. */
  awayXg: number | null;
  /** Legacy rule-tree prediction, retained only as the old-model comparator. */
  legacyPrediction: Prediction | null;
  season?: string;
}

export interface V5ReplayOptions {
  rho?: number;
  maxGoals?: number;
}

export interface V5ArmSummary {
  fixtures: number;
  totalPoints: number;
  exactHits: number;
  outcomeOnlyHits: number;
  misses: number;
  correctOutcomes: number;
  outcomeHitRate: number;
}

export interface PairedComparison {
  fixtures: number;
  meanDifference: number;
  standardDeviation: number;
  ci95: [number, number] | null;
  tStatistic: number | null;
  degreesOfFreedom: number | null;
  pValue: number | null;
  /** True only when the paired interval excludes zero and the mean is positive. */
  significantImprovement: boolean;
}

export interface V5OutcomePairedComparison {
  fixtures: number;
  legacyOnlyCorrect: number;
  v5OnlyCorrect: number;
  differencePercentagePoints: number;
  /** Exact two-sided binomial McNemar test on discordant fixtures. */
  mcNemarPValue: number;
}

export interface V5SkippedFixture {
  id: string;
  home: string;
  away: string;
  reason: string;
}

export interface V5ScoredFixture {
  row: V5ReplayRow;
  legacy: Prediction;
  v5: V5Pick;
  v5Prediction: Prediction;
  legacyPoints: number;
  v5Points: number;
  legacyOutcomeHit: boolean;
  v5OutcomeHit: boolean;
}

export interface V5ReplayReport {
  fixtures: number;
  eligibleFixtures: number;
  skippedFixtures: number;
  skippedByReason: Record<string, number>;
  skipped: V5SkippedFixture[];
  legacy: V5ArmSummary;
  v5: V5ArmSummary;
  paired: PairedComparison;
  outcomePaired: V5OutcomePairedComparison;
  safetyNetApplied: number;
  scored: V5ScoredFixture[];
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

function outcomeOf(score: Actual): "H" | "D" | "A" {
  return score[0] > score[1] ? "H" : score[0] < score[1] ? "A" : "D";
}

function predictionOutcome(prediction: Prediction): "H" | "D" | "A" {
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
  summary.outcomeHitRate = summary.correctOutcomes / summary.fixtures * 100;
}

function finishSummary(summary: V5ArmSummary): V5ArmSummary {
  summary.outcomeHitRate = summary.fixtures > 0
    ? summary.correctOutcomes / summary.fixtures * 100
    : 0;
  return summary;
}

// ─── Student-t paired inference ─────────────────────────────────────────────
// The replay has hundreds of paired fixtures. A t interval is preferable to a
// normal approximation and also makes small synthetic regression cases honest.

function logGamma(value: number): number {
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (value < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * value)) - logGamma(1 - value);
  }
  const z = value - 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < coefficients.length; i += 1) x += coefficients[i] / (z + i + 1);
  const t = z + coefficients.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIterations = 200;
  const epsilon = 3e-14;
  const tiny = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIterations; m += 1) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < epsilon) return h;
  }
  return h;
}

function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) +
      a * Math.log(x) + b * Math.log1p(-x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return front * betaContinuedFraction(a, b, x) / a;
  }
  return 1 - front * betaContinuedFraction(b, a, 1 - x) / b;
}

function studentTCdf(value: number, degreesOfFreedom: number): number {
  const df = degreesOfFreedom;
  const x = df / (df + value * value);
  const tail = 0.5 * regularizedBeta(x, df / 2, 0.5);
  return value >= 0 ? 1 - tail : tail;
}

function studentTQuantile(probability: number, df: number): number {
  let low = -100;
  let high = 100;
  for (let i = 0; i < 100; i += 1) {
    const middle = (low + high) / 2;
    if (studentTCdf(middle, df) < probability) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

export function pairedComparison(differences: readonly number[]): PairedComparison {
  const n = differences.length;
  if (n === 0) {
    return {
      fixtures: 0,
      meanDifference: 0,
      standardDeviation: 0,
      ci95: null,
      tStatistic: null,
      degreesOfFreedom: null,
      pValue: null,
      significantImprovement: false,
    };
  }
  const mean = differences.reduce((sum, value) => sum + value, 0) / n;
  const variance = n > 1
    ? differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1)
    : 0;
  const sd = Math.sqrt(variance);
  if (n < 2 || !Number.isFinite(sd)) {
    return {
      fixtures: n,
      meanDifference: mean,
      standardDeviation: sd,
      ci95: null,
      tStatistic: null,
      degreesOfFreedom: null,
      pValue: null,
      significantImprovement: false,
    };
  }
  const df = n - 1;
  const standardError = sd / Math.sqrt(n);
  if (standardError === 0) {
    return {
      fixtures: n,
      meanDifference: mean,
      standardDeviation: sd,
      ci95: [mean, mean],
      tStatistic: mean === 0 ? 0 : mean > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY,
      degreesOfFreedom: df,
      pValue: mean === 0 ? 1 : 0,
      significantImprovement: mean > 0,
    };
  }
  const tStatistic = mean / standardError;
  const critical = studentTQuantile(0.975, df);
  const margin = critical * standardError;
  const pValue = Math.max(0, Math.min(1, 2 * (1 - studentTCdf(Math.abs(tStatistic), df))));
  const ci95: [number, number] = [mean - margin, mean + margin];
  return {
    fixtures: n,
    meanDifference: mean,
    standardDeviation: sd,
    ci95,
    tStatistic,
    degreesOfFreedom: df,
    pValue,
    significantImprovement: mean > 0 && ci95[0] > 0,
  };
}

/** Exact two-sided McNemar p-value for the two discordant counts. */
export function exactMcNemarPValue(legacyOnly: number, v5Only: number): number {
  const n = legacyOnly + v5Only;
  if (n === 0) return 1;
  const observed = Math.min(legacyOnly, v5Only);
  const logHalf = Math.log(0.5);
  const logPmf = (k: number) =>
    logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) + n * logHalf;
  const observedProbability = Math.exp(logPmf(observed));
  let probability = 0;
  for (let k = 0; k <= n; k += 1) {
    const candidate = Math.exp(logPmf(k));
    // Include both tails at least as unlikely as the observed split.
    if (candidate <= observedProbability * (1 + 1e-12)) probability += candidate;
  }
  return Math.max(0, Math.min(1, probability));
}

/**
 * Score a prepared set of rows. Missing legacy predictions and missing xG are
 * explicit skips; neither arm is allowed to quietly substitute the other's
 * logic. The paired comparison therefore uses exactly the same fixtures.
 */
export function runV5Replay(
  rows: readonly V5ReplayRow[],
  options: V5ReplayOptions = {},
): V5ReplayReport {
  const legacy = emptySummary();
  const v5 = emptySummary();
  const scored: V5ScoredFixture[] = [];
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
    const pick = pickV5SafetyNet(row.homeXg, row.awayXg, rho, maxGoals);
    if (!pick) {
      skip("v5_prediction_unavailable");
      continue;
    }
    const v5Prediction: Prediction = {
      Match: `${row.home} vs ${row.away}`,
      Category: pick.safetyNetApplied ? "V5: SAFETY NET" : "V5: XG SAFETY NET",
      Prediction: pick.scoreline,
      Target_Pts: pick.safetyNetApplied ? 10 : 20,
    };
    const legacyPoints = pointsFor(row.legacyPrediction, row.actual);
    const v5Points = pointsFor(v5Prediction, row.actual);
    const legacyOutcomeHit = predictionOutcome(row.legacyPrediction) === outcomeOf(row.actual);
    const v5OutcomeHit = predictionOutcome(v5Prediction) === outcomeOf(row.actual);
    addResult(legacy, legacyPoints, legacyOutcomeHit);
    addResult(v5, v5Points, v5OutcomeHit);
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
      v5: pick,
      v5Prediction,
      legacyPoints,
      v5Points,
      legacyOutcomeHit,
      v5OutcomeHit,
    });
  }

  finishSummary(legacy);
  finishSummary(v5);
  const differences = scored.map((item) => item.v5Points - item.legacyPoints);
  const legacyOnlyCorrect = scored.filter((item) => item.legacyOutcomeHit && !item.v5OutcomeHit).length;
  const v5OnlyCorrect = scored.filter((item) => !item.legacyOutcomeHit && item.v5OutcomeHit).length;
  const outcomePaired: V5OutcomePairedComparison = {
    fixtures: scored.length,
    legacyOnlyCorrect,
    v5OnlyCorrect,
    differencePercentagePoints: scored.length > 0
      ? (v5.correctOutcomes - legacy.correctOutcomes) / scored.length * 100
      : 0,
    mcNemarPValue: exactMcNemarPValue(legacyOnlyCorrect, v5OnlyCorrect),
  };
  return {
    fixtures: rows.length,
    eligibleFixtures: scored.length,
    skippedFixtures: skipped.length,
    skippedByReason,
    skipped,
    legacy,
    v5,
    paired: pairedComparison(differences),
    outcomePaired,
    safetyNetApplied: scored.filter((item) => item.v5.safetyNetApplied).length,
    scored,
  };
}

export { V5_SAFETY_NET_THRESHOLD };
