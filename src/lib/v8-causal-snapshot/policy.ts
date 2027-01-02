import { normalizeBookmakerLabel } from "@/lib/bookmakerIdentity";
import { isRealBookmakerName, sameTeam } from "@/lib/market-odds";
import {
  validV8MarketProvenance,
  validV8StoredCausalObservationTimes,
} from "@/lib/v8-predictor-provenance";
import { fixtureKickoffsMatch, type RealBookOdds } from "@/lib/va/realOddsFetcher";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import {
  V8_QUOTE_DRIFT_TOLERANCE,
  type V8QuoteCheck,
  type V8SnapshotDraft,
  type V8SnapshotPayload,
  type V8SnapshotRow,
} from "./types";

export { V8_QUOTE_DRIFT_TOLERANCE } from "./types";

export const V8_SNAPSHOT_REFRESH_MS = 60 * 60_000;
export const V8_SNAPSHOT_LOCK_LEAD_MS = 60 * 60_000;
export const V8_QUOTE_CACHE_TTL_MS = 30_000;

export interface SlateTiming {
  earliestKickoffAt: string;
  cutoffAt: string;
}

function isoTime(value: number): string | null {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function fixtureCutoffMs(kickoffAt: string): number {
  const kickoffMs = Date.parse(kickoffAt);
  return Number.isFinite(kickoffMs) ? kickoffMs - V8_SNAPSHOT_LOCK_LEAD_MS : Number.NaN;
}

/** Each fixture locks at its own kickoff minus the causal lead time. */
export function fixtureCutoffAt(kickoffAt: string): string | null {
  return isoTime(fixtureCutoffMs(kickoffAt));
}

/** Invalid or missing time fails closed rather than unlocking a fixture. */
export function isFixtureLocked(kickoffAt: string, nowMs: number): boolean {
  const cutoffMs = fixtureCutoffMs(kickoffAt);
  return !Number.isFinite(cutoffMs) || !Number.isFinite(nowMs) || nowMs >= cutoffMs;
}

/**
 * The common-slate lock is derived from the earliest valid kickoff, never from
 * the first array element. Any invalid kickoff makes the slate unactionable
 * rather than silently choosing a later fixture.
 */
export function slateTiming(
  fixtures: readonly { date: string }[],
): SlateTiming | null {
  if (fixtures.length === 0) return null;
  const kickoffs = fixtures.map((fixture) => Date.parse(fixture.date));
  if (kickoffs.some((value) => !Number.isFinite(value))) return null;
  const earliest = Math.min(...kickoffs);
  const cutoff = earliest - V8_SNAPSHOT_LOCK_LEAD_MS;
  const earliestKickoffAt = isoTime(earliest);
  const cutoffAt = isoTime(cutoff);
  return earliestKickoffAt && cutoffAt ? { earliestKickoffAt, cutoffAt } : null;
}

export function causalSnapshotKey(
  season: string,
  week: number,
  leagueSlug = "eng.1",
): string | null {
  if (!season.trim() || !Number.isInteger(week) || week < 1 || week > 38 || !leagueSlug.trim()) {
    return null;
  }
  return `${season}:${leagueSlug}:MW${week}:v8`;
}

export type SnapshotDecision = "serve" | "refresh" | "unavailable";

/**
 * Decide whether an existing version can be served. Once the cutoff has passed,
 * a valid version is served immutably and no new generation is allowed. A
 * schedule change invalidates the old common cutoff instead of allowing
 * post-cutoff inputs to masquerade as causal ones.
 */
export function snapshotDecision(
  payload: Pick<V8SnapshotPayload, "generatedAt" | "cutoffAt" | "earliestKickoffAt">,
  nowMs: number,
  currentCutoffMs: number,
): SnapshotDecision {
  const generatedMs = Date.parse(payload.generatedAt);
  const cutoffMs = Date.parse(payload.cutoffAt);
  const earliestMs = Date.parse(payload.earliestKickoffAt);
  if (![generatedMs, cutoffMs, earliestMs, nowMs, currentCutoffMs].every(Number.isFinite)) {
    return "unavailable";
  }
  if (generatedMs >= cutoffMs || cutoffMs !== earliestMs - V8_SNAPSHOT_LOCK_LEAD_MS) {
    return "unavailable";
  }
  // A reschedule changes the scientific boundary. Do not serve an old version
  // under a new cutoff; the caller may generate only while that new cutoff is
  // still in the future.
  if (cutoffMs !== currentCutoffMs) {
    return nowMs < currentCutoffMs ? "refresh" : "unavailable";
  }
  if (nowMs >= cutoffMs) return "serve";
  if (nowMs < generatedMs) return "unavailable";
  return nowMs - generatedMs < V8_SNAPSHOT_REFRESH_MS ? "serve" : "refresh";
}

function validProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1;
}

