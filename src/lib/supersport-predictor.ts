// SuperSport Predictor scoreline fallback.
//
// This is deliberately a separate, read-only 20/10/0 points path. It uses the
// causal CSV rolling adapter and the real-lambda/Dixon–Coles EP primitives, but
// does not invoke the market engine, V4/V5/V6, or the frozen V8 ensemble. No
// bookmaker quote, value bet, expected value, or settlement is produced here.

import type { FixtureLite, MatchSummary } from "@/lib/espn";
import type { CanonicalMatchStats } from "@/lib/data/types";
import {
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalEpReasons,
  identityKey,
  normalizeTeam,
  type RollingResult,
} from "@/lib/backtest/causalCsvAdapter";
import { buildRealLambdas, resolveRealXg } from "@/lib/engine/realLambdas";
import {
  buildCorrectScoreGrid,
  pickMaxExpectedPoints,
} from "@/lib/engine/markets";
import type { Prediction } from "@/lib/v4-predictor";

export const SUPERSPORT_SOURCE = "supersport-causal-csv" as const;
export const SUPERSPORT_CATEGORY = "SUPERSPORT: CAUSAL CSV EP";
export const SUPERSPORT_INSUFFICIENT_CATEGORY = "SUPERSPORT: DATA INSUFFICIENT";
export const SUPERSPORT_UNAVAILABLE_CATEGORY = "SUPERSPORT: UNAVAILABLE";
export const SUPERSPORT_TARGET_PTS = 20;

export type SuperSportField = "xg" | "xga" | "goals" | "goalsConceded";
export type SuperSportFailureReason =
  | "input_unavailable"
  | "fallback_unavailable"
  | "prediction_unavailable";

export interface SuperSportSample {
  matches: number;
  values: Partial<Record<SuperSportField, number>>;
  sampleSizes: Partial<Record<SuperSportField, number>>;
}

/** Public, serialisable provenance; raw history rows stay server-side. */
export interface SuperSportProvenance {
  source: typeof SUPERSPORT_SOURCE;
  csvSource: string;
  csvUrl: string;
  csvSha256: string;
  retrievedAt: string;
  scheduleUrl: string;
  asOf: string;
  lookbackMatches: number;
  minimumCausalMatches: number;
  historyRows: number;
  identityMatchedRows: number;
  excludedIdentityRows: number;
  reasons: string[];
  home: SuperSportSample;
  away: SuperSportSample;
}

/**
 * Index-aligned resolver output. Failure states are retained rather than being
 * collapsed to null, so a CSV outage cannot be mislabeled as missing xG/form.
 */
export interface SuperSportFallbackInput {
  kind: typeof SUPERSPORT_SOURCE;
  status: "ready" | "data_insufficient" | "unavailable";
  fixture: FixtureLite;
  summary: MatchSummary | null;
  stats: CanonicalMatchStats | null;
  home: RollingResult | null;
  away: RollingResult | null;
  provenance: SuperSportProvenance | null;
  reason: SuperSportFailureReason | null;
  /**
   * Exact OpenFootball identities used by the server resolver. Kept on the
   * server-side input (not in public diagnostics) so the prediction boundary
   * can re-check every historical row, including its home/away pairing.
   */
  scheduleIdentities?: readonly string[];
}

export interface SuperSportEpDiagnostics {
  expectedPoints: number;
  outcomeProbability: number;
  exactProbability: number;
  homeMean: number;
  awayMean: number;
  provenance: SuperSportProvenance;
}

export interface SuperSportFallbackDiagnostic {
  status: "data_insufficient" | "unavailable";
  reason: SuperSportFailureReason;
  reasons: string[];
  provenance: SuperSportProvenance | null;
}

export type SuperSportGenerationResult =
  | {
      prediction: Prediction;
      diagnostics: SuperSportEpDiagnostics;
      fallback: null;
    }
  | {
      prediction: null;
      reason: SuperSportFailureReason;
      diagnostics: null;
      fallback: SuperSportFallbackDiagnostic;
    };

