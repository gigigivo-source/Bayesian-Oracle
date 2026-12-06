// ĞIGI GIVØ — Real-data lambda builder.
//
// The real path publishes only rates supported by reported xG, sufficiently
// sampled team form, canonical observations, or sufficiently sampled team
// profiles. Missing evidence stays null; it is never filled from league
// anchors, simulated values, or a proxy statistic.

import { clamp } from "./stats";
import type { LambdaSet } from "./lambdas";
import type {
  DeepStatsVector,
  LambdaStatusDetail,
} from "./types";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import type { StatDistribution, TeamStatProfile } from "./sofascore";
import type { StatsFetchResult } from "../data/aggregator";
import type { CanonicalMatchStats } from "../data/types";

// Mesh profiles carry an optional list of contributing real-data providers.
export type ProfileWithProviders = TeamStatProfile & { providers?: string[] };

/** Minimum sample sizes for form/profile-derived rates on the real path. */
export const MIN_FORM_GAMES = 3;
export const MIN_PROFILE_SAMPLES = 3;

export interface RealProfiles {
  home: ProfileWithProviders | null;
  away: ProfileWithProviders | null;
}

export type RealLambdaField = Exclude<keyof LambdaSet, "calibrationNotes">;
export type RealLambdaSet = {
  [K in RealLambdaField]: number | null;
} & Pick<LambdaSet, "calibrationNotes">;
export type RealLambdaStatuses = Record<RealLambdaField, LambdaStatusDetail>;

export interface RealLambdaResult {
  lam: RealLambdaSet;
  completeness: number;
  notes: string[];
  marketProbs: { home: number; draw: number; away: number } | null;
  deepStats: DeepStatsVector;
  /** Real matches actually observed; 0 means the sample size is unknown. */
  evidence: { samples: number; coverage: number };
  /** True when either goal rate is unavailable after xG/form evidence checks. */
  formInsufficient: boolean;
  /** Provenance for every lambda field, including explicit missing-data reasons. */
  lambdaStatuses: RealLambdaStatuses;
}

/** Which reported xG layer supplied the value. */
export type XgSource =
  | "bzzoiro"
  | "bzzoiro-match"
  | "bzzoiro-team-avg"
  | "aggregator"
  | "enrichment"
  | "SportScore"
  | "API-Football"
  | "OpenFootAPI"
  | "StatsBomb"
  | "datafc"
  | "Understat"
  | "Highlightly"
  | "FBref"
  | "mixed"
  | "unavailable";

const XG_SOURCES: readonly XgSource[] = [
  "bzzoiro",
  "bzzoiro-match",
  "bzzoiro-team-avg",
  "aggregator",
  "enrichment",
  "SportScore",
  "API-Football",
  "OpenFootAPI",
  "StatsBomb",
  "datafc",
  "Understat",
  "Highlightly",
  "FBref",
  "mixed",
  "unavailable",
];

function asXgSource(value: unknown): XgSource | null {
  return typeof value === "string" && (XG_SOURCES as readonly string[]).includes(value)
    ? value as XgSource
    : null;
}

function finiteRate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export interface XgSourceAttempt {
  source: string;
  status: "used" | "no-data" | "skipped" | "error";
  detail: string;
}

/** Minimal structural view of an external xG enrichment, with explicit lineage. */
export interface XgEnrichmentLike {
  data: {
    homeXG: number | null;
    awayXG: number | null;
  };
  /** Shared source when both sides use one provider. */
  source?: string | null;
  /** Per-side source overrides when one source fills only a missing side. */
  homeSource?: string | null;
  awaySource?: string | null;
  /** Exact observation count (1 for match xG) or conservative rolling-average n. */
  homeSamples?: number;
  awaySamples?: number;
  /** Attempt details retained even when the provider returned no usable xG. */
  sourceAttempts?: XgSourceAttempt[];
}

export interface ResolvedXg {
  realHomeXG: number | null;
  realAwayXG: number | null;
  homeXgSource: XgSource;
  awayXgSource: XgSource;
  homeSamples: number | null;
  awaySamples: number | null;
  /** Aggregate compatibility value; "mixed" when sides use different sources. */
  xgSource: XgSource;
}

/**
 * Resolve xG from reported feeds only. No shot conversion, goal proxy, or
 * league-average fallback is returned when the feed has no xG observation.
 */