function validMarket(market: V6LiveMarket | null): market is V6LiveMarket {
  return validV8MarketProvenance(market);
}

/**
 * Validate the publication boundary independently of the provider adapter.
 * Ready rows must have a complete same-book line and every retained causal
 * observation must precede both the lock and the immutable version timestamp.
 */
export function validateSnapshotDraft(
  draft: V8SnapshotDraft,
  timing: SlateTiming,
  generatedAt: Date,
): string | null {
  if (!draft || typeof draft !== "object" || !Array.isArray(draft.rows) ||
      !draft.causalObservedAt || typeof draft.causalObservedAt !== "object" ||
      Array.isArray(draft.causalObservedAt)) {
    return "invalid_snapshot_draft";
  }
  if (!timing || !(generatedAt instanceof Date)) return "invalid_snapshot_generation_time";
  const generatedMs = generatedAt.getTime();
  const cutoffMs = Date.parse(timing.cutoffAt);
  const earliestMs = Date.parse(timing.earliestKickoffAt);
  if (!Number.isFinite(generatedMs) || !Number.isFinite(cutoffMs) ||
      !Number.isFinite(earliestMs) || generatedMs >= cutoffMs ||
      cutoffMs !== earliestMs - V8_SNAPSHOT_LOCK_LEAD_MS) {
    return "snapshot_generation_crossed_lock";
  }
  if (draft.rows.length === 0) return "empty_snapshot";
  const fixtureIds = new Set<string>();
  for (const row of draft.rows) {
    if (!row || typeof row !== "object" || typeof row.fixtureId !== "string" ||
        !row.fixtureId.trim() || fixtureIds.has(row.fixtureId)) {
      return "invalid_fixture_identity";
    }
    fixtureIds.add(row.fixtureId);
    if (typeof row.kickoffAt !== "string" || !Number.isFinite(Date.parse(row.kickoffAt))) {
      return "invalid_fixture_kickoff";
    }
    if (typeof row.leagueSlug !== "string" || !row.leagueSlug.trim() ||
        !row.home || typeof row.home.name !== "string" || !row.home.name.trim() ||
        !row.away || typeof row.away.name !== "string" || !row.away.name.trim() ||
        !["pre", "in", "post"].includes(row.state)) {
      return "invalid_fixture_identity";
    }
    if (row.actual !== null && (!Array.isArray(row.actual) || row.actual.length !== 2 ||
        !row.actual.every((score) => Number.isSafeInteger(score) && score >= 0))) {
      return "invalid_fixture_result";
    }
    if (row.status !== "ready" && row.status !== "data_insufficient" &&
        row.status !== "unavailable" && row.status !== "suppressed") {
      return "invalid_snapshot_status";
    }
    if (row.form?.home !== null || row.form?.away !== null) return "invalid_form_provenance";
    if (row.status === "ready" && (!row.prediction || !validMarket(row.market))) {
      return "ready_row_without_causal_market";
    }
    if (row.status !== "ready" && row.prediction !== null) return "non_ready_row_has_prediction";
    if (typeof row.category !== "string" || !row.category.startsWith("V8:")) {
      return "invalid_v8_category";
    }
    if (row.status === "ready" &&
        (typeof row.prediction !== "string" || !/^\d+-\d+$/.test(row.prediction))) {
      return "invalid_v8_prediction";
    }
    if (!Number.isSafeInteger(row.targetPts) || row.targetPts < 0 ||
        (row.status !== "ready" && row.targetPts !== 0)) {
      return "invalid_target_points";
    }
    if (row.status === "ready" && row.insufficientReason !== null) {
      return "invalid_snapshot_status";
    }
    if (!row.marketDiagnostics || row.marketDiagnostics.fixtureId !== row.fixtureId ||
        (row.status === "ready" && row.marketDiagnostics.selectedBookmaker !== row.market?.bookmaker)) {
      return "invalid_market_provenance";
    }
    const observations = draft.causalObservedAt[row.fixtureId] ?? [];
    if (!Array.isArray(observations)) return "invalid_causal_observations";
    if (row.status === "ready" && observations.length === 0) return "missing_causal_observations";
    for (const observed of observations) {
      const observedMs = typeof observed === "string" ? Date.parse(observed) : Number.NaN;
      if (!Number.isFinite(observedMs) || observedMs >= cutoffMs || observedMs > generatedMs) {
        return "non_causal_observation_retained";
      }
    }
    if (row.market) {
      const observedMs = Date.parse(row.market.observedAt);
      if (!validMarket(row.market) || observedMs >= cutoffMs || observedMs > generatedMs) {
        return "non_causal_market_retained";
      }
    }
    if (row.market && !observations.includes(row.market.observedAt)) {
      return "missing_market_observation";
    }
    if (row.status === "ready" &&
        !validV8StoredCausalObservationTimes(observations, row.market?.observedAt)) {
      // A market receipt alone is not evidence for the ten causal feature
      // observations. Invalidate old/incomplete snapshots instead of serving
      // their scorelines after the cutoff.
      return "incomplete_causal_observations";
    }
  }
  if (Object.keys(draft.causalObservedAt).some((id) => !fixtureIds.has(id))) {
    return "invalid_causal_observations";
  }
  return null;
}

