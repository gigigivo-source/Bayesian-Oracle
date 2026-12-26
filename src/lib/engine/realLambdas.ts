// ĞIGI GIVØ — Real-data lambda builder from ESPN form + market odds + league anchors.
// Every market probability is derived from statistical relationships (not simulation).
import { clamp } from "./stats";
import { getAnchors, deriveFromGoals } from "./statisticalAnchors";
import { calculateXg } from "./xg";
import { getRefereeProfile, refereeMultipliers } from "./referee";
import { analyseFormationMismatch, getFormationProfile } from "./players";
import type { LambdaSet } from "./lambdas";
import type {
  DeepStatsField,
  DeepStatsFieldProvenance,
  DeepStatsProvenance,
  DeepStatsVector,
  LambdaUncertaintyBand,
} from "./types";
import type { FixtureLite, MatchSummary } from "../espn";
import type { StatDistribution, TeamStatProfile } from "./sofascore";
import type { CanonicalMatchStats } from "../data/types";
import {
  buildAdvancedEvidence,
  isQualifiedMeasurementBasis,
  MIN_ADVANCED_EVIDENCE_PER_TEAM,
  REQUIRED_ADVANCED_EVIDENCE_TOTAL,
} from "./advancedEvidence";

// Mesh profiles carry real providers and per-distribution source attribution.
type ProfileWithProviders = TeamStatProfile & {
  providers?: string[];
  fieldSources?: Partial<Record<
    | "shots" | "sot" | "corners" | "cards" | "fouls" | "offsides" | "saves"
    | "possession" | "passes" | "passAccuracy" | "crosses" | "longBalls"
    | "tackles" | "clearances" | "interceptions" | "blockedShots",
    string[]
  >>;
};

/**
 * Corner λ ceilings.
 *
 * No team averages more than ~9 corners in a match over a season and no match
 * averages more than ~11, so anything above these numbers is a small-sample
 * artifact of the mesh blend rather than a real expectation.
 */
export const MAX_TEAM_CORNERS  = 9.0;
export const MAX_TOTAL_CORNERS = 11.0;

/**
 * Ceiling for the combined corner multiplier (tactical × formation × wing-focus).
 *
 * The three multipliers compound: 1.12 (attacking-vs-defensive) × 1.15
 * (formation mismatch) × 1.05 (wing-focus) ≈ 1.35. Against a 10.2 anchor that
 * manufactures base λ near 13.8 before the total cap. No real top-5 league
 * match sustains that — clamp the product at 1.15.
 */
export const MAX_COMBINED_CORNER_MULT = 1.15;

/**
 * Clamp the combined tactical × formation × wing-focus corner multiplier.
 * Pure and exported so the cap is unit-testable in isolation.
 */
export function combineCornerMultipliers(
  tacticalCornerMult: number,
  formationMult: number,
  wingMult: number,
): number {
  return Math.min(
    MAX_COMBINED_CORNER_MULT,
    tacticalCornerMult * formationMult * wingMult,
  );
}

/**
 * Sample-size-aware shrinkage of the model corner λ toward the mesh mean.
 *
 * The generic blend() below applies a fixed 65% mesh weight no matter how many
 * matches the mesh actually saw. Corners have huge match-to-match variance
 * (std ≈ 3–4 on a mean of ~5), so a 5-match mesh mean is mostly noise and
 * trusting it at 65% manufactures fake Over/Under edges. The weight here grows
 * with the sample size and saturates at 0.65 — n / (n + 10):
 *
 *   n = 5  → 0.33     n = 10 → 0.50     n = 20 → 0.65 (saturation)
 *
 * The result is hard-capped at MAX_TEAM_CORNERS: no team averages more than 9
 * corners per match, so a mesh mean of 15 (a 3-match hot streak) must not be
 * able to push the λ above it.
 *
 * Pure and exported so the shrinkage is unit-testable in isolation.
 */
export function shrinkCorners(model: number, meshMean: number, samples: number): number {
  const n = Number.isFinite(samples) ? Math.max(0, samples) : 0;
  if (!Number.isFinite(meshMean) || meshMean < 0 || n <= 0) {
    return Math.min(model, MAX_TEAM_CORNERS);
  }
  const meshWeight = Math.min(0.65, n / (n + 10));
  const blended    = model * (1 - meshWeight) + meshMean * meshWeight;
  return Math.min(blended, MAX_TEAM_CORNERS);
}

export interface RealProfiles {
  home: ProfileWithProviders | null;
  away: ProfileWithProviders | null;
}

function mlToProb(ml: number | null | undefined): number | null {
  if (ml === null || ml === undefined || Number.isNaN(ml)) return null;
  if (ml > 0) return 100 / (ml + 100);
  return -ml / (-ml + 100);
}

function parseSupremacy(details: string | undefined, homeAbbrev: string): number | null {
  if (!details) return null;
  const m = details.match(/([A-Z]{2,4})\s*([+-]?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const val = parseFloat(m[2]);
  if (Number.isNaN(val)) return null;
  return m[1] === homeAbbrev ? -val : val;
}

export interface RealLambdaResult {
  lam:          LambdaSet;
  completeness: number;
  notes:        string[];
  marketProbs:  { home: number; draw: number; away: number } | null;
  deepStats:    DeepStatsVector;
  /**
   * Real per-family λ disagreement (relative |model − provider| / max) captured
   * at each blend site — the SAFEST LOCK's Λ source. 0 = no second source
   * recorded (honest absence, never synthetic jitter).
   */
  uncertainty:  LambdaUncertaintyBand;
}

/**
 * Relative spread between two REAL estimates of the same quantity (the
 * model/prior value and the provider observation it is blended with). Returns
 * 0 when either side is missing — no disagreement is recorded rather than
 * fabricated (anti-fabrication stance). Clamped to 0.5 so a single extreme
 * spread cannot wipe out an otherwise clear lock on its own.
 */
function sourceDisagreement(model: number, observed: number): number {
  if (!Number.isFinite(model) || !Number.isFinite(observed) || model <= 0 || observed <= 0) return 0;
  return Math.min(0.5, Math.abs(model - observed) / Math.max(model, observed));
}

/** Which xG layer grounded the goal lambdas (highest-preference layer used). */
export type XgSource =
  | "bzzoiro"
  | "bzzoiro-match"
  | "bzzoiro-team-avg"
  | "summary"
  | "aggregator"
  | "enrichment"
  | "proxy"
  | "anchor";

const XG_SOURCES: readonly XgSource[] = [
  "bzzoiro",
  "bzzoiro-match",
  "bzzoiro-team-avg",
  "summary",
  "aggregator",
  "enrichment",
  "proxy",
  "anchor",
];

function asXgSource(value: unknown): XgSource | null {
  return typeof value === "string" && (XG_SOURCES as readonly string[]).includes(value)
    ? value as XgSource
    : null;
}

function providerName(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const name = value.trim();
  if (/^bzzoiro(?:-|$)/i.test(name)) return "Bzzoiro";
  return isUsableProviderName(name) ? name : null;
}

function isFiniteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isUsableProviderName(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  const normalized = value.trim().toLowerCase();
  return !normalized.includes("unknown") && !normalized.includes("synthetic");
}

function cleanProviderNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.trim()).filter(isUsableProviderName))];
}

function hasProfileSamples(distribution: StatDistribution | undefined): distribution is StatDistribution {
  return Boolean(distribution && Number.isFinite(distribution.n) && distribution.n > 0 &&
    isFiniteNonnegative(distribution.mean));
}

/** Minimal structural view of the legacy enrichment xG (oracle.ts concept). */
export interface XgEnrichmentLike {
  data: {
    homeXG: number | null;
    awayXG: number | null;
  };
}

export interface ResolvedXg {
  realHomeXG: number | null;
  realAwayXG: number | null;
  /** Compatibility summary; side-specific labels are authoritative. */
  xgSource: XgSource;
  homeXgSource: XgSource;
  awayXgSource: XgSource;
  homeXgProviderName: string | null;
  awayXgProviderName: string | null;
}

/**
 * Resolve xG inputs through summary-attached xG, canonical stats, explicit
 * enrichment, a clearly marked shot proxy, then form/league anchors. Explicit
 * provider labels travel separately from the layer name. For compatibility,
 * an unlabeled legacy summary attachment retains the established Bzzoiro
 * default; other explicit labels are not coerced into a Bzzoiro layer.
 *
 * Pure (no logging) so unit tests can pin the preference order exactly.
 */