export function resolveRealXg(
  sum: MatchSummary | null,
  stats?: CanonicalMatchStats | null,
  profiles?: RealProfiles,
  enrichment?: XgEnrichmentLike | null,
  statsTrace?: StatsFetchResult | null,
): ResolvedXg {
  void profiles; // A shot profile is not an xG source.
  const sumXg = (sum as unknown as
    | {
        __homeXg?: number | null;
        __awayXg?: number | null;
        __homeXgSource?: string | null;
        __awayXgSource?: string | null;
      }
    | null) ?? null;

  const fromSummaryHome = finiteRate(sumXg?.__homeXg);
  const fromSummaryAway = finiteRate(sumXg?.__awayXg);
  const fromStatsHome = finiteRate(stats?.home.xg);
  const fromStatsAway = finiteRate(stats?.away.xg);
  const fromEnrichmentHome = finiteRate(enrichment?.data.homeXG);
  const fromEnrichmentAway = finiteRate(enrichment?.data.awayXG);

  const realHomeXG = fromSummaryHome ?? fromStatsHome ?? fromEnrichmentHome;
  const realAwayXG = fromSummaryAway ?? fromStatsAway ?? fromEnrichmentAway;
  const summarySource = (source: unknown): XgSource => {
    const parsed = asXgSource(source);
    return parsed && parsed !== "unavailable" && parsed !== "mixed" ? parsed : "bzzoiro";
  };
  const statsSource = (side: "home" | "away"): XgSource => {
    const source = statsTrace?.fieldSources[side].xg ?? stats?.metadata.source;
    const parsed = asXgSource(source);
    return parsed && parsed !== "unavailable" && parsed !== "mixed" ? parsed : "aggregator";
  };
  const enrichmentSource = (side: "home" | "away"): XgSource => {
    const parsed = asXgSource(
      side === "home"
        ? enrichment?.homeSource ?? enrichment?.source
        : enrichment?.awaySource ?? enrichment?.source,
    );
    return parsed && parsed !== "unavailable" && parsed !== "mixed" ? parsed : "enrichment";
  };
  const homeXgSource: XgSource = fromSummaryHome !== null
    ? summarySource(sumXg?.__homeXgSource ?? sumXg?.__awayXgSource)
    : fromStatsHome !== null
      ? statsSource("home")
      : fromEnrichmentHome !== null
        ? enrichmentSource("home")
        : "unavailable";
  const awayXgSource: XgSource = fromSummaryAway !== null
    ? summarySource(sumXg?.__awayXgSource ?? sumXg?.__homeXgSource)
    : fromStatsAway !== null
      ? statsSource("away")
      : fromEnrichmentAway !== null
        ? enrichmentSource("away")
        : "unavailable";
  const homeSamples = fromSummaryHome !== null || fromStatsHome !== null
    ? null
    : fromEnrichmentHome !== null && Number.isFinite(enrichment?.homeSamples)
      ? Math.max(0, Math.floor(enrichment!.homeSamples!))
      : null;
  const awaySamples = fromSummaryAway !== null || fromStatsAway !== null
    ? null
    : fromEnrichmentAway !== null && Number.isFinite(enrichment?.awaySamples)
      ? Math.max(0, Math.floor(enrichment!.awaySamples!))
      : null;
  const supportedSources = [
    realHomeXG !== null ? homeXgSource : null,
    realAwayXG !== null ? awayXgSource : null,
  ].filter((source): source is XgSource => source !== null);
  const xgSource: XgSource = supportedSources.length === 0
    ? "unavailable"
    : supportedSources.every((source) => source === supportedSources[0])
      ? supportedSources[0]
      : "mixed";

  return { realHomeXG, realAwayXG, homeXgSource, awayXgSource, homeSamples, awaySamples, xgSource };
}

function formGameCount(form: TeamForm | null | undefined): number {
  return form && Array.isArray(form.games) ? form.games.length : 0;
}

function validForm(form: TeamForm | null | undefined): form is TeamForm {
  return Boolean(
    form && formGameCount(form) >= MIN_FORM_GAMES &&
    finiteRate(form.gfAvg) !== null && finiteRate(form.gaAvg) !== null,
  );
}

function formSourceName(form: TeamForm | null | undefined): string {
  return typeof form?.source === "string" && form.source.trim()
    ? form.source.trim()
    : "ESPN";
}

