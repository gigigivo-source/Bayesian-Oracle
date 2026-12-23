import { createHash } from "node:crypto";
import { commonBookmakerName, isVerifiedBookmakerTrackingKey } from "./accumulatorPricing";
import { isDoubleChanceMarket, isPlayerPropMarket } from "./unsupportedMarkets";
import { normalizeAccumulatorOutcome } from "../settlement/accumulator";
import type { RankingMode } from "./selector";

const VALID_MODES = new Set<RankingMode>(["A", "B", "C", "D"]);
const VALID_SLIP_TYPES = new Set(["highhit", "value"]);
const PLACEHOLDER_BOOK_NAMES = new Set(["book", "bookmaker", "sportsbook", "sports book", "bookie"]);
const MONEY_TOLERANCE = 0.011;
const COMBINED_ODDS_TOLERANCE = 0.005 + Number.EPSILON;

export interface LegacySlipAudit {
  status: unknown;
  totalLegs: unknown;
  wonLegs: unknown;
  lostLegs: unknown;
  voidLegs: unknown;
  combinedOdds: unknown;
  stake: unknown;
  returnAmount: unknown;
  pnl: unknown;
  legResults: unknown;
}

/** The subset of saved_slips needed to assess recovery without guessing. */
export interface LegacySlipRecord {
  id: number;
  name: string;
  slipType: string;
  picks: unknown;
  combinedOdds: unknown;
  combinedProb: unknown;
  stake: unknown;
  status: string;
  rankingMode: string | null;
  /** Null only when the legacy DB schema has no is_pre_match column. */
  isPreMatch: boolean | null;
  preMatchColumnPresent: boolean;
  trackingKey: string | null;
  trackingKeyColumnPresent: boolean;
  createdAt: Date | string;
  audit: LegacySlipAudit | null;
}

export interface RecoverableSlipLeg {
  fixtureId: string;
  marketName: string;
  selection: string;
  bookOdds: number;
  bookProvider: string;
  normalizedBookProvider: string;
  hitRate: number;
}

export interface LegacySlipRecoveryProof {
  bookmaker: string;
  legacyDate: string;
  rankingMode: RankingMode;
  slipType: "highhit" | "value";
  legs: RecoverableSlipLeg[];
  combinedBookOdds: number;
  combinedProbability: number;
  auditChecked: boolean;
  preMatchEvidence: "stored_flag" | "server_key_and_fixture_dates";
}

export type LegacySlipRecoveryAssessment =
  | { eligible: true; proof: LegacySlipRecoveryProof }
  | { eligible: false; reason: string };

