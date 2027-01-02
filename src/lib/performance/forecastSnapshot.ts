import { createHash } from "node:crypto";
import type { RankingForecastSnapshot, PerformanceRow } from "@/db/schema";
import type { FixtureLite } from "@/lib/espn";
import { canCapturePreMatchForecast } from "./provenance";
import type { RankingMode } from "@/lib/engine/selector";
import type { EngineResult, Market } from "@/lib/engine/types";
import { provisionalMarkets } from "@/lib/engine/degradation";
import { isDoubleChanceMarket, withoutUnsupportedDoubleChance } from "@/lib/engine/unsupportedMarkets";

export const FORECAST_MODEL_VERSION = (process.env.ORACLE_MODEL_VERSION ?? "").trim() || "bayesian-oracle-v1";

export interface ForecastFixtureInput {
  state: FixtureLite["state"];
  eventId: string;
  kickoffAt: string;
  matchLabel: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  leagueSlug: string | null;
  competitionName: string;
  matchDate: string;
}

export interface ForecastSnapshotInput {
  fixture: ForecastFixtureInput;
  rankingMode: RankingMode;
  prediction: EngineResult & { lowConfidence?: boolean };
  modelVersion?: string;
}

export interface ForecastSnapshotCandidate {
  eventId: string;
  rankingMode: RankingMode;
  kickoffAt: Date;
  capturedAt: Date;
  modelVersion: string;
  forecastPayload: Record<string, unknown>;
  inputProvenance: Record<string, unknown>;
  snapshotHash: string;
  /** Rounded prediction.match.dataCompletenessScore — the append-gate quality. */
  dataCompletenessScore: number;
}

function stableValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) normalized[key] = stableValue(record[key]);
    }
    return normalized;
  }
  return null;
}

/** Canonical JSON used for deterministic forecast hashes and stored payloads. */
export function stableForecastJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function sortedUnique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort();
}

function normalizeFieldProvenance(
  fields: Record<string, { basis?: string; sourceNames?: string[]; sampleSize?: number | null; note?: string } | undefined> | undefined,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(fields ?? {}).sort()) {
    const field = fields?.[key];
    if (!field) continue;
    normalized[key] = {
      basis: field.basis ?? null,
      sourceNames: sortedUnique(field.sourceNames ?? []),
      sampleSize: field.sampleSize ?? null,
      note: field.note ?? "",
    };
  }
  return normalized;
}