function observedDistribution(
  distribution: StatDistribution | null | undefined,
): (StatDistribution & { mean: number }) | null {
  if (
    !distribution || !Number.isFinite(distribution.n) || distribution.n < MIN_PROFILE_SAMPLES ||
    finiteRate(distribution.mean) === null
  ) return null;
  return { ...distribution, mean: distribution.mean as number };
}

function presentValue(
  value: unknown,
  source: string,
): { value: number; status: LambdaStatusDetail } | null {
  const parsed = finiteRate(value);
  if (parsed === null) return null;
  return {
    value: parsed,
    status: { status: "observed", source, reason: `Observed from ${source}.` },
  };
}

interface Candidate {
  value: unknown;
  source: string;
}

function resolveObservedRate(
  candidates: readonly Candidate[],
  profileDistribution: StatDistribution | null | undefined,
  profileSource: string,
  description: string,
): { value: number | null; status: LambdaStatusDetail } {
  for (const candidate of candidates) {
    const resolved = presentValue(candidate.value, candidate.source);
    if (resolved) return resolved;
  }

  const observed = observedDistribution(profileDistribution);
  if (observed) {
    return {
      value: observed.mean,
      status: {
        status: "observed",
        source: profileSource,
        samples: observed.n,
        reason: `Observed ${description} mean from ${profileSource} across ${observed.n} samples.`,
      },
    };
  }

  const seenSamples = profileDistribution?.n ?? 0;
  const shortSample = seenSamples > 0
    ? ` The available profile has ${seenSamples} sample(s); at least ${MIN_PROFILE_SAMPLES} are required.`
    : "";
  return {
    value: null,
    status: {
      status: "insufficient_data",
      reason: `No canonical observation or sufficiently sampled profile is available for ${description}.${shortSample}`,
    },
  };
}

function resolveObservedPairSum(
  candidates: readonly [Candidate, Candidate][],
  profiles: readonly [StatDistribution | null | undefined, StatDistribution | null | undefined],
  profileSource: string,
  description: string,
): { value: number | null; status: LambdaStatusDetail } {
  for (const [home, away] of candidates) {
    const homeValue = finiteRate(home.value);
    const awayValue = finiteRate(away.value);
    if (homeValue !== null && awayValue !== null) {
      return {
        value: homeValue + awayValue,
        status: {
          status: "observed",
          source: `${home.source} + ${away.source}`,
          reason: `Observed ${description} from both teams (${home.source}; ${away.source}).`,
        },
      };
    }
  }

  const homeProfile = observedDistribution(profiles[0]);
  const awayProfile = observedDistribution(profiles[1]);
  if (homeProfile && awayProfile) {
    return {
      value: homeProfile.mean + awayProfile.mean,
      status: {
        status: "observed",
        source: `${profileSource} (home + away)`,
        samples: Math.min(homeProfile.n, awayProfile.n),
        reason: `Observed ${description} profile means from both teams; home n=${homeProfile.n}, away n=${awayProfile.n}.`,
      },
    };
  }

  const missingSides = [
    !homeProfile ? `home (${profiles[0]?.n ?? 0} samples)` : null,
    !awayProfile ? `away (${profiles[1]?.n ?? 0} samples)` : null,
  ].filter(Boolean).join(" and ");
  return {
    value: null,
    status: {
      status: "insufficient_data",
      reason: `Both teams need an observed ${description} value; missing or under-sampled: ${missingSides || "both teams"}.`,
    },
  };
}

function buildRunSources(
  stats: CanonicalMatchStats | null | undefined,
  profiles?: RealProfiles,
  trace?: StatsFetchResult | null,
  homeForm?: TeamForm | null,
  awayForm?: TeamForm | null,
): DeepStatsVector["sources"] {
  const coverageBySource = new Map<string, Set<string>>();
  const add = (source: string, field: string) => {
    const fields = coverageBySource.get(source) ?? new Set<string>();
    fields.add(field);
    coverageBySource.set(source, fields);
  };

  if (stats && trace) {
    for (const side of ["home", "away"] as const) {
      for (const [key, source] of Object.entries(trace.fieldSources[side])) {
        if (stats[side][key as keyof typeof stats[typeof side]] == null) continue;
        // fieldSources records the real source that filled each field. It also
        // preserves valid attribution when a partial cache is seeded and then
        // refreshed by a new walk whose attempts cover only the missing fields.
        add(source, `${side}.${key}`);
      }
    }
  }

  for (const [side, form] of [["home", homeForm], ["away", awayForm]] as const) {
    if (!validForm(form)) continue;
    add(formSourceName(form), `${side} form`);
  }

  for (const side of ["home", "away"] as const) {
    const profile = profiles?.[side];
    if (!profile) continue;
    const hasObservedField = [
      profile.shots, profile.sot, profile.corners, profile.cards, profile.fouls,
      profile.offsides, profile.saves, profile.interceptions, profile.passes,
    ].some((distribution) => observedDistribution(distribution) !== null);
    if (!hasObservedField) continue;
    for (const provider of profile.providers ?? []) {
      if (!provider || provider === "TheSportsDB") continue;
      add(provider, `${side} team profile`);
    }
  }

  return [...coverageBySource].map(([name, fields]) => ({
    name,
    trust: null,
    coverage: [...fields].join(", "),
  }));
}