/**
 * Validate a persisted payload before either public serving or quote lookup.
 * The database payload is untrusted input even when its TypeScript type says
 * V8SnapshotPayload: older rows may predate the complete causal-audit contract.
 */
export function validateSnapshotPayload(payload: V8SnapshotPayload): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      payload.schemaVersion !== 1 ||
      !Number.isInteger(payload.week) || payload.week < 1 || payload.week > 38 ||
      typeof payload.season !== "string" || !payload.season.trim() ||
      typeof payload.leagueSlug !== "string" || !payload.leagueSlug.trim()) {
    return "invalid_snapshot_payload";
  }
  const draft: V8SnapshotDraft = {
    rows: payload.rows,
    causalObservedAt: payload.causalObservedAt,
    settlement: { fixtures: [], predictions: [], actuals: [] },
  };
  return validateSnapshotDraft(draft, {
    earliestKickoffAt: payload.earliestKickoffAt,
    cutoffAt: payload.cutoffAt,
  }, new Date(payload.generatedAt));
}

/** Exact-score picks map to their 1X2 outcome only for the quote warning. */
export function exactScoreSelection(
  scoreline: string | null,
): "Home" | "Draw" | "Away" | null {
  if (!scoreline) return null;
  const match = /^(\d+)-(\d+)$/.exec(scoreline.trim());
  if (!match) return null;
  const home = Number(match[1]);
  const away = Number(match[2]);
  if (!Number.isSafeInteger(home) || !Number.isSafeInteger(away)) return null;
  return home > away ? "Home" : home < away ? "Away" : "Draw";
}

/** Vig-free probabilities for a complete, valid same-book 1X2 line. */
export function normalizedMarketProbabilities(
  home: number,
  draw: number,
  away: number,
): [number, number, number] | null {
  if (![home, draw, away].every((odd) => Number.isFinite(odd) && odd > 1)) return null;
  const inverse: [number, number, number] = [1 / home, 1 / draw, 1 / away];
  const overround = inverse[0] + inverse[1] + inverse[2];
  // This is the same market-integrity boundary used by V6/V8 intake.
  if (!Number.isFinite(overround) || overround <= 1 || overround > 1.30) return null;
  return [inverse[0] / overround, inverse[1] / overround, inverse[2] / overround];
}

export function relativeProbabilityDrift(
  snapshotProbability: number,
  liveProbability: number,
): number | null {
  if (!validProbability(snapshotProbability) || !validProbability(liveProbability)) return null;
  return Math.abs(liveProbability - snapshotProbability) / snapshotProbability;
}

interface LiveBookLine {
  home?: number;
  draw?: number;
  away?: number;
  invalid: boolean;
  unavailableReason?: "different_bookmaker_quote_unavailable" | "same_bookmaker_h2h_market_unavailable";
}

