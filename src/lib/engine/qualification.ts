import type {
  CanonicalFixtureFieldStates,
  CanonicalMetricKey,
} from "../data/oracleContract";
import type {
  AdvancedMetricEvidence,
  AdvancedMetricKey,
  AdvancedMetricQualification,
  DeepStatsProvenance,
  DeepStatsValueKey,
  DeepStatsVector,
  LambdaStatusDetail,
} from "./types";

/** Any one trusted real-stat category is enough; market evidence remains mandatory. */
export const REQUIRED_ADVANCED_METRIC_COUNT = 1;
export const ADVANCED_METRIC_COUNT = 6;

interface DeepStatQualificationInput {
  statsFieldLifecycle?: CanonicalFixtureFieldStates;
  deepStats?: DeepStatsVector | null;
  lambdaStatuses?: Record<string, LambdaStatusDetail>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Sources explicitly admitted for the real-data gate. OpenFootball is included
 * for form because it contains completed historical matches, not generated
 * estimates. Market prices, model priors, mock/test labels, and unknown sources
 * never count as statistical evidence.
 */
const TRUSTED_LIVE_PROVIDER_SOURCES = new Set([
  "apifootball",
  "bzzoiro",
  "datafc",
  "espn",
  "fbref",
  "fotmob",
  "highlightly",
  "openfootapi",
  "openligadb",
  "pitchapi",
  "sofascoreextra",
  "sportscore",
  "statsbomb",
  "strikerapi",
  "thesportsdb",
  "understat",
]);
// `Understat` is retained for validated Phase 10 Python-scraper archives;
// the live bypass adapters below overwrite names with their configured tools.
const TRUSTED_PYTHON_SCRAPER_SOURCES = new Set(["soccerdata", "qiuxiaoce", "understat"]);
const TRUSTED_REAL_STAT_SOURCES = new Set([
  ...TRUSTED_LIVE_PROVIDER_SOURCES,
  ...TRUSTED_PYTHON_SCRAPER_SOURCES,
  "bzzoiro",
  "espn",
  "fotmob",
  "openfootball",
  "sofascore",
]);
const UNTRUSTED_SOURCE_LABEL = /(?:^|[^a-z0-9])(?:mock|test|fake|synthetic|unknown|unavailable|fixture|local-cache)(?:$|[^a-z0-9])/i;

function normalizedSource(source: string): string {
  return source.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isTrustedRealStatSource(source: string): boolean {
  if (!source.trim() || UNTRUSTED_SOURCE_LABEL.test(source)) return false;
  const normalized = normalizedSource(source);
  return [...TRUSTED_REAL_STAT_SOURCES].some((known) => normalized === known || normalized.startsWith(known));
}

function isLiveProviderSource(source: string): boolean {
  const normalized = normalizedSource(source);
  return TRUSTED_LIVE_PROVIDER_SOURCES.has(normalized);
}

function isTrustedPythonScraperSource(source: string): boolean {
  return TRUSTED_PYTHON_SCRAPER_SOURCES.has(normalizedSource(source));
}

function isTrustedProvenanceSource(source: string, fetchMethod?: unknown): boolean {
  if (!source.trim() || UNTRUSTED_SOURCE_LABEL.test(source)) return false;
  if (fetchMethod === "rest_api") return isLiveProviderSource(source);
  if (fetchMethod === "python_scraper") return isTrustedPythonScraperSource(source);
  // Local files may support offline analysis, but are never upgraded into
  // trusted betting evidence. Remote OpenFootball form is evaluated separately
  // from its explicit form-derived lambda lineage.
  if (fetchMethod === "local_dataset") return false;
  if (fetchMethod !== undefined) return false;
  return isTrustedRealStatSource(source);
}

function isEligibleLifecycleProvenance(provenance: unknown): provenance is Record<string, unknown> {
  if (!isRecord(provenance) || typeof provenance.source_name !== "string") return false;
  const source = provenance.source_name.trim();
  if (!source || UNTRUSTED_SOURCE_LABEL.test(source)) return false;
  // The advanced xG metrics retain their stricter no-local-dataset rule, and
  // legacy lineage without a method must still be a known live provider.
  if (provenance.fetch_method === undefined) return isLiveProviderSource(source);
  if (provenance.fetch_method === "local_dataset") return false;
  return isTrustedProvenanceSource(source, provenance.fetch_method);
}

function isEligibleRealLifecycleProvenance(provenance: unknown): provenance is Record<string, unknown> {
  if (!isRecord(provenance) || typeof provenance.source_name !== "string") return false;
  const source = provenance.source_name.trim();
  // Legacy methodless goals lineage can count only when it names a live stats
  // provider; OpenFootball result archives remain form-only evidence.
  if (provenance.fetch_method === undefined) return isLiveProviderSource(source);
  return isTrustedProvenanceSource(source, provenance.fetch_method);
}

function lifecycleSources(
  fields: CanonicalFixtureFieldStates | undefined,
  metric: CanonicalMetricKey,
  eligible: (provenance: unknown) => provenance is Record<string, unknown>,
): string[] {
  const state = fields?.[metric];
  if (!state || state.status !== "observed" || state.metric !== metric) return [];
  const sources = state.observations.flatMap((observation) => {
    if (observation.metric !== metric || !isFiniteNumber(observation.value)) return [];
    const provenance = observation.provenance;
    if (!eligible(provenance)) return [];
    const sourceName = provenance.source_name;
    const method = typeof provenance.fetch_method === "string"
      ? ` [${provenance.fetch_method}]`
      : " [live]";
    return [`${sourceName}${method}`];
  });
  return [...new Set(sources)];
}

function observedLifecycleSources(
  fields: CanonicalFixtureFieldStates | undefined,
  metric: "team_xG" | "team_xGA",
): string[] {
  return lifecycleSources(fields, metric, isEligibleLifecycleProvenance);
}

function realLifecycleSources(
  fields: CanonicalFixtureFieldStates | undefined,
  metric: CanonicalMetricKey,
): string[] {
  return lifecycleSources(fields, metric, isEligibleRealLifecycleProvenance);
}

const TRUSTED_DEEP_STAT_BASES = new Set<NonNullable<DeepStatsProvenance["basis"]>>([
  "reported-stat",
  "team-form",
  "team-average",
  "profile-mean",
]);

function deepStatSources(
  deepStats: DeepStatsVector | null | undefined,
  keys: readonly DeepStatsValueKey[],
  allowedBases?: readonly NonNullable<DeepStatsProvenance["basis"]>[],
): string[] {
  if (!deepStats || !isRecord(deepStats.provenance)) return [];
  const values = deepStats as unknown as Record<string, unknown>;
  const provenance = deepStats.provenance as Record<string, unknown>;
  const sources: string[] = [];
  for (const key of keys) {
    if (!isFiniteNumber(values[key])) continue;
    const lineage = provenance[key];
    if (!isRecord(lineage) || typeof lineage.source !== "string") continue;
    if (typeof lineage.basis !== "string" || !TRUSTED_DEEP_STAT_BASES.has(lineage.basis as NonNullable<DeepStatsProvenance["basis"]>)) continue;
    if (allowedBases && !allowedBases.includes(lineage.basis as NonNullable<DeepStatsProvenance["basis"]>)) continue;
    if (!isTrustedProvenanceSource(lineage.source, lineage.fetchMethod)) continue;
    const sourceParts = lineage.source.split(/\s*\+\s*/);
    if (!sourceParts.every((source) => isTrustedProvenanceSource(source, lineage.fetchMethod))) continue;
    // OpenFootball's remote result history may ground form, but methodless
    // OpenFootball values cannot be represented as a direct reported stat.
    if (lineage.fetchMethod === undefined && normalizedSource(lineage.source).includes("openfootball") &&
      lineage.basis !== "team-form") continue;
    if ((lineage.basis === "team-form" || lineage.basis === "profile-mean" || lineage.basis === "team-average") &&
      (!isFiniteNumber(lineage.samples) || lineage.samples < 3)) {
      continue;
    }
    sources.push(lineage.source);
  }
  return [...new Set(sources)];
}

/** True only when this finite dashboard scalar has a recognized real source and basis. */
export function hasTrustedRealDeepStatValue(
  deepStats: DeepStatsVector | null | undefined,
  key: DeepStatsValueKey,
): boolean {
  return deepStatSources(deepStats, [key]).length > 0;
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
    if (typeof lineage.source !== "string" || !isTrustedProvenanceSource(lineage.source, lineage.fetchMethod)) continue;
    const sourceParts = lineage.source.split(/\s*\+\s*/);
    if (!sourceParts.every((source) => isTrustedProvenanceSource(source, lineage.fetchMethod))) continue;
    const sourceKind = lineage.fetchMethod === "python_scraper"
      ? "python_scraper"
      : lineage.fetchMethod === "rest_api"
        ? "rest_api"
        : "live";
    sources.push(`${lineage.source} [${sourceKind} reported-stat]`);
  }
  return [...new Set(sources)];
}

function formLambdaSources(lambdaStatuses: Record<string, LambdaStatusDetail> | undefined): string[] {
  if (!lambdaStatuses) return [];
  const sources: string[] = [];
  for (const key of ["λ Home Goals", "λ Away Goals", "homeGoals", "awayGoals"]) {
    const status = lambdaStatuses[key];
    if (status?.status !== "form-derived" || typeof status.source !== "string") continue;
    if (!isFiniteNumber(status.samples) || status.samples < 3) continue;
    if (!status.source.split(/\s*\+\s*/).every((source) => isTrustedRealStatSource(source))) continue;
    sources.push(`${status.source} [form-derived; n=${status.samples}]`);
  }
  return [...new Set(sources)];
}

function metricEvidence(metric: AdvancedMetricKey, sources: string[]): AdvancedMetricEvidence {
  return {
    metric,
    status: sources.length > 0 ? "observed" : "unavailable",
    sources: [...new Set(sources)],
  };
}

export function assessAdvancedMetricQualification(
  input: DeepStatQualificationInput,
): AdvancedMetricQualification {
  const lifecycle = input.statsFieldLifecycle;
  const deepStats = input.deepStats;
  const goalKeys = ["homeGfAvg", "awayGfAvg", "homeGaAvg", "awayGaAvg"] as const;
  const formSources = [
    ...deepStatSources(deepStats, goalKeys, ["team-form"]),
    ...formLambdaSources(input.lambdaStatuses),
  ];
  const metrics: AdvancedMetricEvidence[] = [
    metricEvidence("team_xG", [
      ...observedLifecycleSources(lifecycle, "team_xG"),
      ...deepStatSources(deepStats, ["homeXg", "awayXg"], ["reported-stat", "team-average"]),
    ]),
    metricEvidence("team_xGA", [
      ...observedLifecycleSources(lifecycle, "team_xGA"),
      ...deepStatSources(deepStats, ["homeXga", "awayXga"], ["reported-stat"]),
    ]),
    metricEvidence("shots_on_target", reportedShotSources(deepStats)),
    metricEvidence("goals", [
      ...realLifecycleSources(lifecycle, "goals_scored"),
      ...realLifecycleSources(lifecycle, "goals_conceded"),
      ...deepStatSources(deepStats, goalKeys, ["reported-stat"]),
    ]),
    metricEvidence("shots", deepStatSources(deepStats, ["homeShotsAvg", "awayShotsAvg"], ["reported-stat", "profile-mean"])),
    metricEvidence("form", formSources),
  ];

  const observedCount = metrics.filter((entry) => entry.status === "observed").length;
  const qualifyingMetrics = metrics
    .filter((entry) => entry.status === "observed")
    .map((entry) => `${entry.metric} (${entry.sources.join(", ")})`);
  const reason = `${observedCount}/${ADVANCED_METRIC_COUNT} real-stat categories observed; ` +
    `${REQUIRED_ADVANCED_METRIC_COUNT} required` +
    (qualifyingMetrics.length
      ? `: ${qualifyingMetrics.join("; ")}.`
      : ". No eligible real xG, xGA, goals, shots, shots-on-target, or form provenance was reported.");

  return {
    required: REQUIRED_ADVANCED_METRIC_COUNT,
    observedCount,
    qualifies: observedCount >= REQUIRED_ADVANCED_METRIC_COUNT,
    metrics,
    reason,
  };
}
