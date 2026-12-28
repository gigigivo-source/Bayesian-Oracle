// Archive isolation and point-in-time row preparation for V8.
//
// Training and holdout archives are filtered before ingestion. A training run
// therefore receives no EPL fixture, result, or odds row in its dataset; a
// holdout run receives only EPL rows. The CLI reads the holdout only after the
// final non-EPL model has been fitted.

import { gunzipSync } from "node:zlib";
import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalFixture,
  type HistoricalOddsQuote,
} from "./ingestion";
import {
  constitutionCausalViolations,
  extractConstitutionFeatures,
  type ConstitutionObservationAudit,
} from "./constitutionGuardedFeatures";
import {
  archivedDecisionMarkets,
  bestArchivedDecisionMarket,
} from "./v6Archive";
import type { V8ReplayRow, V8Split } from "./v8Replay";

export type V8ArchiveRole = "training" | "holdout";
export const V8_RESULT_COMPLETION_BUFFER_MS = 3 * 60 * 60 * 1000;

export type V8FixtureSkipReason =
  | "invalid_final_score"
  | "pre_match_features_or_decision_market_unavailable";

/** Diagnostic-only fixture ledger; it does not alter row eligibility or scoring. */
export interface V8FixtureLedgerEntry {
  id: string;
  home: string;
  away: string;
  kickoffAt: string;
  predictionAt: string;
  status: "eligible" | "skipped";
  skipReason: V8FixtureSkipReason | null;
  issues: string[];
  observationCount: number;
  decisionQuoteCount: number;
  completeDecisionMarketCount: number;
  selectedBookmaker: string | null;
  observationAudit: ConstitutionObservationAudit[];
}

