import type { CanonicalMatchStats } from "@/lib/data/types";
import { MEASUREMENT_BASES, type MeasurementBasis } from "@/lib/data/oracleContract";
import type { DeepStatsProvenance } from "./types";

/** Minimum source-backed advanced-stat slots required for betting qualification. */
export const MIN_ADVANCED_EVIDENCE_PER_TEAM = 2;
export const REQUIRED_ADVANCED_EVIDENCE_TOTAL = MIN_ADVANCED_EVIDENCE_PER_TEAM * 2;

type AdvancedEvidence = DeepStatsProvenance["advancedEvidence"];
type EvidenceSlots = Pick<AdvancedEvidence, "home" | "away">;

/**
 * Apply the shared xG / xGA / total-shots threshold to already-qualified slots.
 * Keep this pure so every prediction and betting consumer uses the same rule.
 */
export function buildAdvancedEvidence(slots: EvidenceSlots): AdvancedEvidence {
  const home = { ...slots.home };
  const away = { ...slots.away };
  const evidenceKeys = ["xg", "xga", "shots"] as const;
  const missing: string[] = [];
  let observedTotal = 0;

  for (const side of ["home", "away"] as const) {
    for (const key of evidenceKeys) {
      if (slots[side][key]) observedTotal++;
      else missing.push(`${side}.${key}`);
    }
  }

  const qualified =
    evidenceKeys.filter((key) => home[key]).length >= MIN_ADVANCED_EVIDENCE_PER_TEAM &&
    evidenceKeys.filter((key) => away[key]).length >= MIN_ADVANCED_EVIDENCE_PER_TEAM &&
    observedTotal >= REQUIRED_ADVANCED_EVIDENCE_TOTAL;

  return {
    home,
    away,
    minimumPerTeam: MIN_ADVANCED_EVIDENCE_PER_TEAM,
    requiredTotal: REQUIRED_ADVANCED_EVIDENCE_TOTAL,
    observedTotal,
    qualified,
    missing,
  };
}

function hasProviderAttribution(source: unknown): source is string {
  if (typeof source !== "string" || !source.trim()) return false;
  const normalized = source.trim().toLowerCase();
  return !normalized.includes("unknown") && !normalized.includes("synthetic");
}

export function isQualifiedMeasurementBasis(
  basis: unknown,
): basis is MeasurementBasis {
  // Preserve compatibility with legacy source metadata that predates explicit
  // field bases. Provider-attributed averages are valid evidence too: in
  // particular, `average` and `season_average` are not weaker than an
  // observation when the value is explicitly tied to its provider and team.
  return basis === undefined ||
    (typeof basis === "string" && MEASUREMENT_BASES.includes(basis as MeasurementBasis));
}

/**
 * Derive the betting gate from canonical raw stats using exact field lineage.
 * A populated value with only match-level source metadata is not sufficient;
 * explicit zeroes remain valid observations when a provider supplied them.
 * Point-in-time averages qualify when the provider and their measurement basis
 * have both survived the adapter-to-canonical-stats path.
 */
export function canonicalStatsAdvancedEvidence(
  stats: CanonicalMatchStats | null | undefined,
): AdvancedEvidence {
  const hasSourcedField = (
    side: "home" | "away",
    field: "xg" | "xga" | "shots",
  ): boolean => {
    const value = stats?.[side][field];
    const source = stats?.metadata.fieldSources?.[side]?.[field];
    const basis = stats?.metadata.fieldMeasurementBasis?.[side]?.[field];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 &&
      hasProviderAttribution(source) && isQualifiedMeasurementBasis(basis);
  };

  return buildAdvancedEvidence({
    home: {
      xg: hasSourcedField("home", "xg"),
      xga: hasSourcedField("home", "xga"),
      shots: hasSourcedField("home", "shots"),
    },
    away: {
      xg: hasSourcedField("away", "xg"),
      xga: hasSourcedField("away", "xga"),
      shots: hasSourcedField("away", "shots"),
    },
  });
}
