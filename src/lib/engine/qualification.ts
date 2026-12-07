import type { CanonicalFixtureFieldStates } from "../data/oracleContract";
import type {
  AdvancedMetricEvidence,
  AdvancedMetricKey,
  AdvancedMetricQualification,
  DeepStatsVector,
} from "./types";

export const REQUIRED_ADVANCED_METRIC_COUNT = 2;

interface DeepStatQualificationInput {
  statsFieldLifecycle?: CanonicalFixtureFieldStates;
  deepStats?: DeepStatsVector | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * The canonical provenance contract has `python_scraper` and `local_dataset`
 * fetch methods, but no separate `live` enum. An absent method is accepted
 * only when the source is one of the registered direct providers; unknown names
 * and local, historical, mock, and fixture labels cannot qualify.
 */
const TRUSTED_LIVE_PROVIDER_SOURCES = new Set([
  "apifootball",
  "datafc",
  "fbref",
  "highlightly",
  "openfootapi",
  "openligadb",
  "sportscore",
  "statsbomb",
  "thesportsdb",
  "understat",
]);

function isLiveProviderSource(source: string): boolean {
  const normalized = source.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return TRUSTED_LIVE_PROVIDER_SOURCES.has(normalized);
}

function isEligibleLifecycleProvenance(provenance: unknown): provenance is Record<string, unknown> {
  if (!isRecord(provenance) || typeof provenance.source_name !== "string") return false;
  const source = provenance.source_name.trim();
  if (!source) return false;
  if (provenance.fetch_method === "python_scraper") return true;
  // The canonical lifecycle only permits python_scraper/local_dataset as an
  // explicit fetch method. Direct provider observations omit the field; an
  // unknown value (including a non-canonical "live" enum) is not trusted.
  if (provenance.fetch_method !== undefined) return false;
  return isLiveProviderSource(source);
}

function observedLifecycleSources(
  fields: CanonicalFixtureFieldStates | undefined,
  metric: "team_xG" | "team_xGA",
): string[] {
  const state = fields?.[metric];
  if (!state || state.status !== "observed" || state.metric !== metric) return [];
  const sources = state.observations.flatMap((observation) => {
    if (observation.metric !== metric || !isFiniteNumber(observation.value)) return [];
    const provenance = observation.provenance;
    if (!isEligibleLifecycleProvenance(provenance)) return [];
    const sourceName = provenance.source_name;
    const sourceKind = provenance.fetch_method === "python_scraper" ? "python_scraper" : "live";
    return [`${sourceName} [${sourceKind}]`];
  });
  return [...new Set(sources)];
}

function reportedShotSources(deepStats: DeepStatsVector | null | undefined): string[] {
  if (!deepStats || !isRecord(deepStats.provenance)) return [];
  const values = deepStats as unknown as Record<string, unknown>;
  const provenance = deepStats.provenance as Record<string, unknown>;
  const sources: string[] = [];
  for (const key of ["homeSotAvg", "awaySotAvg"]) {
    const value = values[key];
    const lineage = provenance[key];
    if (!isFiniteNumber(value) || !isRecord(lineage) || lineage.basis !== "reported-stat") continue;
    if (typeof lineage.source !== "string") continue;
    if (lineage.fetchMethod === "python_scraper") {
      sources.push(`${lineage.source} [python_scraper reported-stat]`);
      continue;
    }
    if (lineage.fetchMethod !== undefined && lineage.fetchMethod !== "rest_api") continue;
    if (!isLiveProviderSource(lineage.source)) continue;
    const sourceKind = lineage.fetchMethod === "rest_api" ? "rest_api" : "live";
    sources.push(`${lineage.source} [${sourceKind} reported-stat]`);
  }
  return [...new Set(sources)];
}

function metricEvidence(metric: AdvancedMetricKey, sources: string[]): AdvancedMetricEvidence {
  return {
    metric,
    status: sources.length > 0 ? "observed" : "unavailable",
    sources,
  };
}

export function assessAdvancedMetricQualification(
  input: DeepStatQualificationInput,
): AdvancedMetricQualification {
  const lifecycle = input.statsFieldLifecycle;
  const metrics: AdvancedMetricEvidence[] = [
    metricEvidence("team_xG", observedLifecycleSources(lifecycle, "team_xG")),
    metricEvidence("team_xGA", observedLifecycleSources(lifecycle, "team_xGA")),
    // Shots on target is deliberately sourced from DeepStatsVector lineage,
    // not added to the separate canonical lifecycle metric contract.
    metricEvidence("shots_on_target", reportedShotSources(input.deepStats)),
  ].map((entry) => ({ ...entry, sources: [...new Set(entry.sources)] }));

  const observedCount = metrics.filter((entry) => entry.status === "observed").length;
  const qualifyingMetrics = metrics
    .filter((entry) => entry.status === "observed")
    .map((entry) => `${entry.metric} (${entry.sources.join(", ")})`);
  const reason = `${observedCount}/3 qualifying observed metrics; ${REQUIRED_ADVANCED_METRIC_COUNT} required` +
    (qualifyingMetrics.length
      ? `: ${qualifyingMetrics.join("; ")}.`
      : ". No eligible live/Python-scraper provenance was reported.");

  return {
    required: REQUIRED_ADVANCED_METRIC_COUNT,
    observedCount,
    qualifies: observedCount >= REQUIRED_ADVANCED_METRIC_COUNT,
    metrics,
    reason,
  };
}
