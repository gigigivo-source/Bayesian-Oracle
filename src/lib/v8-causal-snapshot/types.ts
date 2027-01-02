import type { FixtureLite } from "@/lib/espn";
import type { Actual, Prediction } from "@/lib/v4-predictor";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import type { V8IntakeDiagnostic } from "@/lib/v8-predictor-server";
import type { V8PredictionDiagnostics } from "@/lib/v8-predictor";

/** The public, immutable prediction row stored inside a causal slate version. */
export interface V8SnapshotRow {
  fixtureId: string;
  kickoffAt: string;
  /** Response-only lock boundary derived from kickoffAt by the server. */
  cutoffAt?: string | null;
  /** Response-only lock projection; never trusted from stored payloads. */
  locked?: boolean;
  leagueSlug: string;
  home: { name: string; logo: string | null };
  away: { name: string; logo: string | null };
  state: FixtureLite["state"];
  actual: Actual | null;
  /** V8 had no form context; retain the legacy response shape explicitly. */
  form: { home: null; away: null };
  prediction: string | null;
  category: string;
  targetPts: number;
  status: "ready" | "data_insufficient" | "unavailable" | "suppressed";
  insufficientReason: string | null;
  v8: V8PredictionDiagnostics | null;
  market: V6LiveMarket | null;
  marketDiagnostics: V8IntakeDiagnostic;
}

export interface V8SnapshotSettlement {
  fixtures: Array<{
    home: string;
    away: string;
    kickoffAt: string;
    state: string;
  }>;
  predictions: Array<Prediction | null>;
  actuals: Array<Actual | null>;
}

/**
 * A generator result, before the coordinator assigns its immutable version
 * metadata. `causalObservedAt` contains provider observation/receipt timestamps,
 * not the time at which a browser happened to request the route.
 */
export interface V8SnapshotQuoteProvenance {
  fixture_id: string;
  live_fetch_timestamp: string | null;
  cache_hit: boolean | null;
  /** Null until a comparable same-book previous quote is available. */
  drift_percentage: number | null;
}

export interface V8SnapshotDraft {
  rows: V8SnapshotRow[];
  settlement: V8SnapshotSettlement;
  causalObservedAt: Record<string, string[]>;
  /** Per-fixture provider provenance persisted with the immutable slate. */
  quoteProvenance?: V8SnapshotQuoteProvenance[] | null;
}

export interface V8SnapshotPayload {
  schemaVersion: 1;
  week: number;
  season: string;
  leagueSlug: string;
  generatedAt: string;
  earliestKickoffAt: string;
  cutoffAt: string;
  rows: V8SnapshotRow[];
  causalObservedAt: Record<string, string[]>;
}

export interface V8SnapshotRecord {
  id: string;
  key: string;
  payload: V8SnapshotPayload;
  quoteProvenance?: V8SnapshotQuoteProvenance[] | null;
}

export interface V8SnapshotMetadata {
  id: string;
  generatedAt: string;
  earliestKickoffAt: string;
  cutoffAt: string;
  locked: boolean;
  nextUpdateAt: string | null;
}

export interface V8SnapshotResponse {
  week: number;
  engine: "v8";
  snapshot: V8SnapshotMetadata;
  fixtures: V8SnapshotRow[];
}

export const V8_QUOTE_DRIFT_TOLERANCE = 0.05;

export type V8QuoteStatus = "current" | "stale" | "quote_unavailable";

export interface V8QuoteCheck {
  fixtureId: string;
  status: V8QuoteStatus;
  reason?: string;
  bookmaker?: string;
  market?: "h2h";
  selection?: "Home" | "Draw" | "Away";
  snapshotProbability?: number;
  liveProbability?: number;
  /** Relative drift: abs(live - snapshot) / snapshot. */
  drift?: number;
  observedAt?: string;
}