function liveBookLine(
  row: V8SnapshotRow,
  rows: readonly RealBookOdds[],
): LiveBookLine | null {
  const bookmakerKey = normalizeBookmakerLabel(row.market?.bookmaker ?? "");
  if (!bookmakerKey || !row.market || !isRealBookmakerName(row.market.bookmaker)) return null;

  // Identify the fixture first, then diagnose the live lookup. Derive a
  // comparison key without rewriting the frozen exact label; canonicalize the
  // live label case-insensitively for the same-book comparison.
  const fixtureRows = rows.filter((quote) =>
    fixtureKickoffsMatch(row.kickoffAt, quote.fixtureKickoff) &&
    sameTeam(quote.fixtureHome, row.home.name) &&
    sameTeam(quote.fixtureAway, row.away.name)
  );
  const bookRows = fixtureRows.filter((quote) =>
    normalizeBookmakerLabel(quote.bookmaker) === bookmakerKey
  );
  if (bookRows.length === 0) {
    return fixtureRows.length > 0
      ? { invalid: true, unavailableReason: "different_bookmaker_quote_unavailable" }
      : null;
  }
  const h2hRows = bookRows.filter((quote) => quote.marketLabel === "h2h" && quote.line === null);
  if (h2hRows.length === 0) {
    return { invalid: true, unavailableReason: "same_bookmaker_h2h_market_unavailable" };
  }

  const line: LiveBookLine = { invalid: false };
  let recognized = 0;
  for (const quote of h2hRows) {
    const selection = quote.selection === "Home" ? "home" :
      quote.selection === "Draw" ? "draw" :
        quote.selection === "Away" ? "away" : null;
    if (!selection) continue;
    recognized += 1;
    if (line[selection] !== undefined || !Number.isFinite(quote.odds) || quote.odds <= 1) {
      line.invalid = true;
      continue;
    }
    line[selection] = quote.odds;
  }
  // A different book or an incomplete book is not a substitute for the frozen
  // bookmaker's quote. `recognized` also makes an absent book explicit.
  if (recognized === 0) {
    return { invalid: true, unavailableReason: "same_bookmaker_h2h_market_unavailable" };
  }
  if (line.home === undefined || line.draw === undefined || line.away === undefined) {
    line.unavailableReason = "same_bookmaker_h2h_market_unavailable";
  }
  return line;
}

/**
 * Evaluate one stored pick against live rows from the same provider response.
 * The live quote is used only for this warning; it never enters the snapshot
 * or the V8 feature vector. Missing/ambiguous books fail closed to
 * `quote_unavailable` rather than being called current.
 */
export function evaluateQuoteCheck(
  row: V8SnapshotRow,
  rows: readonly RealBookOdds[],
  observedAt: string,
  /** Current validation time; defaults to the provider receipt for pure callers. */
  checkedAt: string = observedAt,
): V8QuoteCheck {
  const base = { fixtureId: row.fixtureId, bookmaker: row.market?.bookmaker, market: "h2h" as const };
  const unavailable = (reason: string): V8QuoteCheck => ({
    ...base,
    status: "quote_unavailable",
    reason,
    observedAt,
  });
  if (row.status !== "ready" || !row.prediction || !validMarket(row.market)) {
    return unavailable("snapshot_pick_or_market_unavailable");
  }
  const selection = exactScoreSelection(row.prediction);
  if (!selection) return unavailable("exact_score_mapping_unavailable");
  const kickoffMs = Date.parse(row.kickoffAt);
  const cutoffMs = fixtureCutoffMs(row.kickoffAt);
  const observedMs = Date.parse(observedAt);
  const checkedMs = Date.parse(checkedAt);
  if (!Number.isFinite(kickoffMs) || !Number.isFinite(cutoffMs) ||
      !Number.isFinite(observedMs) || !Number.isFinite(checkedMs)) {
    return unavailable("post_kickoff_quote");
  }
  if (observedMs >= cutoffMs || checkedMs >= cutoffMs) {
    return unavailable(
      observedMs >= kickoffMs || checkedMs >= kickoffMs
        ? "post_kickoff_quote"
        : "post_cutoff_quote",
    );
  }
  const line = liveBookLine(row, rows);
  if (!line || line.invalid || line.home === undefined || line.draw === undefined || line.away === undefined) {
    return unavailable(line?.unavailableReason ?? "same_bookmaker_h2h_quote_unavailable");
  }
  const live = normalizedMarketProbabilities(line.home, line.draw, line.away);
  if (!live) return unavailable("invalid_live_market");
  const selectionIndex = selection === "Home" ? 0 : selection === "Draw" ? 1 : 2;
  // Recompute from the frozen odds as well as validating the stored array. A
  // malformed or edited payload must not be able to manufacture a `current`
  // result by pairing unrelated probabilities with a valid live line.
  const snapshot = normalizedMarketProbabilities(row.market.home, row.market.draw, row.market.away);
  if (!snapshot) return unavailable("invalid_snapshot_market");
  const snapshotProbability = snapshot[selectionIndex];
  const liveProbability = live[selectionIndex];
  const drift = relativeProbabilityDrift(snapshotProbability, liveProbability);
  if (drift === null) return unavailable("invalid_probability");
  return {
    ...base,
    status: drift > V8_QUOTE_DRIFT_TOLERANCE ? "stale" : "current",
    selection,
    snapshotProbability,
    liveProbability,
    drift,
    observedAt,
  };
}