/** Keep provider order out of the record/hash so equivalent lineage is stable. */
export function normalizeInputProvenance(prediction: EngineResult): Record<string, unknown> {
  const deepStats = prediction.deepStats;
  const provenance = deepStats?.provenance;
  const lookup = provenance?.statsLookup;
  const sourceRows = (deepStats?.sources ?? [])
    .map((source) => ({
      name: source.name,
      trust: typeof source.trust === "number" && Number.isFinite(source.trust) ? source.trust : null,
      coverage: source.coverage,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.coverage.localeCompare(b.coverage));

  return {
    hasUsableEvidence: provenance?.hasUsableEvidence ?? false,
    dataQuality: provenance?.dataQuality ?? null,
    status: provenance?.status ?? null,
    reason: provenance?.reason ?? null,
    advancedEvidence: provenance?.advancedEvidence ?? null,
    sources: sourceRows,
    fields: {
      home: normalizeFieldProvenance(provenance?.fields.home),
      away: normalizeFieldProvenance(provenance?.fields.away),
    },
    statsLookup: lookup
      ? {
          status: lookup.status,
          reason: lookup.reason,
          sourcesAttempted: sortedUnique(lookup.sourcesAttempted),
          sourcesContributed: sortedUnique(lookup.sourcesContributed),
          fieldStatuses: stableValue(lookup.fieldStatuses ?? {}),
          fieldPendingSources: stableValue(lookup.fieldPendingSources ?? {}),
          fieldReasons: stableValue(lookup.fieldReasons ?? {}),
          fromCache: lookup.fromCache ?? null,
        }
      : null,
  };
}

function freezeModelOnlyPrediction(prediction: EngineResult): EngineResult {
  const supported = withoutUnsupportedDoubleChance(prediction);
  const modelOnly = (markets: Market[]) => markets.map((market) => ({
    ...market,
    // Market has no quote-provider lineage. Keep only the model's probability
    // and fair-price fields in an immutable forecast snapshot.
    marketOdds: undefined,
    valueEdge: undefined,
    kelly: undefined,
  }));
  return {
    ...supported,
    markets: modelOnly(supported.markets),
    top1: modelOnly(supported.top1),
    top3: modelOnly(supported.top3),
    top5: modelOnly(supported.top5),
    top10: modelOnly(supported.top10),
    safeMode: modelOnly(supported.safeMode),
    ultraSafe: modelOnly(supported.ultraSafe),
    rejected: modelOnly(supported.rejected),
    // SAFEST LOCK embeds a market reference — scrub it with the same
    // model-only rule as the arrays above (the stored lock is informational;
    // frozen responses re-derive it from stored λ anyway).
    lock: supported.lock
      ? { ...supported.lock, market: modelOnly([supported.lock.market])[0] }
      : supported.lock,
  };
}

function top10ForecastDetail(markets: Market[]): Array<Record<string, unknown>> {
  return markets.filter((market) => !isDoubleChanceMarket(market)).slice(0, 10).map((market) => ({
    name: market.name,
    selection: market.selection,
    // Stable registry id — settlement dispatches the Market Registry kernel
    // on it (additive: rows stored before Phase 1 lack it and fall back to
    // name+selection resolution).
    marketId: market.id,
    hitRate: market.hitRate,
    outcome: "PENDING",
    family: market.family,
    reason: market.reason ?? null,
    // These ranked rows contain model forecasts, not executable quotes. Keep
    // the fair-price estimate in its own field; never reuse it as book odds or
    // calculate bookmaker EV from the model's own fair price.
    odds: null,
    fairOdds: market.fairOdds ?? null,
    bookOdds: null,
    bookProvider: null,
    oddsSource: null,
    ev: null,
    factors: market.factors ?? null,
    rankEStatus: market.rankEStatus ?? null,
  }));
}

function plainJson<T>(value: T): T {
  return JSON.parse(stableForecastJson(value)) as T;
}

/** Build a snapshot candidate only for an explicitly pre-kickoff fixture. */
export function buildForecastSnapshotCandidate(
  input: ForecastSnapshotInput,
  now: Date = new Date(),
): ForecastSnapshotCandidate | null {
  if (!canCapturePreMatchForecast(input.fixture.state, input.fixture.kickoffAt, now.getTime())) return null;
  const kickoffAt = new Date(input.fixture.kickoffAt);
  const capturedAt = new Date(now.getTime());
  if (!(capturedAt.getTime() < kickoffAt.getTime())) return null;

  // Degraded A–D fallback picks are informational only. Keep them out of the
  // immutable tracking boundary even when another caller invokes this helper
  // directly instead of going through the match route's persistence gate.
  if (provisionalMarkets(input.prediction).length > 0) return null;

  // Match-route callers already filter these markets, but snapshot capture is
  // also a tracking boundary: sanitize the frozen payload itself so another
  // caller cannot persist unsupported Double Chance rows in its nested forecast.
  const prediction = freezeModelOnlyPrediction(input.prediction);
  const top10Detail = top10ForecastDetail(prediction.top10);
  if (top10Detail.length === 0) return null;

  const forecastPayload = plainJson({
    schemaVersion: 1,
    fixture: {
      eventId: input.fixture.eventId,
      matchLabel: input.fixture.matchLabel,
      homeTeam: input.fixture.homeTeam,
      awayTeam: input.fixture.awayTeam,
      league: input.fixture.league,
      leagueSlug: input.fixture.leagueSlug,
      competitionName: input.fixture.competitionName,
      matchDate: input.fixture.matchDate,
    },
    rankingMode: input.rankingMode,
    lowConfidence: input.prediction.lowConfidence ?? false,
    totalMarkets: prediction.totalMarkets,
    qualifiedMarkets: prediction.qualifiedMarkets,
    top10Detail,
    prediction,
  });
  const inputProvenance = plainJson(normalizeInputProvenance(input.prediction));
  const modelVersion = input.modelVersion ?? FORECAST_MODEL_VERSION;
  const rawScore = input.prediction.match?.dataCompletenessScore;
  const dataCompletenessScore =
    typeof rawScore === "number" && Number.isFinite(rawScore) ? Math.round(rawScore) : 0;
  const hashBasis = {
    eventId: input.fixture.eventId,
    rankingMode: input.rankingMode,
    kickoffAt: kickoffAt.toISOString(),
    modelVersion,
    forecastPayload,
    inputProvenance,
  };
  const snapshotHash = createHash("sha256").update(stableForecastJson(hashBasis)).digest("hex");

  return {
    eventId: input.fixture.eventId,
    rankingMode: input.rankingMode,
    kickoffAt,
    capturedAt,
    modelVersion,
    forecastPayload,
    inputProvenance,
    snapshotHash,
    dataCompletenessScore,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function pickOutcome(
  frozenPick: Record<string, unknown>,
  index: number,
  frozenDetail: Record<string, unknown>[],
  settlementDetail: Record<string, unknown>[],
): string {
  const direct = settlementDetail[index];
  if (
    direct && direct.name === frozenPick.name && direct.selection === frozenPick.selection &&
    typeof direct.outcome === "string"
  ) return direct.outcome;

  const key = `${String(frozenPick.name ?? "")}\u0000${String(frozenPick.selection ?? "")}`;
  const priorDuplicates = frozenDetail.slice(0, index).filter((pick) =>
    `${String(pick.name ?? "")}\u0000${String(pick.selection ?? "")}` === key,
  ).length;
  const matches = settlementDetail.filter((pick) =>
    `${String(pick.name ?? "")}\u0000${String(pick.selection ?? "")}` === key,
  );
  const match = matches[priorDuplicates];
  return typeof match?.outcome === "string" ? match.outcome : "PENDING";
}

/**
 * Rebuild a read row from frozen forecast fields plus the mutable settlement
 * projection. Outcome/status counters and actual-result metadata always come
 * from performance_log; pick definitions/probabilities always come from the
 * immutable snapshot.
 */
export function mergeForecastSnapshotWithProjection(
  snapshot: Pick<RankingForecastSnapshot, "id" | "eventId" | "rankingMode" | "forecastPayload">,
  projection: PerformanceRow,
): PerformanceRow {
  const payload = record(snapshot.forecastPayload) ?? {};
  const fixture = record(payload.fixture) ?? {};
  const frozenDetail = Array.isArray(payload.top10Detail)
    ? payload.top10Detail.map((pick) => record(pick) ?? {})
    : [];
  const settlementDetail = Array.isArray(projection.top10Detail)
    ? projection.top10Detail.map((pick) => record(pick) ?? {})
    : [];
  const mergedDetail = frozenDetail.map((pick, index) => ({
    ...pick,
    outcome: pickOutcome(pick, index, frozenDetail, settlementDetail),
  }));

  return {
    ...projection,
    eventId: snapshot.eventId,
    matchLabel: typeof fixture.matchLabel === "string" ? fixture.matchLabel : projection.matchLabel,
    homeTeam: typeof fixture.homeTeam === "string" ? fixture.homeTeam : projection.homeTeam,
    awayTeam: typeof fixture.awayTeam === "string" ? fixture.awayTeam : projection.awayTeam,
    league: typeof fixture.league === "string" ? fixture.league : projection.league,
    leagueSlug: typeof fixture.leagueSlug === "string" ? fixture.leagueSlug : projection.leagueSlug,
    competitionName: typeof fixture.competitionName === "string" ? fixture.competitionName : projection.competitionName,
    matchDate: typeof fixture.matchDate === "string" ? fixture.matchDate : projection.matchDate,
    rankingMode: snapshot.rankingMode,
    isPreMatch: true,
    forecastSnapshotId: snapshot.id,
    totalPicks: mergedDetail.length || projection.totalPicks,
    lowConfidence: typeof payload.lowConfidence === "boolean" ? payload.lowConfidence : projection.lowConfidence,
    top10Detail: mergedDetail.length > 0 ? mergedDetail : projection.top10Detail,
  };
}

/** Join helper used by ranking readers; rows without an immutable snapshot are legacy pass-throughs. */
export function mergePerformanceSnapshotRows(
  rows: Array<{ performance: PerformanceRow; snapshot: RankingForecastSnapshot | null }>,
): PerformanceRow[] {
  return rows.map(({ performance, snapshot }) =>
    snapshot ? mergeForecastSnapshotWithProjection(snapshot, performance) : performance,
  );
}