function normalizedMarketProbs(fx: FixtureLite, sum: MatchSummary | null) {
  const odds = sum?.odds ?? fx.odds ?? null;
  if (!odds) return null;
  const pHome = mlToProb(odds.homeML);
  const pDraw = mlToProb(odds.drawML);
  const pAway = mlToProb(odds.awayML);
  if (pHome === null || pDraw === null || pAway === null) return null;
  const total = pHome + pDraw + pAway;
  if (!Number.isFinite(total) || total <= 0) return null;
  return { home: pHome / total, draw: pDraw / total, away: pAway / total };
}

function mlToProb(ml: number | null | undefined): number | null {
  if (typeof ml !== "number" || !Number.isFinite(ml)) return null;
  if (ml > 0) return 100 / (ml + 100);
  if (ml < 0) return -ml / (-ml + 100);
  return null;
}

function statusForValue(value: number | null, status: LambdaStatusDetail): LambdaStatusDetail {
  return value === null && status.status !== "insufficient_data"
    ? { status: "insufficient_data", reason: "The required real value is unavailable." }
    : status;
}

function anyObservedProfileField(profile: ProfileWithProviders | null | undefined): boolean {
  if (!profile) return false;
  return [
    profile.shots, profile.sot, profile.corners, profile.cards, profile.fouls,
    profile.offsides, profile.saves, profile.interceptions, profile.passes,
  ].some((distribution) => observedDistribution(distribution) !== null);
}

function observedContextValue(
  canonicalValue: unknown,
  profileDistribution: StatDistribution | null | undefined,
): number | null {
  return finiteRate(canonicalValue) ?? observedDistribution(profileDistribution)?.mean ?? null;
}