export function resolveRealXg(
  sum: MatchSummary | null,
  stats?: CanonicalMatchStats | null,
  profiles?: RealProfiles,
  enrichment?: XgEnrichmentLike | null,
): ResolvedXg {
  // xG grounding preference (highest to lowest):
  //   1. Provider xG attached to the summary (attribution is optional but never guessed)
  //   2. Provider xG from canonical stats / explicit enrichment
  //   3. Explicitly labelled shot-based proxy from observed profile data
  //   4. No xG input; the model stays on form/league anchors
  const sumXg = (sum as unknown as
    | {
        __homeXg?: number | null;
        __awayXg?: number | null;
        __homeXgSource?: string | null;
        __awayXgSource?: string | null;
        __homeXgSamples?: number | null;
        __awayXgSamples?: number | null;
      }
    | null) ?? null;
  const rawSummaryHomeXg = sumXg?.__homeXg;
  const rawSummaryAwayXg = sumXg?.__awayXg;
  const rawCanonicalHomeXg = stats?.home.xg;
  const rawCanonicalAwayXg = stats?.away.xg;
  const rawEnrichmentHomeXg = enrichment?.data.homeXG;
  const rawEnrichmentAwayXg = enrichment?.data.awayXG;
  const summaryHomeXg = isFiniteNonnegative(rawSummaryHomeXg) ? rawSummaryHomeXg : null;
  const summaryAwayXg = isFiniteNonnegative(rawSummaryAwayXg) ? rawSummaryAwayXg : null;
  const canonicalHomeXg = isFiniteNonnegative(rawCanonicalHomeXg) ? rawCanonicalHomeXg : null;
  const canonicalAwayXg = isFiniteNonnegative(rawCanonicalAwayXg) ? rawCanonicalAwayXg : null;
  const enrichmentHomeXg = isFiniteNonnegative(rawEnrichmentHomeXg) ? rawEnrichmentHomeXg : null;
  const enrichmentAwayXg = isFiniteNonnegative(rawEnrichmentAwayXg) ? rawEnrichmentAwayXg : null;
  let realHomeXG = summaryHomeXg ?? canonicalHomeXg ?? enrichmentHomeXg;
  let realAwayXG = summaryAwayXg ?? canonicalAwayXg ?? enrichmentAwayXg;

  const summarySource = (value: unknown): XgSource => {
    const knownLayer = asXgSource(value);
    if (knownLayer) return knownLayer;
    // The live scanner's summary attachment is historically Bzzoiro-backed.
    // Preserve that default for unlabeled legacy summaries; an explicit
    // provider name is retained separately below rather than coerced here.
    return typeof value !== "string" || !value.trim() ? "bzzoiro" : "summary";
  };
  let homeXgSource: XgSource = summaryHomeXg !== null
    ? summarySource(sumXg?.__homeXgSource)
    : canonicalHomeXg !== null
      ? "aggregator"
      : enrichmentHomeXg !== null
        ? "enrichment"
        : "anchor";
  let awayXgSource: XgSource = summaryAwayXg !== null
    ? summarySource(sumXg?.__awayXgSource)
    : canonicalAwayXg !== null
      ? "aggregator"
      : enrichmentAwayXg !== null
        ? "enrichment"
        : "anchor";
  let homeXgProviderName = summaryHomeXg !== null ? providerName(sumXg?.__homeXgSource) : null;
  let awayXgProviderName = summaryAwayXg !== null ? providerName(sumXg?.__awayXgSource) : null;

  const profileHasShotEvidence = (profile: ProfileWithProviders | null | undefined) =>
    hasProfileSamples(profile?.shots) && hasProfileSamples(profile?.sot);

  // Layer 3 is deliberately a proxy, not an observed xG value. Never build it
  // from empty distributions (which use mean=0 as their neutral placeholder).
  if (realHomeXG == null && profileHasShotEvidence(profiles?.home)) {
    const shots = profiles!.home!.shots.mean;
    const sot = profiles!.home!.sot.mean;
    realHomeXG = Math.max(0.15, Math.min(4.5,
      (shots - sot) * 0.05 + sot * 0.30,
    ));
    homeXgSource = "proxy";
    homeXgProviderName = null;
  }
  if (realAwayXG == null && profileHasShotEvidence(profiles?.away)) {
    const shots = profiles!.away!.shots.mean;
    const sot = profiles!.away!.sot.mean;
    realAwayXG = Math.max(0.15, Math.min(4.5,
      (shots - sot) * 0.05 + sot * 0.30,
    ));
    awayXgSource = "proxy";
    awayXgProviderName = null;
  }

  const xgSource = homeXgSource !== "anchor" ? homeXgSource : awayXgSource;
  return {
    realHomeXG,
    realAwayXG,
    xgSource,
    homeXgSource,
    awayXgSource,
    homeXgProviderName,
    awayXgProviderName,
  };
}

function profileSources(
  profile: ProfileWithProviders | null | undefined,
  field: keyof NonNullable<ProfileWithProviders["fieldSources"]>,
): string[] {
  const exact = profile?.fieldSources?.[field] ?? [];
  return cleanProviderNames(exact.filter((name) => name.trim().toLowerCase() !== "thesportsdb"));
}

function profileContributors(profile: ProfileWithProviders | null | undefined): string[] {
  return cleanProviderNames((profile?.providers ?? []).filter((name) => name.trim().toLowerCase() !== "thesportsdb"));
}

function canonicalFieldSources(
  stats: CanonicalMatchStats | null | undefined,
  side: "home" | "away",
  field: string,
): string[] {
  if (!stats) return [];
  const exact = stats.metadata.fieldSources?.[side]?.[
    field as keyof CanonicalMatchStats["home"]
  ];
  return typeof exact === "string" && isUsableProviderName(exact)
    ? [exact.trim()]
    : [];
}

function isHistoricalMeasurementBasis(value: unknown): boolean {
  return value === "average" || value === "season_average" ||
    value === "rolling_average" || value === "historical_average";
}

function canonicalFieldBasis(
  stats: CanonicalMatchStats | null | undefined,
  side: "home" | "away",
  field: "xg" | "xga" | "shots",
): "provider_stat" | "historical_average" {
  return isHistoricalMeasurementBasis(stats?.metadata.fieldMeasurementBasis?.[side]?.[field])
    ? "historical_average"
    : "provider_stat";
}

