// ĞIGI GIVØ — Settlement evaluation for football (soccer) markets.
//
// Thin orchestration layer over the MARKET REGISTRY
// (src/lib/engine/registry.ts): this module owns the settlement API, the
// 24h no-stats grace window, and the outcome vocabulary — the actual
// HIT/MISS/VOID logic for every market lives in the registry's `evaluate()`
// kernel. A leg carrying a stable `marketId` dispatches straight to its
// registry entry; older legs resolve through the entry matchers on
// name + selection. Unknown markets stay PENDING (escalated to VOID no-data
// by `finalizeSettlementEvaluation` once the grace window elapses) — never
// guessed from the score.

import type { CanonicalMatchStats } from "../data/types";
import {
  resolveMarketDefinition,
  registryStatsFromCanonical,
  type GoalEvent,
  type RegistryResult,
} from "../engine/registry";

export type { GoalEvent } from "../engine/registry";

// ─── Outcome vocabulary ───────────────────────────────────────────────────────

export type LegOutcome = "won" | "lost" | "void" | "pending";

/**
 * Result of a settlement evaluation carrying the VOID *reason* alongside the
 * outcome. `push` distinguishes a line-push refund (actual value landed
 * exactly on the line — WIN/LOSS/VOID vocabulary: PUSH) from a data-
 * unavailability void (`reason: "no-data"` — no source ever provided the stat).
 */
export interface LegEvaluation {
  outcome: LegOutcome;
  /** True when a "void" is really a PUSH: the line was hit exactly. */
  push: boolean;
  /** Present on data-unavailability voids — drives the "VOID (no stats)" label. */
  reason?: "no-data";
}

// ─── Match + leg shapes ───────────────────────────────────────────────────────

export interface MatchResult {
  eventId: string;
  leagueSlug: string;
  date: string;
  homeName: string;
  awayName: string;
  homeScore: number;
  awayScore: number;
  /** Trusted feed that supplied these final scores, when known. */
  resultSource?: string;
  /**
   * Exact kickoff timestamp (full ISO, e.g. "2026-08-21T19:00:00Z") when the
   * result provider knows it. The 24h stats-void grace is measured from the
   * estimated final whistle; without a kickoff time the provider falls back
   * to the end of the match DATE (UTC), which only ever delays the void —
   * never accelerates it.
   */
  kickoffAt?: string;
  /**
   * Real goal events with timestamps, ordered by the provider. When present,
   * Consecutive Goals legs are settled exactly from the goal sequence; when
   * absent on a finished match the leg waits for late-arriving feed data for
   * the duration of the settlement grace window, then resolves VOID (stake
   * returned) — never guessed from the final score alone.
   */
  goals?: GoalEvent[];
  /**
   * First-half score derived from the event timeline (Phase 2). Supplies the
   * 1H/2H O/U lines when the canonical stats carry no half split; absent on
   * results that were never enriched with a trusted feed.
   */
  halftime?: { home: number; away: number } | null;
}

// ─── Late-arriving stats: the 24-hour settlement grace window ────────────────
//
// Boxscore data (corners, cards, shots, throw-ins …) can land minutes to hours
// after the final whistle, and some providers publish it only the next day.
// A market whose stat is not yet obtainable therefore stays PENDING while the
// match is younger than STATS_SETTLEMENT_GRACE_HOURS; once the grace window has
// elapsed, NO future run can be expected to produce the data, and the market
// is resolved VOID (stake returned). This is what prevents stats markets from
// being stuck PENDING indefinitely on finished matches.

/** Hours a finished match stays eligible for late-arriving stats. */
export const STATS_SETTLEMENT_GRACE_HOURS = 24;

const GRACE_MS = STATS_SETTLEMENT_GRACE_HOURS * 3_600_000;

/** Rough full-match duration (kickoff → final whistle incl. stoppage time). */
const MATCH_DURATION_MS = 130 * 60_000;

/**
 * Estimated final-whistle timestamp (unix ms) of a finished match.
 *   · exact kickoff known  → kickoff + match duration
 *   · date-only (YYYY-MM-DD) → end of that UTC day (conservative)
 *   · unparseable          → null (grace can never elapse → stays PENDING)
 */
export function matchFinishedAtMs(result: Pick<MatchResult, "date" | "kickoffAt">): number | null {
  const raw = (result.kickoffAt ?? "").trim();
  if (raw) {
    const t = Date.parse(raw);
    if (!Number.isNaN(t)) return t + MATCH_DURATION_MS;
  }
  const day = (result.date ?? "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return Date.parse(`${day}T23:59:59Z`);
  const t = Date.parse(result.date ?? "");
  return Number.isNaN(t) ? null : t + MATCH_DURATION_MS;
}

/**
 * True when the match finished far enough ago that missing data is treated as
 * final and unresolvable legs may be VOIDed. Null/undefined results (match not
 * even finished anywhere) NEVER count as elapsed — those legs stay PENDING,
 * which is the correct status for "match not finished yet".
 */
export function statsGraceElapsed(
  result: Pick<MatchResult, "date" | "kickoffAt"> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!result) return false;
  const finishedAt = matchFinishedAtMs(result);
  return finishedAt !== null && nowMs - finishedAt > GRACE_MS;
}