function reject(reason: string): LegacySlipRecoveryAssessment {
  return { eligible: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validDecimalOdds(value: unknown): value is number {
  return finiteNumber(value) && value > 1;
}

function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function utcDay(value: Date | string): string | null {
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : null;
}

function closeTo(a: number, b: number, tolerance = MONEY_TOLERANCE): boolean {
  return Math.abs(a - b) <= tolerance;
}

function isValidLegacyAccumulatorKey(value: string): {
  date: string;
  rankingMode: RankingMode;
  slipType: "highhit" | "value";
  name: string;
} | null {
  // Current and already-recognized namespaces are not migration candidates.
  if (isVerifiedBookmakerTrackingKey(value)) return null;
  // Historical server writer key was
  // `accumulator:<UTC-day>:<mode>:<type>:<accumulator-name>` (without the
  // later `:book-v1` suffix). Tracking keys were not accepted from clients.
  const match = /^accumulator:(\d{4}-\d{2}-\d{2}):([ABCD]):(highhit|value):(.+)$/.exec(value);
  if (!match || !validDay(match[1])) return null;
  const rankingMode = match[2] as RankingMode;
  const slipType = match[3] as "highhit" | "value";
  if (!VALID_MODES.has(rankingMode) || !VALID_SLIP_TYPES.has(slipType)) return null;
  return { date: match[1], rankingMode, slipType, name: match[4] };
}

function auditFailure(
  row: LegacySlipRecord,
  legs: RecoverableSlipLeg[],
  fullOddsProduct: number,
): string | null {
  const audit = row.audit;
  if (!audit) {
    // Pending/lost rows retain the original combined quote, so the saved value
    // can still be checked directly. Settled wins/voids may have had that field
    // rewritten to effective odds; without the immutable settlement audit we
    // cannot prove the original/effective price and therefore fail closed.
    if (row.status === "won" || row.status === "void") return "settlement_audit_required";
    if ((row.status === "pending" || row.status === "lost") &&
        (!validDecimalOdds(row.combinedOdds) || !closeTo(row.combinedOdds, fullOddsProduct, COMBINED_ODDS_TOLERANCE))) {
      return "combined_odds_do_not_match_leg_quotes";
    }
    return null;
  }

  if (!(["won", "lost", "void"] as const).includes(row.status as "won" | "lost" | "void")) {
    return "settlement_audit_on_unsettled_or_unknown_slip";
  }
  if (audit.status !== row.status) return "settlement_audit_status_mismatch";
  if (!Number.isInteger(audit.totalLegs) || audit.totalLegs !== legs.length) return "settlement_audit_leg_count_mismatch";
  if (!Array.isArray(audit.legResults) || audit.legResults.length !== legs.length) return "settlement_audit_legs_missing";
  if (!finiteNumber(row.stake) || row.stake < 0 || !finiteNumber(audit.stake) || !closeTo(audit.stake, row.stake)) {
    return "settlement_audit_stake_mismatch";
  }
  if (!finiteNumber(audit.combinedOdds) || !finiteNumber(audit.returnAmount) || !finiteNumber(audit.pnl)) {
    return "settlement_audit_cashflow_missing";
  }

  const outcomes: Array<"won" | "lost" | "void" | "pending"> = [];
  for (let index = 0; index < legs.length; index++) {
    const stored = audit.legResults[index];
    const leg = legs[index];
    if (!isRecord(stored)) return "settlement_audit_leg_invalid";
    if (
      stored.oddsSource !== "book" ||
      commonBookmakerName([typeof stored.bookProvider === "string" ? stored.bookProvider : null]) !== leg.normalizedBookProvider ||
      stored.marketName !== leg.marketName ||
      stored.selection !== leg.selection ||
      stored.fixtureId !== leg.fixtureId
    ) return "settlement_audit_quote_mismatch";

    const storedBookOdds = stored.bookOdds ?? stored.odds;
    if (!validDecimalOdds(storedBookOdds) || !closeTo(storedBookOdds, leg.bookOdds, 1e-6)) {
      return "settlement_audit_quote_mismatch";
    }
    if (stored.odds !== undefined && stored.odds !== null &&
        (!validDecimalOdds(stored.odds) || !closeTo(stored.odds, leg.bookOdds, 1e-6))) {
      return "settlement_audit_quote_mismatch";
    }

    const outcome = normalizeAccumulatorOutcome(stored.outcome);
    if (outcome === null || outcome === "pending" && row.status === "won") {
      return "settlement_audit_outcome_invalid";
    }
    outcomes.push(outcome);
  }

  const wonLegs = outcomes.filter((outcome) => outcome === "won").length;
  const lostLegs = outcomes.filter((outcome) => outcome === "lost").length;
  const voidLegs = outcomes.filter((outcome) => outcome === "void").length;
  if (
    !Number.isInteger(audit.wonLegs) || audit.wonLegs !== wonLegs ||
    !Number.isInteger(audit.lostLegs) || audit.lostLegs !== lostLegs ||
    !Number.isInteger(audit.voidLegs) || audit.voidLegs !== voidLegs
  ) return "settlement_audit_outcome_count_mismatch";

  if (row.status === "won") {
    if (wonLegs < 1 || lostLegs > 0 || outcomes.includes("pending")) return "settlement_audit_outcome_status_mismatch";
    const effectiveOdds = legs.reduce((product, leg, index) =>
      outcomes[index] === "void" ? product : product * leg.bookOdds, 1);
    if (!Number.isFinite(effectiveOdds) || !closeTo(audit.combinedOdds, effectiveOdds, COMBINED_ODDS_TOLERANCE) ||
        !validDecimalOdds(row.combinedOdds) || !closeTo(row.combinedOdds, effectiveOdds, COMBINED_ODDS_TOLERANCE)) {
      return "settlement_audit_effective_odds_mismatch";
    }
    const expectedReturn = row.stake * effectiveOdds;
    if (!closeTo(audit.returnAmount, expectedReturn) || !closeTo(audit.pnl, expectedReturn - row.stake)) {
      return "settlement_audit_cashflow_mismatch";
    }
  } else if (row.status === "lost") {
    if (lostLegs < 1 || !closeTo(audit.combinedOdds, fullOddsProduct, COMBINED_ODDS_TOLERANCE) ||
        !validDecimalOdds(row.combinedOdds) || !closeTo(row.combinedOdds, fullOddsProduct, COMBINED_ODDS_TOLERANCE)) {
      return "settlement_audit_effective_odds_mismatch";
    }
    if (!closeTo(audit.returnAmount, 0) || !closeTo(audit.pnl, -row.stake)) {
      return "settlement_audit_cashflow_mismatch";
    }
  } else {
    if (wonLegs !== 0 || lostLegs !== 0 || voidLegs !== legs.length || outcomes.includes("pending")) {
      return "settlement_audit_outcome_status_mismatch";
    }
    if (!closeTo(audit.combinedOdds, 1) || !closeTo(row.combinedOdds as number, 1)) {
      return "settlement_audit_effective_odds_mismatch";
    }
    if (!closeTo(audit.returnAmount, row.stake) || !closeTo(audit.pnl, 0)) {
      return "settlement_audit_cashflow_mismatch";
    }
  }
  return null;
}

/**
 * Approve only old server-generated accumulator rows whose original quote
 * lineage is still present and internally consistent. A caller-supplied or
 * null tracking key is intentionally insufficient: those rows remain
 * unverified even if their JSON happens to look plausible.
 */
export function assessLegacySlipForRecovery(row: LegacySlipRecord): LegacySlipRecoveryAssessment {
  if (!Number.isInteger(row.id) || row.id <= 0) return reject("invalid_slip_id");
  if (!row.trackingKeyColumnPresent) return reject("tracking_key_column_missing_no_server_lineage");
  if (typeof row.trackingKey !== "string" || row.trackingKey.trim() === "") return reject("missing_server_tracking_key");

  const legacyKey = isValidLegacyAccumulatorKey(row.trackingKey);
  if (!legacyKey) return reject("not_a_supported_legacy_server_key");
  if (row.preMatchColumnPresent && row.isPreMatch !== true) return reject("not_marked_pre_match");
  if (row.rankingMode !== legacyKey.rankingMode) return reject("ranking_mode_mismatch");
  if (row.slipType !== legacyKey.slipType) return reject("slip_type_mismatch");
  if (row.name !== `${legacyKey.name} · ${legacyKey.date}`) return reject("slip_name_does_not_match_server_key");
  if (utcDay(row.createdAt) !== legacyKey.date) return reject("created_at_does_not_match_server_key_date");
  if (!["pending", "won", "lost", "void"].includes(row.status)) return reject("unknown_slip_status");

  const mode = row.rankingMode;
  if (mode === null || !VALID_MODES.has(mode as RankingMode)) return reject("invalid_ranking_mode");
  if (!Array.isArray(row.picks) || row.picks.length < 2 || row.picks.length > 12) return reject("invalid_leg_count");

  const legs: RecoverableSlipLeg[] = [];
  const providers: string[] = [];
  const fixtureIds = new Set<string>();
  let combinedBookOdds = 1;
  let combinedProbability = 1;

  for (const [index, rawLeg] of row.picks.entries()) {
    if (!isRecord(rawLeg)) return reject(`leg_${index + 1}_is_not_an_object`);
    const fixtureId = nonEmptyString(rawLeg.fixtureId);
    const leagueSlug = nonEmptyString(rawLeg.leagueSlug);
    const date = rawLeg.date;
    const marketName = nonEmptyString(rawLeg.marketName);
    const selection = nonEmptyString(rawLeg.selection);
    const provider = nonEmptyString(rawLeg.bookProvider);
    const hitRate = rawLeg.hitRate;

    if (!fixtureId || !leagueSlug || !validDay(date) || !marketName || !selection) {
      return reject(`leg_${index + 1}_missing_fixture_or_market_identity`);
    }
    if (!row.preMatchColumnPresent && date < legacyKey.date) {
      return reject(`leg_${index + 1}_date_precedes_server_key_day`);
    }
    if (fixtureIds.has(fixtureId)) return reject(`leg_${index + 1}_duplicates_a_fixture`);
    fixtureIds.add(fixtureId);
    if (isDoubleChanceMarket(marketName)) return reject(`leg_${index + 1}_uses_withheld_double_chance`);
    if (isPlayerPropMarket(marketName)) return reject(`leg_${index + 1}_uses_player_prop`);
    if (rawLeg.rankingMode !== mode) return reject(`leg_${index + 1}_ranking_mode_mismatch`);
    if (rawLeg.oddsSource !== "book") return reject(`leg_${index + 1}_is_not_tagged_as_a_direct_book_quote`);
    if (!validDecimalOdds(rawLeg.bookOdds)) return reject(`leg_${index + 1}_has_no_valid_book_odds`);
    if (rawLeg.odds !== undefined && rawLeg.odds !== null &&
        (!validDecimalOdds(rawLeg.odds) || !closeTo(rawLeg.odds, rawLeg.bookOdds, 1e-6))) {
      return reject(`leg_${index + 1}_odds_fields_conflict`);
    }
    if (!provider || PLACEHOLDER_BOOK_NAMES.has(provider.toLowerCase())) {
      return reject(`leg_${index + 1}_has_no_named_book_provider`);
    }
    const normalizedBookProvider = commonBookmakerName([provider]);
    if (!normalizedBookProvider) return reject(`leg_${index + 1}_provider_is_aggregate_or_placeholder`);
    if (!finiteNumber(hitRate) || hitRate <= 0 || hitRate > 1) return reject(`leg_${index + 1}_has_invalid_model_probability`);

    combinedBookOdds *= rawLeg.bookOdds;
    combinedProbability *= hitRate;
    if (!Number.isFinite(combinedBookOdds) || !Number.isFinite(combinedProbability)) {
      return reject("combined_values_overflowed");
    }
    providers.push(provider);
    legs.push({
      fixtureId,
      marketName,
      selection,
      bookOdds: rawLeg.bookOdds,
      bookProvider: provider,
      normalizedBookProvider,
      hitRate,
    });
  }

  const bookmaker = commonBookmakerName(providers);
  if (!bookmaker) return reject("legs_do_not_share_one_named_bookmaker");
  if (!finiteNumber(row.combinedProb) || row.combinedProb <= 0 || row.combinedProb > 1 ||
      !closeTo(row.combinedProb, combinedProbability, 1e-8)) {
    return reject("saved_combined_probability_does_not_match_legs");
  }

  const auditReason = auditFailure(row, legs, combinedBookOdds);
  if (auditReason) return reject(auditReason);

  if (row.status === "pending" || row.status === "lost") {
    if (!validDecimalOdds(row.combinedOdds)) return reject("invalid_saved_combined_odds");
    if (!closeTo(row.combinedOdds, combinedBookOdds, COMBINED_ODDS_TOLERANCE)) {
      return reject("saved_combined_odds_do_not_match_leg_quotes");
    }
  }

  return {
    eligible: true,
    proof: {
      bookmaker,
      legacyDate: legacyKey.date,
      rankingMode: mode as RankingMode,
      slipType: legacyKey.slipType,
      legs,
      combinedBookOdds,
      combinedProbability,
      auditChecked: row.audit !== null,
      preMatchEvidence: row.preMatchColumnPresent ? "stored_flag" : "server_key_and_fixture_dates",
    },
  };
}

/**
 * The marker is namespaced with the slip id and a digest of the evidence so
 * re-runs are deterministic and cannot collide with another slip's key.
 */
export function buildLegacySlipRecoveryTrackingKey(
  row: LegacySlipRecord,
  proof: LegacySlipRecoveryProof,
): string {
  const evidence = JSON.stringify({
    id: row.id,
    legacyTrackingKey: row.trackingKey,
    bookmaker: proof.bookmaker,
    legs: proof.legs.map((leg) => [leg.fixtureId, leg.marketName, leg.selection, leg.bookOdds]),
  });
  const digest = createHash("sha256").update(evidence).digest("hex").slice(0, 20);
  return `book-v1:legacy-recovered:${row.id}:${digest}`;
}