export function buildRealLambdas(
  fx: FixtureLite,
  sum: MatchSummary | null,
  profiles?: RealProfiles,
  stats?: CanonicalMatchStats | null,
  enrichment?: XgEnrichmentLike | null,
  statsTrace?: StatsFetchResult | null,
): RealLambdaResult {
  const notes: string[] = [];
  const homeForm = sum?.homeForm ?? null;
  const awayForm = sum?.awayForm ?? null;
  const homeFormValid = validForm(homeForm);
  const awayFormValid = validForm(awayForm);
  const formPairValid = homeFormValid && awayFormValid;
  const formSamples = formPairValid
    ? Math.min(formGameCount(homeForm), formGameCount(awayForm))
    : 0;
  const homeFormSource = formSourceName(homeForm);
  const awayFormSource = formSourceName(awayForm);
  const homeProfileSamples = profiles?.home?.samples ?? 0;
  const awayProfileSamples = profiles?.away?.samples ?? 0;
  const profileSamples = homeProfileSamples > 0 && awayProfileSamples > 0
    ? Math.min(homeProfileSamples, awayProfileSamples)
    : 0;
  const {
    realHomeXG, realAwayXG, homeXgSource, awayXgSource, homeSamples, awaySamples,
  } = resolveRealXg(sum, stats, profiles, enrichment, statsTrace);
  for (const attempt of enrichment?.sourceAttempts ?? []) {
    notes.push(`xG source ${attempt.source}: ${attempt.status} — ${attempt.detail}`);
  }

  const fields = {} as Record<RealLambdaField, number | null>;
  const statuses = {} as RealLambdaStatuses;
  const setField = (field: RealLambdaField, value: number | null, status: LambdaStatusDetail) => {
    fields[field] = value;
    statuses[field] = statusForValue(value, status);
  };
  const unavailable = (reason: string): LambdaStatusDetail => ({
    status: "insufficient_data",
    reason,
  });

  // Goal λs use per-match reported xG or a sourced rolling xG mean when
  // available; otherwise both teams need at least MIN_FORM_GAMES valid GF/GA
  // observations. No league-average or home-venue multiplier is used.
  const homeFormGoals = formPairValid
    ? ((homeForm.gfAvg + awayForm.gaAvg) / 2)
    : null;
  const awayFormGoals = formPairValid
    ? ((awayForm.gfAvg + homeForm.gaAvg) / 2)
    : null;
  const homeGoalUnavailableReason =
    `No reported home xG; form-derived goal λ requires at least ${MIN_FORM_GAMES} valid games for both teams ` +
    `(home=${formGameCount(homeForm)}, away=${formGameCount(awayForm)}).`;
  const awayGoalUnavailableReason =
    `No reported away xG; form-derived goal λ requires at least ${MIN_FORM_GAMES} valid games for both teams ` +
    `(home=${formGameCount(homeForm)}, away=${formGameCount(awayForm)}).`;

  if (realHomeXG !== null) {
    const rolling = homeXgSource === "bzzoiro-team-avg";
    setField("homeGoals", realHomeXG, {
      status: rolling ? "form-derived" : "observed",
      source: homeXgSource,
      ...(homeSamples !== null ? { samples: homeSamples } : {}),
      reason: rolling
        ? `Projected from Bzzoiro rolling xG for/against averages${homeSamples !== null ? ` with a conservative minimum of n=${homeSamples} finished matches across contributing averages` : ""}.`
        : `Observed home xG reported by ${homeXgSource}.`,
    });
  } else if (homeFormGoals !== null && finiteRate(homeFormGoals) !== null) {
    setField("homeGoals", homeFormGoals, {
      status: "form-derived",
      source: `${homeFormSource} home GF + ${awayFormSource} away GA form`,
      samples: formSamples,
      reason: `Derived from observed home GF (${homeFormSource}) and away GA (${awayFormSource}) form across at least ${MIN_FORM_GAMES} games per team (home n=${formGameCount(homeForm)}, away n=${formGameCount(awayForm)}).`,
    });
  } else {
    setField("homeGoals", null, unavailable(homeGoalUnavailableReason));
  }

  if (realAwayXG !== null) {
    const rolling = awayXgSource === "bzzoiro-team-avg";
    setField("awayGoals", realAwayXG, {
      status: rolling ? "form-derived" : "observed",
      source: awayXgSource,
      ...(awaySamples !== null ? { samples: awaySamples } : {}),
      reason: rolling
        ? `Projected from Bzzoiro rolling xG for/against averages${awaySamples !== null ? ` with a conservative minimum of n=${awaySamples} finished matches across contributing averages` : ""}.`
        : `Observed away xG reported by ${awayXgSource}.`,
    });
  } else if (awayFormGoals !== null && finiteRate(awayFormGoals) !== null) {
    setField("awayGoals", awayFormGoals, {
      status: "form-derived",
      source: `${awayFormSource} away GF + ${homeFormSource} home GA form`,
      samples: formSamples,
      reason: `Derived from observed away GF (${awayFormSource}) and home GA (${homeFormSource}) form across at least ${MIN_FORM_GAMES} games per team (home n=${formGameCount(homeForm)}, away n=${formGameCount(awayForm)}).`,
    });
  } else {
    setField("awayGoals", null, unavailable(awayGoalUnavailableReason));
  }

  const sides = ["home", "away"] as const;
  for (const side of sides) {
    const profile = profiles?.[side] ?? null;
    const teamStats = stats?.[side];
    const prefix = `${side} `;

    const metric = (
      field: RealLambdaField,
      canonicalCandidates: Candidate[],
      distribution: StatDistribution | null | undefined,
      profileField: string,
      description: string,
    ) => {
      const resolved = resolveObservedRate(
        canonicalCandidates,
        distribution,
        `team profile ${side}.${profileField}`,
        description,
      );
      setField(field, resolved.value, resolved.status);
    };

    metric(`${side}Corners` as RealLambdaField, [
      { value: teamStats?.avgCornersPerGame, source: `canonical stats.${side}.avgCornersPerGame` },
      { value: teamStats?.corners, source: `canonical stats.${side}.corners` },
    ], profile?.corners, "corners", `${prefix}corners`);
    metric(`${side}Cards` as RealLambdaField, [
      { value: teamStats?.avgCardsPerGame, source: `canonical stats.${side}.avgCardsPerGame` },
      { value: teamStats?.yellowCards, source: `canonical stats.${side}.yellowCards` },
    ], profile?.cards, "cards", `${prefix}yellow cards`);
    metric(`${side}Sot` as RealLambdaField, [
      { value: teamStats?.shotsOnTarget, source: `canonical stats.${side}.shotsOnTarget` },
    ], profile?.sot, "sot", `${prefix}shots on target`);
    metric(`${side}Shots` as RealLambdaField, [
      { value: teamStats?.shots, source: `canonical stats.${side}.shots` },
    ], profile?.shots, "shots", `${prefix}shots`);
    metric(`${side}Offsides` as RealLambdaField, [
      { value: teamStats?.offsides, source: `canonical stats.${side}.offsides` },
    ], profile?.offsides, "offsides", `${prefix}offsides`);
    metric(`${side}GoalKicks` as RealLambdaField, [
      { value: teamStats?.goalKicks, source: `canonical stats.${side}.goalKicks` },
    ], null, "goalKicks", `${prefix}goal kicks`);
    metric(`${side}Saves` as RealLambdaField, [
      { value: teamStats?.saves, source: `canonical stats.${side}.saves` },
    ], profile?.saves, "saves", `${prefix}saves`);
    metric(`${side}ThrowIns` as RealLambdaField, [
      { value: teamStats?.throwIns, source: `canonical stats.${side}.throwIns` },
    ], null, "throwIns", `${prefix}throw-ins`);
    metric(`${side}Fouls` as RealLambdaField, [
      { value: teamStats?.fouls, source: `canonical stats.${side}.fouls` },
    ], profile?.fouls, "fouls", `${prefix}fouls`);
    metric(`${side === "home" ? "interceptionsHome" : "interceptionsAway"}` as RealLambdaField, [
      { value: teamStats?.interceptions, source: `canonical stats.${side}.interceptions` },
    ], profile?.interceptions, "interceptions", `${prefix}interceptions`);

    // There is intentionally no tackle/pressing fallback for dribbling.
    metric(`${side === "home" ? "dribblingHome" : "dribblingAway"}` as RealLambdaField, [
      { value: teamStats?.dribbling, source: `canonical stats.${side}.dribbling` },
    ], null, "dribbling", `${prefix}successful dribbles`);
  }

  const aerial = resolveObservedPairSum([
    [
      { value: stats?.home.aerialBattlesWon, source: "canonical stats.home.aerialBattlesWon" },
      { value: stats?.away.aerialBattlesWon, source: "canonical stats.away.aerialBattlesWon" },
    ],
  ], [null, null], "", "aerial duels won");
  setField("aerialTotal", aerial.value, aerial.status);

  const passes = resolveObservedPairSum([
    [
      { value: stats?.home.passes, source: "canonical stats.home.passes" },
      { value: stats?.away.passes, source: "canonical stats.away.passes" },
    ],
  ], [profiles?.home?.passes, profiles?.away?.passes], "team profile passes", "passes");
  setField("passesTotal", passes.value, passes.status);

  // Canonical counts do not include the exposure/sample denominator needed to
  // turn red cards or penalties into a calibrated pre-match probability.
  setField("redCardProb", null, unavailable(
    "No validated pre-match red-card event rate is available; a raw red-card count is not a probability.",
  ));
  setField("penaltyProb", null, unavailable(
    "No validated pre-match penalty event rate is available; a raw penalty count is not a probability.",
  ));

  const marketProbs = normalizedMarketProbs(fx, sum);
  const marketOdds = sum?.odds ?? fx.odds ?? null;
  const marketOddsSource = marketOdds
    ? (marketOdds.provider?.trim() || "ESPN / fixture feed")
    : null;
  const formInsufficient = fields.homeGoals === null || fields.awayGoals === null;
  if (formInsufficient) {
    notes.push("GOAL LAMBDAS UNAVAILABLE: reported xG or the minimum form evidence was not available for both teams; goal-dependent markets will be omitted.");
  } else {
    notes.push(
      `GOAL LAMBDAS: home ${fields.homeGoals!.toFixed(2)} (${statuses.homeGoals.status}) · ` +
      `away ${fields.awayGoals!.toFixed(2)} (${statuses.awayGoals.status}); no venue advantage or league-average fallback applied.`,
    );
  }
  if (marketProbs) {
    notes.push(
      `De-vigged odds${marketOddsSource ? ` from ${marketOddsSource}` : ""}: ` +
      `H${(marketProbs.home * 100).toFixed(0)}% D${(marketProbs.draw * 100).toFixed(0)}% A${(marketProbs.away * 100).toFixed(0)}%.`,
    );
  }

  const availableLambdaFields = Object.values(fields).filter((value) => value !== null).length;
  const completeness = clamp(25 + Math.round((availableLambdaFields / 28) * 55) +
    (formPairValid ? 10 : 0) + (marketProbs ? 5 : 0), 25, 100);
  const observedProfileCount = [profiles?.home, profiles?.away].filter(anyObservedProfileField).length;
  const h2hAvailable = (sum?.h2h?.length ?? 0) >= 3;
  const formObserved = formPairValid;
  const xgObserved = realHomeXG !== null || realAwayXG !== null;
  const coverageHits = [
    formObserved,
    Boolean(sum?.odds ?? fx.odds),
    h2hAvailable,
    Boolean(sum?.lineupAvailable),
    Boolean(sum?.homeFormation && sum?.awayFormation),
    observedProfileCount > 0,
    xgObserved,
    stats !== null && stats !== undefined,
  ].filter(Boolean).length;
  const evidence = {
    samples: profileSamples > 0 ? profileSamples : formSamples,
    coverage: coverageHits / 8,
  };
  notes.push(
    `REAL EVIDENCE: ${coverageHits}/8 input slots filled (coverage ${(evidence.coverage * 100).toFixed(0)}%), ` +
    `sample size ${evidence.samples > 0 ? `${evidence.samples} real matches` : "unknown"}.`,
  );

  const getStat = (side: "home" | "away", key: keyof NonNullable<typeof stats>["home"]): number | null =>
    finiteRate(stats?.[side][key]);
  const runSources = buildRunSources(stats, profiles, statsTrace, homeForm, awayForm);
  if (marketProbs && marketOddsSource) {
    const existing = runSources.find((source) => source.name === marketOddsSource);
    if (existing) existing.coverage = `${existing.coverage}, 1X2 odds`;
    else runSources.push({ name: marketOddsSource, trust: null, coverage: "1X2 odds" });
  }
  const deepStats: DeepStatsVector = {
    homeXg: realHomeXG,
    awayXg: realAwayXG,
    homeGfAvg: homeFormValid ? finiteRate(homeForm.gfAvg) : getStat("home", "goals"),
    homeGaAvg: homeFormValid ? finiteRate(homeForm.gaAvg) : getStat("home", "goalsConceded"),
    awayGfAvg: awayFormValid ? finiteRate(awayForm.gfAvg) : getStat("away", "goals"),
    awayGaAvg: awayFormValid ? finiteRate(awayForm.gaAvg) : getStat("away", "goalsConceded"),
    homeSotAvg: fields.homeSot,
    awaySotAvg: fields.awaySot,
    homeCornersAvg: fields.homeCorners,
    awayCornersAvg: fields.awayCorners,
    homeCardsAvg: fields.homeCards,
    awayCardsAvg: fields.awayCards,
    homeFoulsAvg: fields.homeFouls,
    awayFoulsAvg: fields.awayFouls,
    homePossessionPct: observedContextValue(stats?.home.possession, profiles?.home?.possession),
    awayPossessionPct: observedContextValue(stats?.away.possession, profiles?.away?.possession),
    marketHomeProb: marketProbs ? Number((marketProbs.home * 100).toFixed(1)) : null,
    marketDrawProb: marketProbs ? Number((marketProbs.draw * 100).toFixed(1)) : null,
    marketAwayProb: marketProbs ? Number((marketProbs.away * 100).toFixed(1)) : null,
    sources: runSources,
    matchContext: {
      tactics: "No tactical multiplier is applied to observed rates.",
      importance: "No match-importance multiplier is applied to observed rates.",
      playerMatchups: "No player-level multiplier is applied without sourced player data.",
      biasStatement: "No home-advantage multiplier is applied. Missing venue, weather, and referee metadata leave expected rates unchanged.",
    },
  };

  const lam: RealLambdaSet = {
    ...fields,
    calibrationNotes: notes,
  };
  return { lam, completeness, notes, marketProbs, deepStats, evidence, formInsufficient, lambdaStatuses: statuses };
}