export interface V8PrepareOptions {
  includeFixtureLedger?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function filterRawArchive(
  raw: unknown,
  role: V8ArchiveRole,
): { value: unknown; excludedFixtures: number } {
  if (!isRecord(raw)) {
    // Let the canonical ingestion validate and report malformed input.
    return { value: raw, excludedFixtures: 0 };
  }
  const nested = isRecord(raw.dataset);
  const container = nested ? raw.dataset as Record<string, unknown> : raw;
  if (!Array.isArray(container.fixtures) || !Array.isArray(container.odds) ||
      !Array.isArray(container.results)) {
    return { value: raw, excludedFixtures: 0 };
  }
  const keepFixture = (value: unknown): boolean => {
    // Malformed rows are retained so ingestion reports them rather than silently
    // dropping them from the eligible dataset.
    if (!isRecord(value) || typeof value.league_slug !== "string") return true;
    return role === "training"
      ? value.league_slug !== "eng.1"
      : value.league_slug === "eng.1";
  };
  const fixtures = container.fixtures.filter(keepFixture);
  const fixtureIds = new Set(fixtures.flatMap((fixture) =>
    isRecord(fixture) && typeof fixture.id === "string" ? [fixture.id] : []));
  const keepReference = (value: unknown): boolean => {
    if (!isRecord(value) || typeof value.fixture_id !== "string") return true;
    return fixtureIds.has(value.fixture_id);
  };
  const filteredContainer = {
    ...container,
    fixtures,
    odds: container.odds.filter(keepReference),
    results: container.results.filter(keepReference),
  };
  return {
    // ingestHistoricalDataset expects the dataset object itself, even when the
    // source JSON wrapped it in a top-level `dataset` property.
    value: filteredContainer,
    excludedFixtures: container.fixtures.length - fixtures.length,
  };
}

/** Parse gzip/JSON and remove the opposite league before canonical ingestion. */
export function parseV8Archive(
  bytes: Buffer,
  role: V8ArchiveRole,
): { dataset: HistoricalBacktestDataset; excludedFixtures: number } {
  const text = bytes[0] === 0x1f && bytes[1] === 0x8b
    ? gunzipSync(bytes).toString("utf8")
    : bytes.toString("utf8");
  const filtered = filterRawArchive(JSON.parse(text) as unknown, role);
  return {
    dataset: ingestHistoricalDataset(filtered.value),
    excludedFixtures: filtered.excludedFixtures,
  };
}

export interface V8PreparedRows {
  rows: V8ReplayRow[];
  skippedByReason: Record<string, number>;
  observationCount: number;
  fixtureLedger?: V8FixtureLedgerEntry[];
}

/** Extract only causal features and exact-fixture decision markets. */
export function prepareV8Rows(
  dataset: HistoricalBacktestDataset,
  role: V8ArchiveRole,
  splitFor: (predictionAt: string) => V8Split,
  options: V8PrepareOptions = {},
): V8PreparedRows {
  const results = new Map(dataset.results.map((result) => [result.fixture_id, result]));
  const oddsByFixture = new Map<string, HistoricalOddsQuote[]>();
  const fixtureIds = new Set(dataset.fixtures.map((fixture) => fixture.id));
  for (const quote of dataset.odds) {
    if (!fixtureIds.has(quote.fixture_id)) continue;
    const entries = oddsByFixture.get(quote.fixture_id) ?? [];
    entries.push(quote);
    oddsByFixture.set(quote.fixture_id, entries);
  }

  const rows: V8ReplayRow[] = [];
  const fixtureLedger: V8FixtureLedgerEntry[] = [];
  const skippedByReason: Record<string, number> = {};
  let observationCount = 0;
  const fixtures = [...dataset.fixtures].sort((left, right) =>
    Date.parse(left.prediction_at) - Date.parse(right.prediction_at) || left.id.localeCompare(right.id));
  for (const fixture of fixtures) {
    if (role === "training" && fixture.league_slug === "eng.1") {
      throw new Error(`EPL fixture entered the V8 training view: ${fixture.id}`);
    }
    if (role === "holdout" && fixture.league_slug !== "eng.1") {
      throw new Error(`Non-EPL fixture entered the V8 holdout view: ${fixture.id}`);
    }
    const quotes = oddsByFixture.get(fixture.id) ?? [];
    let ledgerEntry: V8FixtureLedgerEntry | null = null;
    if (options.includeFixtureLedger) {
      const markets = archivedDecisionMarkets(fixture, quotes);
      ledgerEntry = {
        id: fixture.id,
        home: fixture.home_team,
        away: fixture.away_team,
        kickoffAt: fixture.kickoff_at,
        predictionAt: fixture.prediction_at,
        status: "skipped",
        skipReason: null,
        issues: [],
        observationCount: fixture.pre_match_observations?.length ?? 0,
        decisionQuoteCount: quotes.length,
        completeDecisionMarketCount: markets.length,
        selectedBookmaker: bestArchivedDecisionMarket(markets)?.bookmaker ?? null,
        observationAudit: [],
      };
    }

    const result = results.get(fixture.id);
    if (!result || !Number.isSafeInteger(result.home_score) || !Number.isSafeInteger(result.away_score) ||
        result.home_score < 0 || result.away_score < 0) {
      skippedByReason.invalid_final_score = (skippedByReason.invalid_final_score ?? 0) + 1;
      if (ledgerEntry) {
        ledgerEntry.skipReason = "invalid_final_score";
        ledgerEntry.issues.push("invalid_final_score");
        fixtureLedger.push(ledgerEntry);
      }
      continue;
    }
    const features = extractConstitutionFeatures(
      fixture,
      quotes,
      ledgerEntry ? (issue) => { ledgerEntry?.issues.push(issue); } : undefined,
    );
    if (!features) {
      skippedByReason.pre_match_features_or_decision_market_unavailable =
        (skippedByReason.pre_match_features_or_decision_market_unavailable ?? 0) + 1;
      if (ledgerEntry) {
        ledgerEntry.skipReason = "pre_match_features_or_decision_market_unavailable";
        if (ledgerEntry.issues.length === 0) {
          ledgerEntry.issues.push("pre_match_features_or_decision_market_unavailable");
        }
        fixtureLedger.push(ledgerEntry);
      }
      continue;
    }
    const violations = constitutionCausalViolations(fixture, features);
    if (violations.length > 0) {
      ledgerEntry?.issues.push(...violations);
      throw new Error(`V8 causal audit failed for ${fixture.id}: ${violations.join("; ")}`);
    }
    observationCount += features.observationAudit.length;
    rows.push({
      id: fixture.id,
      home: fixture.home_team,
      away: fixture.away_team,
      kickoffAt: fixture.kickoff_at,
      predictionAt: fixture.prediction_at,
      actual: [result.home_score, result.away_score],
      homeXg: features.homeXg,
      awayXg: features.awayXg,
      market: features.market,
      features,
      split: splitFor(fixture.prediction_at),
    });
    if (ledgerEntry) {
      ledgerEntry.status = "eligible";
      ledgerEntry.selectedBookmaker = features.market.bookmaker;
      ledgerEntry.observationAudit = features.observationAudit;
      fixtureLedger.push(ledgerEntry);
    }
  }
  return {
    rows,
    skippedByReason,
    observationCount,
    ...(options.includeFixtureLedger ? { fixtureLedger } : {}),
  };
}

function assertDisjoint(
  first: readonly V8ReplayRow[],
  second: readonly V8ReplayRow[],
  label: string,
): void {
  const secondIds = new Set(second.map((row) => row.id));
  const overlap = first.find((row) => secondIds.has(row.id));
  if (overlap) throw new Error(`V8 ${label} contains overlapping fixture ${overlap.id}.`);
}

/** Validate the inner non-EPL train -> validation chronology and label availability. */
export function assertV8InnerIsolation(
  train: readonly V8ReplayRow[],
  validation: readonly V8ReplayRow[],
): void {
  if (train.length === 0 || validation.length === 0) {
    throw new Error("V8 inner training and validation splits must both be non-empty.");
  }
  assertDisjoint(train, validation, "inner split");
  const latestTrainPrediction = Math.max(...train.map((row) => Date.parse(row.predictionAt)));
  const earliestValidationPrediction = Math.min(...validation.map((row) => Date.parse(row.predictionAt)));
  if (latestTrainPrediction >= earliestValidationPrediction) {
    throw new Error("V8 inner splits are not strictly forward in time.");
  }
  const latestTrainKickoff = Math.max(...train.map((row) => Date.parse(row.kickoffAt)));
  if (latestTrainKickoff + V8_RESULT_COMPLETION_BUFFER_MS >= earliestValidationPrediction) {
    throw new Error("A V8 inner training result is not available before validation.");
  }
}

/** Validate that a fresh EPL exam is disjoint and later than all training data. */
export function assertV8HoldoutIsolation(
  trainingRows: readonly V8ReplayRow[],
  holdoutRows: readonly V8ReplayRow[],
): void {
  if (trainingRows.length === 0 || holdoutRows.length === 0) {
    throw new Error("V8 training and fresh holdout rows must both be non-empty.");
  }
  assertDisjoint(trainingRows, holdoutRows, "holdout");
  const latestTrainingPrediction = Math.max(...trainingRows.map((row) => Date.parse(row.predictionAt)));
  const earliestHoldoutPrediction = Math.min(...holdoutRows.map((row) => Date.parse(row.predictionAt)));
  if (latestTrainingPrediction >= earliestHoldoutPrediction) {
    throw new Error("V8 holdout is not later than every training prediction cutoff.");
  }
  const latestTrainingKickoff = Math.max(...trainingRows.map((row) => Date.parse(row.kickoffAt)));
  if (latestTrainingKickoff + V8_RESULT_COMPLETION_BUFFER_MS >= earliestHoldoutPrediction) {
    throw new Error("A V8 training result is not available before the fresh holdout.");
  }
}