function canonicalFieldSampleSize(
  stats: CanonicalMatchStats | null | undefined,
  side: "home" | "away",
  field: "xg" | "xga" | "shots",
): number | null {
  const value = stats?.metadata.fieldSampleSizes?.[side]?.[field];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

interface ResolvedShotsInput {
  value: number | null;
  basis: "historical_average" | "provider_stat" | "model_estimate";
  sourceNames: string[];
  sampleSize: number | null;
}

function resolveShotsInput(
  profile: ProfileWithProviders | null | undefined,
  stats: CanonicalMatchStats | null | undefined,
  side: "home" | "away",
): ResolvedShotsInput {
  const profileValue = hasProfileSamples(profile?.shots) ? profile.shots.mean : null;
  const rawCanonicalValue = stats?.[side].shots;
  const canonicalValue = isFiniteNonnegative(rawCanonicalValue) ? rawCanonicalValue : null;
  const profileSourceNames = profileValue !== null ? profileSources(profile, "shots") : [];
  const canonicalSourceNames = canonicalValue !== null
    ? canonicalFieldSources(stats, side, "shots")
    : [];

  if (profileValue !== null && profileSourceNames.length > 0) {
    return {
      value: profileValue,
      basis: "historical_average",
      sourceNames: profileSourceNames,
      sampleSize: profile?.shots.n ?? null,
    };
  }
  if (canonicalValue !== null && canonicalSourceNames.length > 0) {
    return {
      value: canonicalValue,
      basis: canonicalFieldBasis(stats, side, "shots"),
      sourceNames: canonicalSourceNames,
      sampleSize: canonicalFieldSampleSize(stats, side, "shots"),
    };
  }
  if (profileValue !== null) {
    return {
      value: profileValue,
      basis: "historical_average",
      sourceNames: [],
      sampleSize: profile?.shots.n ?? null,
    };
  }
  if (canonicalValue !== null) {
    return {
      value: canonicalValue,
      basis: canonicalFieldBasis(stats, side, "shots"),
      sourceNames: [],
      sampleSize: canonicalFieldSampleSize(stats, side, "shots"),
    };
  }
  return { value: null, basis: "model_estimate", sourceNames: [], sampleSize: null };
}

function fieldLineage(
  basis: DeepStatsFieldProvenance["basis"],
  sourceNames: string[],
  sampleSize: number | null,
  note: string,
): DeepStatsFieldProvenance {
  return { basis, sourceNames: cleanProviderNames(sourceNames), sampleSize, note };
}

function buildDeepStatsProvenance(
  fx: FixtureLite,
  sum: MatchSummary | null,
  profiles: RealProfiles | undefined,
  stats: CanonicalMatchStats | null,
  xg: ResolvedXg,
  odds: MatchSummary["odds"] | FixtureLite["odds"] | null,
  marketProbs: RealLambdaResult["marketProbs"],
): {
  provenance: DeepStatsProvenance;
  sources: DeepStatsVector["sources"];
  shots: { home: number | null; away: number | null };
} {
  const fields: DeepStatsProvenance["fields"] = { home: {}, away: {} };
  const shots: { home: number | null; away: number | null } = { home: null, away: null };
  const resolvedShots: { home: ResolvedShotsInput | null; away: ResolvedShotsInput | null } = {
    home: null,
    away: null,
  };
  const providers = new Map<string, Set<string>>();
  const addSource = (name: string, coverage: string) => {
    if (!isUsableProviderName(name)) return;
    const normalized = name.trim();
    const values = providers.get(normalized) ?? new Set<string>();
    values.add(coverage);
    providers.set(normalized, values);
  };
  const addLineageSources = (lineage: DeepStatsFieldProvenance, coverage: string) => {
    for (const name of lineage.sourceNames) addSource(name, coverage);
  };
  const attachedXg = (sum as unknown as {
    __homeXgSamples?: number | null;
    __awayXgSamples?: number | null;
  } | null) ?? null;

  const xgLineage = (side: "home" | "away"): DeepStatsFieldProvenance => {
    const source = side === "home" ? xg.homeXgSource : xg.awayXgSource;
    const profile = profiles?.[side];
    if (source === "proxy") {
      const shotSources = profileSources(profile, "shots");
      const sotSources = profileSources(profile, "sot");
      const names = shotSources.length > 0 && sotSources.length > 0
        ? [...new Set([...shotSources, ...sotSources])]
        : [];
      const sampleSize = Math.min(profile?.shots.n ?? 0, profile?.sot.n ?? 0) || null;
      return fieldLineage(
        "shot_proxy",
        names,
        sampleSize,
        names.length > 0
          ? `Model λ uses a shot-based xG proxy from ${names.join(" + ")} historical shots and SOT; this is not provider-reported xG.`
          : "Model λ uses a shot-based xG proxy, but one or both input fields lack exact provider attribution; it does not count as verified xG evidence.",
      );
    }
    if (source === "anchor") {
      return fieldLineage(
        "model_estimate",
        [],
        null,
        "No source-reported xG was available; the model λ falls back to form and league anchors.",
      );
    }

    const summaryProvider = side === "home" ? xg.homeXgProviderName : xg.awayXgProviderName;
    const names = source.startsWith("bzzoiro")
      ? summaryProvider ? [summaryProvider] : ["Bzzoiro"]
      : source === "summary"
        ? summaryProvider ? [summaryProvider] : []
        : source === "aggregator"
          ? canonicalFieldSources(stats, side, "xg")
          : [];
    const attachedSampleSize = (side === "home" ? attachedXg?.__homeXgSamples : attachedXg?.__awayXgSamples) ?? null;
    const canonicalBasis = stats?.metadata.fieldMeasurementBasis?.[side]?.xg;
    const sampleSize = source === "bzzoiro-match"
      ? 1
      : source === "bzzoiro-team-avg" || source === "bzzoiro" || source === "summary"
        ? attachedSampleSize
        : source === "aggregator"
          ? canonicalFieldSampleSize(stats, side, "xg")
          : null;
    const sampleNote = sampleSize !== null
      ? ` Source sample: ${sampleSize} completed match${sampleSize === 1 ? "" : "es"}.`
      : "";
    const historicalNote = source === "aggregator" && isHistoricalMeasurementBasis(canonicalBasis)
      ? ` The input is a ${String(canonicalBasis).replaceAll("_", " ")} from completed team matches, not target-match xG.`
      : "";
    const attributionNote = names.length > 0
      ? `Grounded by provider-reported xG from ${names.join(" + ")} (${source}); the displayed value is a model forecast, not observed target-match xG.${historicalNote}${sampleNote}`
      : `A non-null xG input was returned by ${source}, but field-level provider attribution is unavailable; the displayed value is a model forecast and does not count as source-qualified xG.${historicalNote}${sampleNote}`;
    return fieldLineage(
      "model_estimate",
      names,
      sampleSize,
      attributionNote,
    );
  };

  for (const side of ["home", "away"] as const) {
    const form = sum?.[side === "home" ? "homeForm" : "awayForm"] ?? null;
    const profile = profiles?.[side] ?? null;
    const xgField = xgLineage(side);
    fields[side].xg = xgField;
    addLineageSources(xgField, `${side} expected-goals input`);

    const rawStatXga = stats?.[side].xga;
    const statXga = isFiniteNonnegative(rawStatXga) ? rawStatXga : null;
    const xgaSources = statXga === null ? [] : canonicalFieldSources(stats, side, "xga");
    const xgaBasis = canonicalFieldBasis(stats, side, "xga");
    const xgaSampleSize = statXga === null ? null : canonicalFieldSampleSize(stats, side, "xga");
    const xgaNote = xgaSources.length > 0
      ? xgaBasis === "historical_average"
        ? `Historical ${String(stats?.metadata.fieldMeasurementBasis?.[side]?.xga).replaceAll("_", " ")} xGA from completed team matches; not a target-fixture observation. Source: ${xgaSources.join(" + ")}.`
        : "Provider-supplied xGA statistic; measurement basis follows the source feed."
      : "An xGA value was returned, but field-level source attribution is unavailable; it is not counted as verified advanced evidence.";
    fields[side].xga = statXga !== null
      ? fieldLineage(xgaBasis, xgaSources, xgaSampleSize, xgaNote)
      : fieldLineage("model_estimate", [], null, "No valid source-backed xGA value was available; xGA is not inferred here.");
    if (statXga !== null) addLineageSources(fields[side].xga!, `${side} xGA`);

    const shotsInput = resolveShotsInput(profile, stats, side);
    resolvedShots[side] = shotsInput;
    shots[side] = shotsInput.value;
    const hasAnyShotValue = shotsInput.value !== null;
    const shotsNote = shotsInput.basis === "historical_average"
      ? shotsInput.sourceNames.length > 0
        ? `Historical total-shots average from completed team matches; not the target fixture's stat. Source: ${shotsInput.sourceNames.join(" + ")}.`
        : "A historical total-shots average exists, but field-level source attribution is unavailable; it is not counted as verified advanced evidence."
      : shotsInput.basis === "provider_stat"
        ? shotsInput.sourceNames.length > 0
          ? `Provider-supplied total-shots statistic from ${shotsInput.sourceNames.join(" + ")}; measurement basis follows the source feed.`
          : "A total-shots value was returned, but field-level source attribution is unavailable; it is not counted as verified advanced evidence."
        : "No source-backed total-shots value was available.";
    fields[side].shots = fieldLineage(
      hasAnyShotValue ? shotsInput.basis : "model_estimate",
      shotsInput.sourceNames,
      shotsInput.sampleSize,
      shotsNote,
    );
    if (shotsInput.sourceNames.length > 0) addLineageSources(fields[side].shots!, `${side} total shots`);

    const formSources = form?.games.length ? [form.source ?? "ESPN"] : [];
    const goalsForLineage = form?.games.length
      ? fieldLineage("team_form", formSources, form.games.length, "Average goals scored in completed team-form matches; not a target-match observation.")
      : fieldLineage("model_estimate", [], null, "Estimated from the model λ and league context; no sourced team-form average was available.");
    const goalsAgainstLineage = form?.games.length
      ? fieldLineage("team_form", formSources, form.games.length, "Average goals conceded in completed team-form matches; not a target-match observation.")
      : fieldLineage("model_estimate", [], null, "Estimated from the model λ and league context; no sourced team-form average was available.");
    fields[side].goalsFor = goalsForLineage;
    fields[side].goalsAgainst = goalsAgainstLineage;
    addLineageSources(goalsForLineage, `${side} recent form`);

    const addProfileLineage = (
      key: "shotsOnTarget" | "corners" | "cards" | "fouls",
      profileKey: "sot" | "corners" | "cards" | "fouls",
      label: string,
    ) => {
      const distribution = profile?.[profileKey];
      const hasSamples = Boolean(distribution && distribution.n > 0);
      const names = hasSamples ? profileSources(profile, profileKey) : [];
      const lineage = fieldLineage(
        "model_estimate",
        names,
        hasSamples ? distribution!.n : null,
        hasSamples && names.length > 0
          ? `Displayed ${label} value is a model estimate blended with a ${distribution!.n}-match historical average from ${names.join(" + ")}; not a target-fixture observation.`
          : hasSamples
            ? `Displayed ${label} value uses a historical sample, but exact provider attribution is unavailable; treat this as derived, not verified source evidence.`
            : `Displayed ${label} value is a model estimate from league/context baselines; no source sample is available.`,
      );
      fields[side][key] = lineage;
      addLineageSources(lineage, `${side} ${label}`);
    };
    addProfileLineage("shotsOnTarget", "sot", "shots on target");
    addProfileLineage("corners", "corners", "corners");
    addProfileLineage("cards", "cards", "cards");
    addProfileLineage("fouls", "fouls", "fouls");

    const marketSource = odds?.provider ? [odds.provider] : odds ? ["ESPN"] : [];
    const shareLineage = fieldLineage(
      "model_estimate",
      marketProbs && odds ? marketSource : [],
      null,
      marketProbs && odds
        ? "Displayed share is a model output informed by de-vigged 1X2 prices; it is not a possession observation."
        : "Displayed share is a model baseline; no source-backed possession statistic was available.",
    );
    fields[side].possession = shareLineage;
    addLineageSources(shareLineage, `${side} model share`);
  }

  const sourceBackedXg = (source: XgSource, value: number | null) =>
    source !== "anchor" && source !== "proxy" && isFiniteNonnegative(value);
  const hasQualifiedCanonicalBasis = (side: "home" | "away", field: "xg" | "xga" | "shots") =>
    isQualifiedMeasurementBasis(stats?.metadata.fieldMeasurementBasis?.[side]?.[field]);
  const hasQualifiedXg = (side: "home" | "away", source: XgSource, value: number | null) =>
    sourceBackedXg(source, value) && fields[side].xg!.sourceNames.length > 0 &&
    (source !== "aggregator" || hasQualifiedCanonicalBasis(side, "xg"));
  const sourceBackedShots = (side: "home" | "away", input: ResolvedShotsInput | null) =>
    Boolean(input && input.value !== null && input.basis !== "model_estimate" && input.sourceNames.length > 0) &&
    (input?.basis !== "provider_stat" || hasQualifiedCanonicalBasis(side, "shots"));
  const advancedEvidence = buildAdvancedEvidence({
    home: {
      xg: hasQualifiedXg("home", xg.homeXgSource, xg.realHomeXG),
      xga: isFiniteNonnegative(stats?.home.xga) &&
        (fields.home.xga!.basis === "provider_stat" || fields.home.xga!.basis === "historical_average") &&
        fields.home.xga!.sourceNames.length > 0 && hasQualifiedCanonicalBasis("home", "xga"),
      shots: sourceBackedShots("home", resolvedShots.home),
    },
    away: {
      xg: hasQualifiedXg("away", xg.awayXgSource, xg.realAwayXG),
      xga: isFiniteNonnegative(stats?.away.xga) &&
        (fields.away.xga!.basis === "provider_stat" || fields.away.xga!.basis === "historical_average") &&
        fields.away.xga!.sourceNames.length > 0 && hasQualifiedCanonicalBasis("away", "xga"),
      shots: sourceBackedShots("away", resolvedShots.away),
    },
  });

  const formEvidence = [sum?.homeForm, sum?.awayForm].some((form) => Boolean(form?.games.length));
  const h2hEvidence = Boolean(sum?.h2h?.length);
  const lineupEvidence = Boolean(sum?.lineupAvailable && sum.homeLineup.length + sum.awayLineup.length > 0);
  const oddsEvidence = Boolean(odds && [odds.homeML, odds.drawML, odds.awayML].some((value) => value != null));
  const profileEvidence = ([profiles?.home, profiles?.away] as const).some((profile) =>
    profile && profile.samples > 0 &&
    Object.entries(profile.fieldSources ?? {}).some(([field, sources]) => {
      const distribution = profile[field as keyof typeof profile] as StatDistribution | undefined;
      return hasProfileSamples(distribution) && Array.isArray(sources) &&
        cleanProviderNames(sources).length > 0;
    }),
  );
  const hasAttributedXg = (side: "home" | "away", source: XgSource, value: number | null) =>
    source !== "anchor" && source !== "proxy" && isFiniteNonnegative(value) &&
    (fields[side].xg?.sourceNames.length ?? 0) > 0;
  const sourcedXgEvidence =
    hasAttributedXg("home", xg.homeXgSource, xg.realHomeXG) ||
    hasAttributedXg("away", xg.awayXgSource, xg.realAwayXG);
  const fieldSourceNames = stats?.metadata.fieldSources
    ? [
        ...Object.values(stats.metadata.fieldSources.home),
        ...Object.values(stats.metadata.fieldSources.away),
      ].filter((name): name is string => typeof name === "string")
    : [];
  const canonicalSources = stats
    ? cleanProviderNames([
        ...(stats.metadata.sources ?? []),
        ...(stats.metadata.source ? [stats.metadata.source] : []),
        ...fieldSourceNames,
      ])
    : [];
  const hasSourcedCanonicalValue = (side: "home" | "away") =>
    Object.values(stats?.[side] ?? {}).some((value) =>
      isFiniteNonnegative(value) || typeof value === "boolean",
    );
  const statsEvidence = Boolean(stats && canonicalSources.length > 0 &&
    (hasSourcedCanonicalValue("home") || hasSourcedCanonicalValue("away")));
  const hasUsableEvidence =
    formEvidence || h2hEvidence || lineupEvidence || oddsEvidence || profileEvidence || statsEvidence || sourcedXgEvidence;
  const dataQuality = advancedEvidence.qualified ? "Real" : hasUsableEvidence ? "Mixed" : "Synthetic";
  const status = advancedEvidence.qualified ? "qualified" : hasUsableEvidence ? "rank-only" : "no-data";
  const missingDescription = advancedEvidence.missing.join(", ");
  const reason = advancedEvidence.qualified
    ? null
    : hasUsableEvidence
      ? `Rank-only: advanced-source gate requires at least ${MIN_ADVANCED_EVIDENCE_PER_TEAM} of xG, xGA, and total shots for each team (${advancedEvidence.observedTotal}/${REQUIRED_ADVANCED_EVIDENCE_TOTAL} slots observed). Missing: ${missingDescription}.`
      : "No usable source-backed inputs were found beyond fixture identity; model-generated picks must be withheld.";

  // Canonical-source metadata records contributors to the merged stats. When
  // exact field lineage exists, use it; otherwise disclose that mapping gap.
  if (stats) {
    for (const side of ["home", "away"] as const) {
      for (const [field, value] of Object.entries(stats[side])) {
        if (value === null) continue;
        const exact = stats.metadata.fieldSources?.[side]?.[
          field as keyof CanonicalMatchStats["home"]
        ];
        if (exact) addSource(exact, `${side} ${field}`);
        else {
          const names = stats.metadata.sources?.length
            ? stats.metadata.sources
            : stats.metadata.source ? [stats.metadata.source] : [];
          for (const name of names) {
            addSource(name, "Contributed canonical stats; field-level mapping unavailable for this result.");
          }
        }
      }
    }
  }
  for (const side of ["home", "away"] as const) {
    for (const name of profileContributors(profiles?.[side])) {
      addSource(name, `${side} team profile contributed; exact field coverage is shown only where attributed`);
    }
  }
  if (h2hEvidence) addSource("ESPN", "Head-to-head results used in model context");
  if (lineupEvidence) addSource("ESPN", "Confirmed lineup/context data");
  if (oddsEvidence) addSource(odds?.provider ?? "ESPN", "Bookmaker prices used as market context");

  const actualSources = [...providers.entries()]
    .map(([name, coverage]) => ({ name, coverage: [...coverage].sort().join(", ") }))
    .sort((first, second) => first.name.localeCompare(second.name));
  return {
    sources: actualSources,
    shots,
    provenance: {
      fields,
      advancedEvidence,
      hasUsableEvidence,
      dataQuality,
      status,
      reason,
    },
  };
}

export function buildRealLambdas(
  fx:       FixtureLite,
  sum:      MatchSummary | null,
  profiles?: RealProfiles,
  stats?:    CanonicalMatchStats | null,
  enrichment?: XgEnrichmentLike | null,
): RealLambdaResult {
  const notes: string[] = [];
  let completeness = 30;

  const anchors = getAnchors(fx.leagueSlug);
  notes.push(`League anchors: ${fx.leagueName} avg ${anchors.avgGoals.toFixed(2)} goals/match (${anchors.avgCorners.toFixed(1)} corners, ${anchors.avgSot.toFixed(1)} SOT).`);

  const hf = sum?.homeForm ?? null;
  const af = sum?.awayForm ?? null;

  // ── Venue: home advantage from neutral-site flag only (no team-name bias) ──
  const homeAdv = fx.neutralSite ? 1.0 : 1.08;

  // ── Match importance / dead rubber detection ─────────────────────────────
  let importanceMult = 1.0;
  const ln = fx.leagueName.toLowerCase();
  const sd = (fx.statusDetail ?? "").toLowerCase();

  const isFriendly = ln.includes("friendl") || ln.includes("pre-season") ||
                     ln.includes("preseason") || ln.includes("exhibition") ||
                     ln.includes("testimonial");
  if (isFriendly) {
    importanceMult = 0.82;
    notes.push("DEAD RUBBER / FRIENDLY: Match importance reduced — expect lower intensity, fewer goals & cards (×0.82).");
  }

  const isKnockout = /final|semi.?final|quarter.?final|round of 16|knockout|elimination|play.?off/i.test(sd + " " + ln);
  if (isKnockout) {
    importanceMult = 1.08;
    notes.push("HIGH STAKES (Knockout/Final): Elevated match importance — tighter defence, more cards, cautious play (×1.08 cards, ×0.94 goals).");
  }

  // ── Tactical style from form ──────────────────────────────────────────────
  type Style = "attacking" | "defensive" | "open" | "balanced";
  let homeStyle: Style = "balanced";
  let awayStyle: Style = "balanced";

  if (hf && hf.games.length >= 2) {
    if      (hf.gfAvg >= 2.0 && hf.gaAvg <= 0.8) homeStyle = "attacking";
    else if (hf.gfAvg <= 1.0 && hf.gaAvg <= 0.8) homeStyle = "defensive";
    else if (hf.gfAvg >= 1.5 && hf.gaAvg >= 1.5) homeStyle = "open";
  }
  if (af && af.games.length >= 2) {
    if      (af.gfAvg >= 2.0 && af.gaAvg <= 0.8) awayStyle = "attacking";
    else if (af.gfAvg <= 1.0 && af.gaAvg <= 0.8) awayStyle = "defensive";
    else if (af.gfAvg >= 1.5 && af.gaAvg >= 1.5) awayStyle = "open";
  }

  let tacticalGoalMult   = 1.0;
  let tacticalCornerMult = 1.0;
  let tacticalCardMult   = 1.0;

  // Formation + wing-focus corner multipliers, split from fmm.cornerMultiplier
  // in Step 1c so the combined product can be capped at 1.15.
  let formationMult = 1.0;
  let wingMult      = 1.0;

  if (homeStyle === "attacking" && awayStyle === "defensive") {
    tacticalGoalMult = 0.92; tacticalCornerMult = 1.12; tacticalCardMult = 1.10;
    notes.push(`TACTICAL: ${fx.home.name} (attacking) vs ${fx.away.name} (defensive) — frustration corners, tactical fouls, fewer goals.`);
  } else if (homeStyle === "open" && awayStyle === "open") {
    tacticalGoalMult = 1.12; tacticalCornerMult = 1.05; tacticalCardMult = 0.92;
    notes.push(`TACTICAL: Both teams play open/expansive — expect high-scoring, end-to-end action.`);
  } else if (homeStyle === "defensive" && awayStyle === "defensive") {
    tacticalGoalMult = 0.85; tacticalCornerMult = 0.90; tacticalCardMult = 1.05;
    notes.push(`TACTICAL: Both teams defensive — expect low-scoring, cautious match with tactical fouls.`);
  } else if (homeStyle === "attacking" && awayStyle === "attacking") {
    tacticalGoalMult = 1.08; tacticalCornerMult = 1.08;
    notes.push(`TACTICAL: Attack vs attack — goals and corners from both sides.`);
  } else {
    notes.push(`TACTICAL: ${fx.home.name} (${homeStyle}) vs ${fx.away.name} (${awayStyle}) — standard assessment.`);
  }

  // ── Player vs player form boosts ──────────────────────────────────────────
  let playerGoalBoostHome = 1.0;
  let playerGoalBoostAway = 1.0;

  if (hf && hf.games.length >= 2) {
    if (hf.gfAvg >= 2.5) {
      playerGoalBoostHome = 1.06;
      notes.push(`PLAYER FORM: ${fx.home.name} striker in hot form (${hf.gfAvg.toFixed(2)} GF/90) — +6%.`);
    }
    if (hf.gaAvg <= 0.4) {
      playerGoalBoostAway *= 0.92;
      notes.push(`PLAYER FORM: ${fx.home.name} defence dominant (${hf.gaAvg.toFixed(2)} GA/90) — opponent -8%.`);
    }
  }
  if (af && af.games.length >= 2) {
    if (af.gfAvg >= 2.5) {
      playerGoalBoostAway = 1.06;
      notes.push(`PLAYER FORM: ${fx.away.name} striker in hot form (${af.gfAvg.toFixed(2)} GF/90) — +6%.`);
    }
    if (af.gaAvg <= 0.4) {
      playerGoalBoostHome *= 0.92;
      notes.push(`PLAYER FORM: ${fx.away.name} defence dominant (${af.gaAvg.toFixed(2)} GA/90) — opponent -8%.`);
    }
  }

  // ── Lineup-based injury/absence detection ────────────────────────────────
  // When confirmed lineups are available, analyse starters to detect:
  //   - Missing striker (fewer than expected forwards) → goals down
  //   - Missing keeper (backup GK) → opponent goals up
  //   - Rotation (many reserves) → lower intensity
  if (sum?.lineupAvailable && sum.homeLineup.length > 0) {
    const homeStarters  = sum.homeLineup.filter((p) => p.starter);
    const homeForwards  = homeStarters.filter((p) => p.position === "F" || p.position === "ST" || p.position === "CF" || p.position === "LW" || p.position === "RW").length;
    const homeGK        = homeStarters.filter((p) => p.position === "GK" || p.position === "G").length;
    if (homeForwards === 0) {
      playerGoalBoostHome *= 0.88;
      notes.push(`LINEUP: ${fx.home.name} no recognised forwards in XI — attack output -12%.`);
    }
    if (homeGK === 0) {
      playerGoalBoostAway *= 1.10;
      notes.push(`LINEUP: ${fx.home.name} no recognised GK — opponent goals +10%.`);
    }
  }
  if (sum?.lineupAvailable && sum.awayLineup.length > 0) {
    const awayStarters  = sum.awayLineup.filter((p) => p.starter);
    const awayForwards  = awayStarters.filter((p) => p.position === "F" || p.position === "ST" || p.position === "CF" || p.position === "LW" || p.position === "RW").length;
    const awayGK        = awayStarters.filter((p) => p.position === "GK" || p.position === "G").length;
    if (awayForwards === 0) {
      playerGoalBoostAway *= 0.88;
      notes.push(`LINEUP: ${fx.away.name} no recognised forwards in XI — attack output -12%.`);
    }
    if (awayGK === 0) {
      playerGoalBoostHome *= 1.10;
      notes.push(`LINEUP: ${fx.away.name} no recognised GK — opponent goals +10%.`);
    }
  }

  // ── xG finishing quality ───────────────────────────────────────────────────
  let xgAdjustment = 1.0;
  if (hf && hf.games.length >= 2 && af && af.games.length >= 2) {
    const xgPerShot     = calculateXg([105, 40], "Right Foot", "Normal"); // ~0.30
    const homeFinishing = hf.gfAvg / Math.max(0.1, xgPerShot * 5);
    const awayFinishing = af.gfAvg / Math.max(0.1, xgPerShot * 5);
    xgAdjustment = clamp((homeFinishing + awayFinishing) / 2, 0.85, 1.15);
    if (Math.abs(xgAdjustment - 1.0) > 0.01) {
      notes.push(`xG model: finishing quality adjustment ×${xgAdjustment.toFixed(2)}.`);
    }
  }

  // ── xG grounding: three-layer preference chain ───────────────────────────
  // Summary-attached and canonical xG are kept distinct from the shot-based
  // proxy. The resolver preserves explicit labels and the legacy Bzzoiro
  // default for unlabeled summary attachments.
  const {
    realHomeXG,
    realAwayXG,
    xgSource,
    homeXgSource,
    awayXgSource,
    homeXgProviderName,
    awayXgProviderName,
  } = resolveRealXg(sum, stats, profiles, enrichment);
  console.log(
    `[engine] xG source for ${fx.home.name} vs ${fx.away.name}: ${xgSource} ` +
    `(${realHomeXG?.toFixed(2) ?? "anchor"} / ${realAwayXG?.toFixed(2) ?? "anchor"})`
  );

  // ── Step 1: Expected total goals from form + anchors ──────────────────────
  let totalGoals: number;
  let homeShare:  number;

  if (hf && af && hf.games.length >= 3 && af.games.length >= 3) {
    const homeExp = (hf.gfAvg * af.gaAvg / anchors.avgGoals) * homeAdv;
    const awayExp = (af.gfAvg * hf.gaAvg / anchors.avgGoals);
    totalGoals = clamp(homeExp + awayExp, 0.5, 7.0);
    homeShare  = clamp(homeExp / totalGoals, 0.2, 0.8);
    completeness += 30;
    notes.push(`Form-derived: ${hf.teamName} GF ${hf.gfAvg.toFixed(2)}/GA ${hf.gaAvg.toFixed(2)} · ${af.teamName} GF ${af.gfAvg.toFixed(2)}/GA ${af.gaAvg.toFixed(2)}. Total xG: ${totalGoals.toFixed(2)}.`);
  } else {
    totalGoals = anchors.avgGoals * homeAdv;
    homeShare  = anchors.homePossession;
    notes.push("Form insufficient — using league average baselines.");
  }

  // ── Step 1b: H2H pattern recognition — adjust λ based on historic matchup ──
  // If these two teams historically play low/high scoring vs what form suggests,
  // the H2H signal shrinks or boosts the total goals expectation by up to 12%.
  if (sum?.h2h && sum.h2h.length >= 3) {
    const h2hGoals = sum.h2h
      .map((g) => {
        const parts = g.score.split(" - ").map(Number);
        return parts.length === 2 ? parts[0] + parts[1] : null;
      })
      .filter((v): v is number => v !== null && !isNaN(v));
    if (h2hGoals.length >= 3) {
      const h2hAvg  = h2hGoals.reduce((s, v) => s + v, 0) / h2hGoals.length;
      const h2hRatio = clamp(h2hAvg / Math.max(0.5, totalGoals), 0.80, 1.20);
      // Blend: 70% model, 30% H2H signal
      const h2hAdj  = 0.70 + 0.30 * h2hRatio;
      totalGoals = clamp(totalGoals * h2hAdj, 0.5, 7.0);
      completeness += 8;
      notes.push(`H2H (${h2hGoals.length} matches): avg ${h2hAvg.toFixed(2)} goals → adj ×${h2hAdj.toFixed(2)} → ${totalGoals.toFixed(2)}.`);
    }
  }

  // ── Step 1c: Formation → λ multipliers ────────────────────────────────────
  // When lineups are confirmed, use the tactical mismatch analysis to apply
  // formation-specific goal/corner/card multipliers on top of form-derived λ.
  if (sum?.homeFormation && sum?.awayFormation) {
    try {
      const fmm = analyseFormationMismatch(sum.homeFormation, sum.awayFormation);
      totalGoals   = clamp(totalGoals   * fmm.goalMultiplier,   0.5, 7.0);
      // Split fmm.cornerMultiplier (formation base × 1.05 wing-focus when
      // either side has wingFocus > 0.80) so the combined product can be
      // capped at MAX_COMBINED_CORNER_MULT at the application site below.
      // tacticalCornerMult stays style-only here — it is combined later.
      try {
        const hProf = getFormationProfile(sum.homeFormation);
        const aProf = getFormationProfile(sum.awayFormation);
        wingMult = hProf.wingFocus > 0.80 || aProf.wingFocus > 0.80 ? 1.05 : 1.0;
      } catch {
        wingMult = 1.0;
      }
      formationMult = wingMult !== 0 ? fmm.cornerMultiplier / wingMult : fmm.cornerMultiplier;
      tacticalCardMult   *= fmm.cardMultiplier;
      completeness += 5;
      notes.push(`FORMATION: ${sum.homeFormation} vs ${sum.awayFormation} — ${fmm.description.slice(0, 80)}`);
    } catch { /* formation analysis optional */ }
  }

  // ── Step 2: Market anchor (de-vigged 1X2 + O/U) ───────────────────────────
  const odds = sum?.odds ?? fx.odds ?? null;
  let marketProbs: RealLambdaResult["marketProbs"] = null;

  if (odds) {
    completeness += 20;
    const pH = mlToProb(odds.homeML);
    const pD = mlToProb(odds.drawML);
    const pA = mlToProb(odds.awayML);
    if (pH && pD && pA) {
      const s   = pH + pD + pA;
      marketProbs = { home: pH / s, draw: pD / s, away: pA / s };
      const modelShare  = homeShare;
      const marketShare = marketProbs.home + 0.5 * marketProbs.draw;
      homeShare = clamp(0.4 * modelShare + 0.6 * marketShare, 0.2, 0.8);
      notes.push(`De-vigged odds (${odds.provider ?? "book"}): H${(marketProbs.home*100).toFixed(0)}% D${(marketProbs.draw*100).toFixed(0)}% A${(marketProbs.away*100).toFixed(0)}%. Market-weighted home share: ${(homeShare*100).toFixed(0)}%.`);
    }
    if (odds.overUnder && Number(odds.overUnder) > 0) {
      const marketTotal = Number(odds.overUnder) + 0.15;
      // Sanity guard: reject the market O/U when it is more than 1 goal
      // away from the league anchor. Real O/U lines for a top-5 league sit
      // within roughly ±1 goal of the league average. Anything further out
      // is a stale, mismatched, or malformed feed (ESPN has returned 4.5
      // for Bundesliga fixtures whose real line is 3.5). Blending toward
      // bad data produces fake model edges, so fall through to the anchor.
      if (Math.abs(marketTotal - anchors.avgGoals) <= 1.0) {
        totalGoals = clamp(0.35 * totalGoals + 0.65 * marketTotal, 0.5, 7.0);
        notes.push(`O/U ${odds.overUnder} line anchored total goals to ${totalGoals.toFixed(2)}.`);
      } else {
        notes.push(`O/U ${odds.overUnder} rejected: ${Math.abs(marketTotal - anchors.avgGoals).toFixed(2)} goals off the league anchor (${anchors.avgGoals}) — using form/anchor only.`);
      }
    }
    const sup = parseSupremacy(odds.details, fx.home.abbrev);
    if (sup !== null) {
      const shift    = clamp(sup * 0.08, -0.4, 0.4);
      const oldShare = homeShare;
      homeShare = clamp(homeShare + shift * 0.1, 0.15, 0.85);
      notes.push(`Handicap "${odds.details}" adjusted home share ${(oldShare*100).toFixed(0)}% → ${(homeShare*100).toFixed(0)}%.`);
    }
  }

  // ── Apply all multipliers ──────────────────────────────────────────────────
  totalGoals *= xgAdjustment * importanceMult * tacticalGoalMult;

  let homeGoals = totalGoals * homeShare       * playerGoalBoostHome;
  let awayGoals = totalGoals * (1 - homeShare) * playerGoalBoostAway;

  if (isKnockout) { homeGoals *= 0.94; awayGoals *= 0.94; }

  homeGoals  = clamp(homeGoals, 0.15, 5.0);
  awayGoals  = clamp(awayGoals, 0.15, 5.0);

  // Ground the goal lambdas on real xG whenever a layer above the anchor
  // produced one (65% real / 35% model — the same blend weights the O/U
  // market anchor uses). Nulls (anchor) leave the form/anchor blend untouched.
  // The pre-blend model value vs the provider observation is the goals-band
  // disagreement for the SAFEST LOCK (real source spread, never jitter).
  let uncertaintyGoals = 0;
  if (realHomeXG != null) {
    const modelHomeGoals = homeGoals;
    homeGoals = clamp(0.35 * homeGoals + 0.65 * realHomeXG, 0.15, 5.0);
    uncertaintyGoals = Math.max(uncertaintyGoals, sourceDisagreement(modelHomeGoals, realHomeXG));
    notes.push(`xG GROUNDED (${xgSource}): home λ blended toward real xG ${realHomeXG.toFixed(2)} → ${homeGoals.toFixed(2)}.`);
  }
  if (realAwayXG != null) {
    const modelAwayGoals = awayGoals;
    awayGoals = clamp(0.35 * awayGoals + 0.65 * realAwayXG, 0.15, 5.0);
    uncertaintyGoals = Math.max(uncertaintyGoals, sourceDisagreement(modelAwayGoals, realAwayXG));
    notes.push(`xG GROUNDED (${xgSource}): away λ blended toward real xG ${realAwayXG.toFixed(2)} → ${awayGoals.toFixed(2)}.`);
  }
  totalGoals = homeGoals + awayGoals;

  // ── Step 3: Derive secondary stats from anchored goal expectation ──────────
  const sec = deriveFromGoals(totalGoals, homeShare, anchors);

  const combinedCornerMult = combineCornerMultipliers(tacticalCornerMult, formationMult, wingMult);
  if (combinedCornerMult < tacticalCornerMult * formationMult * wingMult) {
    notes.push(`CORNERS MULT CAP: tactical × formation × wing ${(tacticalCornerMult * formationMult * wingMult).toFixed(3)} exceeds the ${MAX_COMBINED_CORNER_MULT.toFixed(2)} ceiling — clamped to ${combinedCornerMult.toFixed(2)} (tactical ${tacticalCornerMult.toFixed(2)} × formation ${formationMult.toFixed(3)} × wing ${wingMult.toFixed(2)}).`);
  }
  sec.homeCorners *= combinedCornerMult;
  sec.awayCorners *= combinedCornerMult;
  sec.homeCards   *= tacticalCardMult;
  sec.awayCards   *= tacticalCardMult;

  if (isFriendly) {
    sec.homeCards   *= 0.80; sec.awayCards   *= 0.80;
    sec.homeCorners *= 0.88; sec.awayCorners *= 0.88;
  }

  // ── Referee calibration: adjust cards/fouls/penalty λ by referee profile ──
  // When a specific referee is identified, this replaces the crude seeded
  // random z-score with real empirical data from that referee's history.
  const refName    = fx.statusDetail?.match(/Referee:\s*([^,]+)/)?.[1]?.trim();
  const refProfile = getRefereeProfile(refName);
  const refMult    = refereeMultipliers(refProfile, anchors.avgCards);
  if (refProfile.isKnown) {
    sec.homeCards    *= refMult.cardMult;
    sec.awayCards    *= refMult.cardMult;
    sec.homeFouls    *= refMult.foulMult;
    sec.awayFouls    *= refMult.foulMult;
    sec.redCardProb  *= refMult.redCardMult;
    sec.penaltyProb  *= refMult.penaltyMult;
    notes.push(`REFEREE: ${refProfile.name} strictness=${refProfile.strictness.toFixed(2)} → cards ×${refMult.cardMult.toFixed(2)}`);
  }

  // ── Step 4: Blend real per-team stat distributions (65% real / 35% model) ─
  // Corners are the exception: they use sample-size-aware shrinkage with a
  // per-team ceiling instead of the fixed 65% weight (see shrinkCorners).
  const blend = (model: number, distribution: StatDistribution | undefined, w = 0.65, scale = 1) => {
    if (!distribution || distribution.n <= 0 || !Number.isFinite(distribution.mean) || distribution.mean < 0) {
      return model;
    }
    const observed = distribution.mean * scale;
    return model * (1 - w) + observed * w;
  };
  const showDistribution = (distribution: StatDistribution) =>
    distribution.n > 0
      ? `${distribution.mean.toFixed(1)}±${distribution.std.toFixed(1)} (${distribution.n} samples)`
      : "N/A (not reported)";

  // Provider-vs-model disagreement per secondary family, captured at the
  // blend sites below (real profile means vs the derived model values) —
  // feeds the SAFEST LOCK's Λ band. 0 = no usable second source recorded.
  let uncertaintyShots = 0;
  let uncertaintySot = 0;
  let uncertaintyCorners = 0;
  let uncertaintyCards = 0;

  if (profiles?.home?.samples) {
    const p = profiles.home;
    const modelShots = sec.homeShots;
    sec.homeShots    = blend(sec.homeShots,    p.shots);
    if (p.shots.n > 0) uncertaintyShots = Math.max(uncertaintyShots, sourceDisagreement(modelShots, p.shots.mean));
    const modelSot = sec.homeSot;
    sec.homeSot      = blend(sec.homeSot,      p.sot);
    if (p.sot.n > 0) uncertaintySot = Math.max(uncertaintySot, sourceDisagreement(modelSot, p.sot.mean));
    const modelCorners = sec.homeCorners;
    sec.homeCorners  = shrinkCorners(sec.homeCorners, p.corners.mean, p.corners.n);
    if (p.corners.n > 0) uncertaintyCorners = Math.max(uncertaintyCorners, sourceDisagreement(modelCorners, p.corners.mean));
    const modelCards = sec.homeCards;
    sec.homeCards    = blend(sec.homeCards,    p.cards);
    if (p.cards.n > 0) uncertaintyCards = Math.max(uncertaintyCards, sourceDisagreement(modelCards, p.cards.mean));
    sec.homeFouls    = blend(sec.homeFouls,    p.fouls);
    sec.homeOffsides = blend(sec.homeOffsides, p.offsides);
    sec.homeSaves    = blend(sec.homeSaves,    p.saves);
    if (p.interceptions?.n) sec.interceptionsHome = blend(sec.interceptionsHome, p.interceptions);
    if (p.passes?.n)        sec.passesTotal        = blend(sec.passesTotal, p.passes, 0.65, 2);
    completeness += 12;
    const src = (profiles.home as ProfileWithProviders).providers?.join(" + ") || "unattributed profile";
    notes.push(`REAL DATA [${src}]: ${fx.home.name} recent profile — shots ${showDistribution(p.shots)}, corners ${showDistribution(p.corners)}, cards ${showDistribution(p.cards)}.`);
  }
  if (profiles?.away?.samples) {
    const p = profiles.away;
    const modelShots = sec.awayShots;
    sec.awayShots    = blend(sec.awayShots,    p.shots);
    if (p.shots.n > 0) uncertaintyShots = Math.max(uncertaintyShots, sourceDisagreement(modelShots, p.shots.mean));
    const modelSot = sec.awaySot;
    sec.awaySot      = blend(sec.awaySot,      p.sot);
    if (p.sot.n > 0) uncertaintySot = Math.max(uncertaintySot, sourceDisagreement(modelSot, p.sot.mean));
    const modelCorners = sec.awayCorners;
    sec.awayCorners  = shrinkCorners(sec.awayCorners, p.corners.mean, p.corners.n);
    if (p.corners.n > 0) uncertaintyCorners = Math.max(uncertaintyCorners, sourceDisagreement(modelCorners, p.corners.mean));
    const modelCards = sec.awayCards;
    sec.awayCards    = blend(sec.awayCards,    p.cards);
    if (p.cards.n > 0) uncertaintyCards = Math.max(uncertaintyCards, sourceDisagreement(modelCards, p.cards.mean));
    sec.awayFouls    = blend(sec.awayFouls,    p.fouls);
    sec.awayOffsides = blend(sec.awayOffsides, p.offsides);
    sec.awaySaves    = blend(sec.awaySaves,    p.saves);
    if (p.interceptions?.n) sec.interceptionsAway = blend(sec.interceptionsAway, p.interceptions);
    completeness += 12;
    const src = (profiles.away as ProfileWithProviders).providers?.join(" + ") || "unattributed profile";
    notes.push(`REAL DATA [${src}]: ${fx.away.name} recent profile — shots ${showDistribution(p.shots)}, corners ${showDistribution(p.corners)}, cards ${showDistribution(p.cards)}.`);
  }

  // ── Step 4b: total corners ceiling ─────────────────────────────────────────
  // No match averages more than 11 corners over a season. When the two team
  // λ's sum past that, scale both down proportionally — the surplus is a
  // small-sample artifact of the mesh blend, not signal.
  const rawTotalCorners = sec.homeCorners + sec.awayCorners;
  const expTotalCorners = Math.min(rawTotalCorners, MAX_TOTAL_CORNERS);
  if (expTotalCorners < rawTotalCorners) {
    const cornerScale = expTotalCorners / rawTotalCorners;
    sec.homeCorners *= cornerScale;
    sec.awayCorners *= cornerScale;
    notes.push(`CORNERS CAP: model total ${rawTotalCorners.toFixed(2)} exceeds the ${MAX_TOTAL_CORNERS.toFixed(1)} seasonal maximum — scaled ×${cornerScale.toFixed(2)} to ${expTotalCorners.toFixed(2)} (home ${sec.homeCorners.toFixed(2)} / away ${sec.awayCorners.toFixed(2)}).`);
  }

  notes.push(`Adjusted λ: Goals ${homeGoals.toFixed(2)}–${awayGoals.toFixed(2)} | importance ×${importanceMult.toFixed(2)} | tactical ×${tacticalGoalMult.toFixed(2)} | player form ×${playerGoalBoostHome.toFixed(2)}/${playerGoalBoostAway.toFixed(2)}.`);

  // ── Step 5: H2H and lineup completeness boosts ─────────────────────────────
  if (sum?.h2h?.length) { completeness += 10; notes.push(`H2H: ${sum.h2h.length} prior meetings used.`); }
  if (sum?.lineupAvailable)  { completeness += 10; notes.push("Confirmed lineups locked."); }

  completeness = clamp(completeness, 25, 100);

  // ── Build LambdaSet ─────────────────────────────────────────────────────────
  const lam: LambdaSet = {
    homeGoals:         clamp(homeGoals,           0.15, 5.0),
    awayGoals:         clamp(awayGoals,           0.15, 5.0),
    homeCorners:       clamp(sec.homeCorners,     1.5,  12),
    awayCorners:       clamp(sec.awayCorners,     1.5,  12),
    homeCards:         clamp(sec.homeCards,       0.5,  5.5),
    awayCards:         clamp(sec.awayCards,       0.5,  5.5),
    homeSot:           clamp(sec.homeSot,         1.5,  12),
    awaySot:           clamp(sec.awaySot,         1.5,  12),
    homeShots:         clamp(sec.homeShots,       6,    28),
    awayShots:         clamp(sec.awayShots,       6,    28),
    homeOffsides:      clamp(sec.homeOffsides,    0.5,  5.5),
    awayOffsides:      clamp(sec.awayOffsides,    0.5,  5.5),
    homeGoalKicks:     clamp(sec.homeGoalKicks,   3,    14),
    awayGoalKicks:     clamp(sec.awayGoalKicks,   3,    14),
    homeSaves:         clamp(sec.homeSaves,       1.0,  10),
    awaySaves:         clamp(sec.awaySaves,       1.0,  10),
    homeThrowIns:      clamp(sec.homeThrowIns,    8,    28),
    awayThrowIns:      clamp(sec.awayThrowIns,    8,    28),
    homeFouls:         clamp(sec.homeFouls,       6,    22),
    awayFouls:         clamp(sec.awayFouls,       6,    22),
    aerialTotal:       clamp(sec.aerialTotal,     12,   35),
    passesTotal:       clamp(sec.passesTotal,     300,  700),
    interceptionsHome: clamp(sec.interceptionsHome, 4,  16),
    interceptionsAway: clamp(sec.interceptionsAway, 4,  16),
    dribblingHome:     clamp(sec.dribblingHome,   4,    18),
    dribblingAway:     clamp(sec.dribblingAway,   4,    18),
    redCardProb:       clamp(sec.redCardProb,     0.03, 0.30),
    penaltyProb:       clamp(sec.penaltyProb,     0.10, 0.45),
    calibrationNotes:  notes,
  };

  // ── DeepStatsVector for UI ─────────────────────────────────────────────────
  const tacticsInsight = homeStyle === "balanced" && awayStyle === "balanced"
    ? `Standard tactical setup: ${fx.home.name} (${homeStyle}) vs ${fx.away.name} (${awayStyle}).`
    : `${fx.home.name} plays ${homeStyle} style vs ${fx.away.name} ${awayStyle} approach. Goal ×${tacticalGoalMult.toFixed(2)}, corners ×${combinedCornerMult.toFixed(2)}, cards ×${tacticalCardMult.toFixed(2)}.`;

  const importanceInsight = isFriendly
    ? "Low importance (Friendly/Pre-season). Rotated squads, lower intensity, fewer goals & cards."
    : isKnockout
      ? "High stakes knockout/final. Cautious defence, more cards, tighter scorelines."
      : "Standard league match. Normal competitive intensity applied.";

  const playerInsight = [
    playerGoalBoostHome !== 1.0 ? `${fx.home.name} attack boosted ×${playerGoalBoostHome.toFixed(2)}.` : null,
    playerGoalBoostAway !== 1.0 ? `${fx.away.name} attack boosted ×${playerGoalBoostAway.toFixed(2)}.` : null,
    playerGoalBoostHome === 1.0 && playerGoalBoostAway === 1.0 ? "No exceptional individual form detected." : null,
  ].filter(Boolean).join(" ");

  const { provenance, sources, shots } = buildDeepStatsProvenance(
    fx,
    sum,
    profiles,
    stats ?? null,
    { realHomeXG, realAwayXG, xgSource, homeXgSource, awayXgSource, homeXgProviderName, awayXgProviderName },
    odds,
    marketProbs,
  );
  const deepStats: DeepStatsVector = {
    homeXg:            Number(homeGoals.toFixed(2)),
    awayXg:            Number(awayGoals.toFixed(2)),
    homeXga:           isFiniteNonnegative(stats?.home.xga) ? stats!.home.xga : null,
    awayXga:           isFiniteNonnegative(stats?.away.xga) ? stats!.away.xga : null,
    homeShotsAvg:      shots.home,
    awayShotsAvg:      shots.away,
    homeGfAvg:         Number((hf?.gfAvg ?? (homeGoals / homeAdv)).toFixed(2)),
    homeGaAvg:         Number((hf?.gaAvg ?? (anchors.avgGoals - homeGoals)).toFixed(2)),
    awayGfAvg:         Number((af?.gfAvg ?? awayGoals).toFixed(2)),
    awayGaAvg:         Number((af?.gaAvg ?? (anchors.avgGoals - awayGoals)).toFixed(2)),
    homeSotAvg:        Number(sec.homeSot.toFixed(1)),
    awaySotAvg:        Number(sec.awaySot.toFixed(1)),
    homeCornersAvg:    Number(sec.homeCorners.toFixed(1)),
    awayCornersAvg:    Number(sec.awayCorners.toFixed(1)),
    homeCardsAvg:      Number(sec.homeCards.toFixed(1)),
    awayCardsAvg:      Number(sec.awayCards.toFixed(1)),
    homeFoulsAvg:      Number(sec.homeFouls.toFixed(1)),
    awayFoulsAvg:      Number(sec.awayFouls.toFixed(1)),
    homePossessionPct: Number((homeShare * 100).toFixed(0)),
    awayPossessionPct: Number(((1 - homeShare) * 100).toFixed(0)),
    marketHomeProb:    marketProbs ? Number((marketProbs.home * 100).toFixed(1)) : null,
    marketDrawProb:    marketProbs ? Number((marketProbs.draw * 100).toFixed(1)) : null,
    marketAwayProb:    marketProbs ? Number((marketProbs.away * 100).toFixed(1)) : null,
    sources,
    metadata: stats ? {
      fieldSources: stats.metadata.fieldSources,
      fieldMeasurementBasis: stats.metadata.fieldMeasurementBasis,
      fieldSampleSizes: stats.metadata.fieldSampleSizes,
    } : undefined,
    provenance,
    matchContext: {
      tactics:        tacticsInsight,
      importance:     importanceInsight,
      playerMatchups: playerInsight,
      biasStatement:  "ZERO BIAS: Both teams evaluated identically by statistical profile only. No club reputation, national team prestige, or brand preference applied. Home advantage derived solely from venue neutrality flag.",
    },
  };

  return {
    lam,
    completeness,
    notes,
    marketProbs,
    deepStats,
    uncertainty: {
      goals:   uncertaintyGoals,
      corners: uncertaintyCorners,
      cards:   uncertaintyCards,
      shots:   uncertaintyShots,
      sot:     uncertaintySot,
    },
  };
}