export interface SettlementLeg {
  /** Stable registry id when the capture stored it (new captures). */
  marketId?: string | null;
  marketName?: string | null;
  selection?: string | null;
}

// ─── Core: dispatch through the market registry ──────────────────────────────

/** The final score is always known; stats are not. */
function toRegistryResult(result: MatchResult): RegistryResult {
  return {
    homeName: result.homeName,
    awayName: result.awayName,
    homeScore: result.homeScore,
    awayScore: result.awayScore,
    goals: result.goals,
    halftime: result.halftime ?? null,
  };
}

/** Shared implementation behind evaluateLeg / evaluateLegDetailed. */
function evaluateLegCore(
  leg: SettlementLeg,
  result: MatchResult,
  stats: CanonicalMatchStats | null | undefined,
  graceElapsed: boolean,
): LegEvaluation {
  const rawMarket = leg.marketName?.trim() ?? "";
  const rawSelection = leg.selection?.trim() ?? "";
  if (!rawMarket || !rawSelection) return { outcome: "pending", push: false };

  const registryResult = toRegistryResult(result);
  const definition = resolveMarketDefinition(
    { marketId: leg.marketId ?? null, marketName: rawMarket, selection: rawSelection },
    registryResult,
  );
  // Unknown market: pending inside the window; finalizeSettlementEvaluation
  // escalates it to VOID (no-data) once the grace window has elapsed.
  if (!definition) return { outcome: "pending", push: false };

  const evaluation = definition.evaluate(
    registryStatsFromCanonical(stats),
    registryResult,
    {
      marketName: rawMarket,
      selection: rawSelection,
      marketId: leg.marketId ?? null,
      graceElapsed,
    },
  );
  // The registry vocabulary is this module's vocabulary (won/lost/void/pending,
  // push flag, no-data reason) — pass it through unchanged.
  return { outcome: evaluation.outcome, push: evaluation.push, reason: evaluation.reason };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Escalate a STILL-pending evaluation on a match whose stats grace window has
 * elapsed: the data needed to resolve the market does not exist anywhere, so
 * the market resolves VOID (stake returned) instead of rotting in PENDING.
 * Within the window, or without a finished match result, the leg stays
 * PENDING — late boxscores can still arrive (or the game has not finished).
 */
export function finalizeSettlementEvaluation(
  evaluation: LegEvaluation,
  result: Pick<MatchResult, "date" | "kickoffAt"> | null | undefined,
  nowMs: number = Date.now(),
): LegEvaluation {
  if (evaluation.outcome === "pending" && statsGraceElapsed(result, nowMs)) {
    return { outcome: "void", push: false, reason: "no-data" };
  }
  return evaluation;
}

/** Full settlement evaluation: outcome + PUSH/VOID distinction + grace escalation. */
export function evaluateLegDetailed(
  leg: SettlementLeg,
  result: MatchResult,
  stats?: CanonicalMatchStats | null,
  options: { nowMs?: number } = {},
): LegEvaluation {
  const nowMs = options.nowMs ?? Date.now();
  const graceElapsed = statsGraceElapsed(result, nowMs);
  return finalizeSettlementEvaluation(
    evaluateLegCore(leg, result, stats, graceElapsed),
    result,
    nowMs,
  );
}

/** Evaluate a football betting leg from a final score (and, when supplied, the
 *  match's canonical stats). Stat-based markets that cannot be resolved from
 *  real stats remain pending — they must never be guessed from score data.
 *  Settlement orchestrators should prefer `evaluateLegDetailed`, which also
 *  reports line-pushes and voids pendings once the 24h grace has elapsed. */
export function evaluateLeg(
  leg: SettlementLeg,
  result: MatchResult,
  stats?: CanonicalMatchStats | null,
): LegOutcome {
  return evaluateLegCore(leg, result, stats, statsGraceElapsed(result)).outcome;
}

/** Compatibility alias used by older verification code. */
export const evaluatePick = evaluateLeg;

/**
 * Binary accountability: every FINAL stored pick grade is HIT or MISS.
 *
 * The kernel keeps its internal `won | lost | void | pending` vocabulary —
 * void carries WHY (line-push vs no-data grace) for logs and provenance —
 * but every write path maps through here before storing a grade:
 *
 *   won               → HIT
 *   lost              → MISS
 *   void (push/no-data/determinable) → MISS
 *   pending           → PENDING (transient only: result not yet in, or inside
 *                       the stats grace window — every escalation path
 *                       (grace, 48h watchdog, historical backfill) terminates
 *                       it as MISS, never VOID)
 *
 * Restores the original engine contract (initial commit's `settlePick` /
 * `evaluateFinishedMatch`, which could only ever emit HIT or MISS) after the
 * settlement refactors introduced the VOID/PUSH storage vocabulary.
 */
export function toBinaryPickLabel(evaluation: {
  outcome: LegOutcome;
  push?: boolean;
}): "HIT" | "MISS" | "PENDING" {
  if (evaluation.outcome === "won") return "HIT";
  if (evaluation.outcome === "pending") return "PENDING";
  return "MISS";
}