export function superSportSample(result: RollingResult): SuperSportSample {
  const values: SuperSportSample["values"] = {};
  const sampleSizes: SuperSportSample["sampleSizes"] = {};
  for (const field of ["xg", "xga", "goals", "goalsConceded"] as const) {
    const value = result.values[field];
    if (typeof value === "number" && Number.isFinite(value)) values[field] = value;
    const count = result.sampleSizes[field];
    if (typeof count === "number" && Number.isFinite(count)) sampleSizes[field] = count;
  }
  return { matches: result.rows.length, values, sampleSizes };
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Keep only the causal form on a summary. In particular, do not spread an
 * ESPN/provider summary here: its attached xG, odds, H2H, lineups, formations,
 * boxscore, injury and weather fields are outside the EP-only contract.
 */
function causalSummary(summary: MatchSummary): MatchSummary {
  return {
    odds: null,
    homeForm: summary.homeForm,
    awayForm: summary.awayForm,
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: null,
    boxscore: null,
    injury: null,
    weather: null,
  };
}

/** Remove provider context that could alter the real-lambda goal prior. */
function causalFixture(fixture: FixtureLite): FixtureLite {
  return {
    ...fixture,
    // leagueSlug is checked as eng.1 before this helper is used. Keep the
    // canonical league label so untrusted status/league text cannot switch the
    // friendly/knockout adjustments in buildRealLambdas.
    leagueName: "Premier League",
    statusDetail: "Scheduled",
    odds: null,
    home: { ...fixture.home, score: null, record: null, form: null },
    away: { ...fixture.away, score: null, record: null, form: null },
  };
}

function failure(
  status: SuperSportFallbackDiagnostic["status"],
  reason: SuperSportFailureReason,
  reasons: string[],
  provenance: SuperSportProvenance | null,
): SuperSportGenerationResult {
  return {
    prediction: null,
    reason,
    diagnostics: null,
    fallback: { status, reason, reasons, provenance },
  };
}

function validRows(
  result: RollingResult,
  team: string,
  kickoff: number,
  asOf: number,
  scheduleIdentities?: readonly string[],
): boolean {
  const cutoff = Math.min(kickoff, asOf);
  const cutoffDay = new Date(cutoff).toISOString().slice(0, 10);
  const normalized = normalizeTeam(team);
  return result.rows.every((row) => {
    if (!row.dateKey || row.dateKey >= cutoffDay || row.kickedAt === null || row.kickedAt >= cutoff) {
      return false;
    }
    if (row.home !== normalized && row.away !== normalized) return false;
    if (scheduleIdentities &&
        !scheduleIdentities.includes(identityKey(row.dateKey, row.home, row.away))) return false;
    if (typeof row.FTHG !== "string" || row.FTHG.trim() === "" ||
        typeof row.FTAG !== "string" || row.FTAG.trim() === "") return false;
    const homeGoals = Number(row.FTHG);
    const awayGoals = Number(row.FTAG);
    return Number.isInteger(homeGoals) && homeGoals >= 0 &&
      Number.isInteger(awayGoals) && awayGoals >= 0;
  });
}

function validForm(
  form: NonNullable<MatchSummary["homeForm"]>,
  result: RollingResult,
  team: string,
): boolean {
  const normalized = normalizeTeam(team);
  if (normalizeTeam(form.teamId) !== normalized || normalizeTeam(form.teamName) !== normalized ||
      form.games.length !== result.rows.length) return false;
  const games = form.games;
  const expectedPoints = games.reduce((sum, game) =>
    sum + (game.result === "W" ? 3 : game.result === "D" ? 1 : 0), 0);
  const goalsFor = games.reduce((sum, game) => sum + game.scoreFor, 0);
  const goalsAgainst = games.reduce((sum, game) => sum + game.scoreAgainst, 0);
  if (form.points !== expectedPoints || form.gfAvg !== goalsFor / games.length ||
      form.gaAvg !== goalsAgainst / games.length) return false;
  return result.rows.every((row, index) => {
    const game = games[index];
    if (!game || row.kickedAt === null) return false;
    const isHome = row.home === normalized;
    const homeGoals = Number(row.FTHG);
    const awayGoals = Number(row.FTAG);
    const scoreFor = isHome ? homeGoals : awayGoals;
    const scoreAgainst = isHome ? awayGoals : homeGoals;
    const opponent = isHome ? row.away : row.home;
    const result = scoreFor > scoreAgainst ? "W" : scoreFor < scoreAgainst ? "L" : "D";
    return game.date === new Date(row.kickedAt).toISOString() &&
      normalizeTeam(game.opponent) === opponent &&
      game.atVs === (isHome ? "H" : "A") &&
      game.scoreFor === scoreFor && game.scoreAgainst === scoreAgainst &&
      game.result === result && Number.isInteger(scoreFor) && Number.isInteger(scoreAgainst);
  });
}

function causalFieldReasons(
  input: SuperSportFallbackInput,
  side: "home" | "away",
  result: RollingResult,
): string[] {
  const reasons: string[] = [];
  const stats = input.stats!;
  const provenance = input.provenance!;
  const metadata = stats.metadata;
  for (const field of ["xg", "xga", "goals", "goalsConceded"] as const) {
    const value = result.values[field];
    const canonicalValue = stats[side][field];
    const count = result.sampleSizes[field] ?? 0;
    const source = metadata.fieldSources?.[side]?.[field];
    const basis = metadata.fieldMeasurementBasis?.[side]?.[field];
    const metadataCount = metadata.fieldSampleSizes?.[side]?.[field];
    if (!finiteNonnegative(value) || !finiteNonnegative(canonicalValue) || value !== canonicalValue) {
      reasons.push(`${side}.${field} is not a finite causal rolling average`);
    }
    if (count < MIN_CAUSAL_MATCHES || metadataCount !== count) {
      reasons.push(`${side}.${field} lacks ${MIN_CAUSAL_MATCHES} attributed causal observations`);
    }
    if (source !== provenance.csvSource || basis !== "rolling_average") {
      reasons.push(`${side}.${field} lacks rolling-average CSV provenance`);
    }
  }
  return reasons;
}

/** Cutoff and fixture failures are operational unavailability, not missing form. */
export function superSportCutoffReasons(
  input: SuperSportFallbackInput,
  evaluationAt: Date = new Date(),
): string[] {
  if (!input.provenance) return ["SuperSport fallback provenance is unavailable"];
  const asOf = Date.parse(input.provenance.asOf);
  const evaluation = evaluationAt.getTime();
  const kickoff = Date.parse(input.fixture.date);
  const reasons: string[] = [];
  if (!Number.isFinite(asOf) || !Number.isFinite(evaluation) || asOf > evaluation) {
    reasons.push("SuperSport fallback cutoff is invalid or in the future");
  }
  if (!Number.isFinite(kickoff) || input.fixture.state !== "pre" || input.fixture.leagueSlug !== "eng.1") {
    reasons.push("SuperSport fallback fixture is not an eligible pre-match EPL fixture");
  } else if (kickoff <= asOf || kickoff <= evaluation) {
    reasons.push("SuperSport fallback kickoff is not after the causal cutoff");
  }
  if (!input.fixture.home.name || !input.fixture.away.name) {
    reasons.push("SuperSport fallback fixture identity is incomplete");
  }
  return reasons;
}

/**
 * Re-check the resolver's causal contract at the prediction boundary. This is
 * intentionally not the V8/V6 market gate: odds are not required and are not
 * used. The full MarketEngine evidence gate remains untouched elsewhere.
 */
export function superSportCausalValidationReasons(
  input: SuperSportFallbackInput,
  evaluationAt: Date = new Date(),
): string[] {
  const reasons = superSportCutoffReasons(input, evaluationAt);
  if (!input.provenance) return reasons;
  const provenance = input.provenance;
  const asOf = Date.parse(provenance.asOf);
  const kickoff = Date.parse(input.fixture.date);
  if (!input.stats || !input.summary || !input.home || !input.away) {
    reasons.push("SuperSport causal xG/form inputs are incomplete");
    return reasons;
  }
  if (!Number.isFinite(asOf) || !Number.isFinite(kickoff)) return reasons;
  if (!input.scheduleIdentities) {
    reasons.push("SuperSport schedule identity validation is unavailable");
  }

  for (const [side, result, team] of [
    ["home", input.home, input.fixture.home.name],
    ["away", input.away, input.fixture.away.name],
  ] as const) {
    reasons.push(...causalEpReasons(result, side));
    if (!validRows(result, team, kickoff, asOf, input.scheduleIdentities)) {
      reasons.push(`${side} contains a row outside the validated causal window or team identity`);
    }
    reasons.push(...causalFieldReasons(input, side, result));
    const form = side === "home" ? input.summary.homeForm : input.summary.awayForm;
    if (!form || form.games.length < MIN_CAUSAL_MATCHES || form.source !== provenance.csvSource ||
        !finiteNonnegative(form.gfAvg) || !finiteNonnegative(form.gaAvg) ||
        !validForm(form, result, team)) {
      reasons.push(`${side} lacks attributed causal result form`);
    } else if (form.games.some((game) => {
      const at = Date.parse(game.date);
      return !Number.isFinite(at) || at >= Math.min(kickoff, asOf) ||
        !Number.isInteger(game.scoreFor) || game.scoreFor < 0 ||
        !Number.isInteger(game.scoreAgainst) || game.scoreAgainst < 0;
    })) {
      reasons.push(`${side} form contains a row outside the causal cutoff`);
    }
  }

  // A summary attached to a live provider, a shot proxy, or a league anchor is
  // not an acceptable substitute for the CSV xG observations.
  const xg = resolveRealXg(causalSummary(input.summary), input.stats, undefined, null);
  if (xg.homeXgSource !== "aggregator" || xg.awayXgSource !== "aggregator" ||
      xg.realHomeXG !== input.stats.home.xg || xg.realAwayXG !== input.stats.away.xg) {
    reasons.push("SuperSport xG did not resolve to the attributed CSV aggregator inputs");
  }
  return reasons;
}

/** Build one SuperSport EP pick without reading or producing betting output. */
export function generateSuperSportPrediction(
  home: string,
  away: string,
  input: SuperSportFallbackInput,
  evaluationAt: Date = new Date(),
): SuperSportGenerationResult {
  if (input.status === "data_insufficient") {
    return failure(
      "data_insufficient",
      "input_unavailable",
      input.provenance?.reasons.length ? input.provenance.reasons : ["Causal xG/form samples are insufficient"],
      input.provenance,
    );
  }
  if (input.status === "unavailable") {
    return failure(
      "unavailable",
      input.reason ?? "fallback_unavailable",
      input.provenance?.reasons.length ? input.provenance.reasons : ["SuperSport causal CSV fallback is unavailable"],
      input.provenance,
    );
  }
  if (input.status !== "ready" || input.kind !== SUPERSPORT_SOURCE || !input.provenance) {
    return failure("unavailable", "fallback_unavailable", ["Invalid SuperSport fallback input"], input.provenance);
  }

  const cutoffReasons = superSportCutoffReasons(input, evaluationAt);
  if (cutoffReasons.length > 0) {
    return failure("unavailable", "fallback_unavailable", cutoffReasons, {
      ...input.provenance,
      reasons: cutoffReasons,
    });
  }
  const causalReasons = superSportCausalValidationReasons(input, evaluationAt);
  if (causalReasons.length > 0) {
    return failure("data_insufficient", "input_unavailable", causalReasons, {
      ...input.provenance,
      reasons: causalReasons,
    });
  }

  try {
    // The live fixture can carry ESPN odds and provider context. Use only the
    // causal form and canonical CSV xG; never let an attached quote or summary
    // field change the EP prior.
    const fixture = causalFixture(input.fixture);
    const summary = causalSummary(input.summary!);
    const real = buildRealLambdas(fixture, summary, undefined, input.stats);
    if (real.marketProbs !== null || !finiteNonnegative(real.lam.homeGoals) ||
        !finiteNonnegative(real.lam.awayGoals)) {
      return failure("unavailable", "prediction_unavailable", ["Real-lambda EP inputs were not market-free"], input.provenance);
    }
    const grid = buildCorrectScoreGrid(real.lam.homeGoals, real.lam.awayGoals);
    const pick = pickMaxExpectedPoints(grid.cells, grid.outcome);
    if (!pick || !Number.isFinite(pick.ep) || !Number.isFinite(pick.outcomeProb) ||
        !Number.isFinite(pick.exactProb)) {
      return failure("unavailable", "prediction_unavailable", ["SuperSport EP grid did not produce a valid scoreline"], input.provenance);
    }
    return {
      prediction: {
        Match: `${home} vs ${away}`,
        Category: SUPERSPORT_CATEGORY,
        Prediction: pick.scoreline,
        Target_Pts: SUPERSPORT_TARGET_PTS,
      },
      diagnostics: {
        expectedPoints: pick.ep,
        outcomeProbability: pick.outcomeProb,
        exactProbability: pick.exactProb,
        homeMean: real.lam.homeGoals,
        awayMean: real.lam.awayGoals,
        provenance: { ...input.provenance, reasons: [] },
      },
      fallback: null,
    };
  } catch {
    return failure("unavailable", "prediction_unavailable", ["SuperSport EP generation failed"], input.provenance);
  }
}

export { LOOKBACK_MATCHES, MIN_CAUSAL_MATCHES };
