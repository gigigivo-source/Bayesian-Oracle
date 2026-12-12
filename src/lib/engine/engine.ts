// ĞIGI GIVØ — Orchestrator (L0→L11)
import { buildMatchContext } from "./context";
import { buildLambdas, type LambdaSet } from "./lambdas";
import {
  buildRealLambdas,
  MIN_PROFILE_SAMPLES,
  resolveRealXg,
  type RealLambdaField,
  type RealLambdaSet,
  type RealLambdaStatuses,
  type RealProfiles,
  type XgEnrichmentLike,
} from "./realLambdas";
import { getCachedMeshProfile } from "./dataMesh";
import { MarketEngine, type CorrectScoreGrid, type MarketLambdaSet } from "./markets";
import {
  selectTopPicks,
  isRankingExcluded,
  sourceTierOf,
  type ImportanceContext,
  type RankingContext,
  type SelectOptions,
  type SourceQualityContext,
  type TeamFormSignal,
  type RankingMode,
} from "./selector";
import { round } from "./stats";
import { assessAdvancedMetricQualification } from "./qualification";
import type { StatsFetchResult, StatsFieldSources } from "../data/aggregator";
import { SOURCE_CAPABILITIES } from "../data/sources";
import {
  fetchOracleStats,
  hasAvailableOracleSourceForField,
  oracleSourceReadiness,
  oracleStatsCacheKey,
  peekOracleStats,
  type OracleStatsFetchResult,
} from "../data/oracleStatsService";
import type { CanonicalFixtureFieldStates } from "../data/oracleContract";
import {
  fetchRealMatchEnrichment,
  mergeMarketOdds,
  missingOddsSides,
  type RealMatchEnrichment,
} from "../data/matchEnrichment";
import type { CanonicalMatchStats, MatchStatsQuery, StatField } from "../data/types";
import type { TeamStatProfile } from "./sofascore";
import type {
  AgentSignal,
  EngineResult,
  LambdaStatusDetail,
  LockedMatchObject,
  Market,
  OmittedMarketFamily,
  PredictInput,
  DeepStatsVector,
} from "./types";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";

type EngineStatsTrace = StatsFetchResult | OracleStatsFetchResult;

const AGENTS: AgentSignal[] = [
  { name: "Statistical Agent",    weight: 0.16, description: "Poisson/NegBin/Beta on split λ from real form." },
  { name: "Tactical Agent",       weight: 0.12, description: "Formation & pressing mismatch analysis." },
  { name: "Market Agent",         weight: 0.13, description: "De-vigged bookmaker odds consensus calibration." },
  { name: "Historical Agent",     weight: 0.14, description: "H2H + Elo similarity across match database." },
  { name: "Context Agent",        weight: 0.12, description: "Stage, venue, congestion & fatigue multipliers." },
  { name: "Adversarial Agent",    weight: 0.10, description: "Model-break & overperformance detection." },
  { name: "Psychological Agent",  weight: 0.11, description: "Momentum swings & recent-form spirals." },
  { name: "Referee Agent",        weight: 0.12, description: "Discipline profile vs team styles." },
];

/**
 * The four ranking modes differ ONLY in how the selector ranks an identical
 * market set, so the market build (λ → 285 markets → Dixon–Coles grid) is
 * deterministic for a fixture and is computed ONCE per fixture instead of four
 * times per `?ranking=all` request. See `buildMarketsOnce`.
 */
const ENGINE_BUILD_TTL_MS = 2_000;

function isActionablePick(m: Market): boolean {
  if (m.rejected) return false;
  if (
    m.selection === "Other Score" ||
    m.selection === "Other Goal Count" ||
    m.selection.startsWith("Not ") ||
    m.selection === "No Home Win" ||
    m.selection === "No Away Win" ||
    m.selection === "No Draw"
  ) return false;
  if (m.name.includes("Correct Score"))                      return false;
  if (m.name.includes("Exact") && m.name.includes("Goals")) return false;
  return true;
}

function rankByHit(qualified: Market[], size: number): Market[] {
  const actionable = qualified.filter(isActionablePick);
  const sorted = [...actionable].sort((a, b) => {
    if (b.ciLower !== a.ciLower) return b.ciLower - a.ciLower;
    if (b.hitRate !== a.hitRate) return b.hitRate - a.hitRate;
    return a.disagreementIndex - b.disagreementIndex;
  });

  const picked: Market[] = [];
  const familyCount: Record<string, number> = {};
  for (const m of sorted) {
    if (picked.length >= size) break;
    const count = familyCount[m.family] ?? 0;
    if (count < 2) { picked.push(m); familyCount[m.family] = count + 1; }
  }
  if (picked.length < size) {
    for (const m of sorted) {
      if (picked.length >= size) break;
      if (!picked.includes(m)) picked.push(m);
    }
  }
  return picked;
}

/**
 * The market set + score grid for one (match, λ) pair. Deterministic and
 * ranking-mode independent, so the four-mode route builds it once per fixture
 * (see `ENGINE_BUILD_TTL_MS` above) instead of four times.
 */
const marketBuildCache = new Map<string, {
  markets: Market[];
  scoreGrid?: CorrectScoreGrid;
  omittedMarketFamilies: OmittedMarketFamily[];
  expires: number;
}>();

function buildMarketsOnce(
  match: LockedMatchObject,
  lam: MarketLambdaSet,
  lambdaStatuses?: Partial<Record<RealLambdaField, LambdaStatusDetail>>,
) {
  const key = [
    match.homeTeam, match.awayTeam, match.date, match.venueType,
    match.dataCompletenessScore, match.evidenceSamples ?? 0,
    (match.evidenceCoverage ?? 0).toFixed(3),
    ...Object.entries(lam).map(([k, v]) =>
      `${k}=${typeof v === "number" ? v.toFixed(4) : v === null ? "null" : ""}`),
    JSON.stringify(lambdaStatuses ?? null),
  ].join("|");
  const hit = marketBuildCache.get(key);
  if (hit && Date.now() < hit.expires) return hit;

  const engine = new MarketEngine(match, lam, lambdaStatuses);
  const markets = engine.buildAll();
  const scoreGrid = engine.hasLambdas("homeGoals", "awayGoals")
    ? engine.correctScoreGrid()
    : undefined;
  const built = {
    markets,
    scoreGrid,
    omittedMarketFamilies: engine.omittedMarketFamilies,
    expires: Date.now() + ENGINE_BUILD_TTL_MS,
  };
  // Bound the map: it exists for the duration of a multi-mode request.
  if (marketBuildCache.size > 32) marketBuildCache.clear();
  marketBuildCache.set(key, built);
  return built;
}

interface DisplayLambdaDefinition {
  label: string;
  fields: RealLambdaField[];
  sum?: boolean;
}

const REAL_LAMBDA_DISPLAY: DisplayLambdaDefinition[] = [
  { label: "λ Home Goals", fields: ["homeGoals"] },
  { label: "λ Away Goals", fields: ["awayGoals"] },
  { label: "λ Home Corners", fields: ["homeCorners"] },
  { label: "λ Away Corners", fields: ["awayCorners"] },
  { label: "λ Home Cards", fields: ["homeCards"] },
  { label: "λ Away Cards", fields: ["awayCards"] },
  { label: "λ Home SOT", fields: ["homeSot"] },
  { label: "λ Away SOT", fields: ["awaySot"] },
  { label: "λ Home Shots", fields: ["homeShots"] },
  { label: "λ Away Shots", fields: ["awayShots"] },
  { label: "λ Total Shots", fields: ["homeShots", "awayShots"], sum: true },
  { label: "λ Home Offsides", fields: ["homeOffsides"] },
  { label: "λ Away Offsides", fields: ["awayOffsides"] },
  { label: "λ Home Goal Kicks", fields: ["homeGoalKicks"] },
  { label: "λ Away Goal Kicks", fields: ["awayGoalKicks"] },
  { label: "λ Home Saves", fields: ["homeSaves"] },
  { label: "λ Away Saves", fields: ["awaySaves"] },
  { label: "λ Home Throw-ins", fields: ["homeThrowIns"] },
  { label: "λ Away Throw-ins", fields: ["awayThrowIns"] },
  { label: "λ Total Throw-ins", fields: ["homeThrowIns", "awayThrowIns"], sum: true },
  { label: "λ Home Fouls", fields: ["homeFouls"] },
  { label: "λ Away Fouls", fields: ["awayFouls"] },
  { label: "λ Total Aerial Duels Won", fields: ["aerialTotal"] },
  { label: "λ Total Passes", fields: ["passesTotal"] },
  { label: "λ Home Interceptions", fields: ["interceptionsHome"] },
  { label: "λ Away Interceptions", fields: ["interceptionsAway"] },
  { label: "λ Home Dribbling", fields: ["dribblingHome"] },
  { label: "λ Away Dribbling", fields: ["dribblingAway"] },
  { label: "P(Red Card)", fields: ["redCardProb"] },
  { label: "P(Penalty)", fields: ["penaltyProb"] },
];

function realLambdaDisplay(realLam: RealLambdaSet): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const definition of REAL_LAMBDA_DISPLAY) {
    const values = definition.fields.map((field) => realLam[field]);
    out[definition.label] = values.some((value) => value === null)
      ? null
      : definition.sum
        ? (values as number[]).reduce((total, value) => total + value, 0)
        : values[0] ?? null;
  }
  return out;
}

function combineLambdaStatuses(
  fields: RealLambdaField[],
  statuses: RealLambdaStatuses,
): LambdaStatusDetail {
  const entries = fields.map((field) => statuses[field]);
  const status = entries.some((entry) => entry.status === "insufficient_data")
    ? "insufficient_data"
    : entries.some((entry) => entry.status === "form-derived")
      ? "form-derived"
      : "observed";
  const samples = entries.map((entry) => entry.samples).filter((value): value is number => value !== undefined);
  return {
    status,
    reason: entries.map((entry, index) => `${fields[index]}: ${entry.reason}`).join(" "),
    ...(entries.every((entry) => entry.source !== undefined)
      ? { source: entries.map((entry) => entry.source).join(" + ") }
      : {}),
    ...(samples.length ? { samples: Math.min(...samples) } : {}),
  };
}

function realLambdaDisplayStatuses(statuses: RealLambdaStatuses): Record<string, LambdaStatusDetail> {
  return Object.fromEntries(REAL_LAMBDA_DISPLAY.map((definition) => [
    definition.label,
    combineLambdaStatuses(definition.fields, statuses),
  ]));
}

function assemble(
  match:      LockedMatchObject,
  lam:        MarketLambdaSet,
  input:      PredictInput,
  extraNotes: string[],
  deepStats?: DeepStatsVector,
  opts?:      SelectOptions,
  realLam?:   RealLambdaSet,
  realStatuses?: RealLambdaStatuses,
  statsFieldSources?: StatsFieldSources,
  statsFieldLifecycle?: CanonicalFixtureFieldStates,
): EngineResult {
  // The corrected score grid the 1X2 + Correct Score families were priced from
  // — published only when both goal rates are available.
  const marketLambdas: MarketLambdaSet = realLam ?? lam;
  const marketBuild = buildMarketsOnce(match, marketLambdas, realStatuses);
  // The generated registry is cached across the four concurrent mode runs, but
  // selectors attach mode-specific factors/composite scores to Market objects.
  // Give each mode a shallow copy so one ranking cannot overwrite another's
  // returned scores or the shared registry cache.
  const markets = marketBuild.markets.map((market) => ({
    ...market,
    factors: market.factors ? { ...market.factors } : undefined,
  }));
  const { scoreGrid, omittedMarketFamilies } = marketBuild;
  const selectionOptions = realStatuses
    ? { ...opts, lambdaStatuses: realStatuses }
    : opts;
  const qualified  = markets.filter((m) => !m.rejected);
  const rejected   = markets.filter((m) => m.rejected);

  const rankOrder = rankByHit(qualified, qualified.length);
  const confidenceMap: Record<string, number> = {};
  rankOrder.forEach((m, i) => {
    confidenceMap[m.id] = 1 - i / Math.max(1, rankOrder.length - 1);
  });

  // Normal selectors keep the market quality gates. If those gates leave no
  // conventional Top-10 despite usable real/form evidence, the selector ranks
  // only markets whose required lambdas carry observed or form-derived lineage
  // and preserves their original rejection flags as Rank-Only.
  const selection = selectTopPicks(markets, lam, match.homeTeam, match.awayTeam, confidenceMap, selectionOptions);
  const { top10, top5, top3, top1 } = selection;
  const displayStatuses = realStatuses ? realLambdaDisplayStatuses(realStatuses) : undefined;
  const advancedMetricQualification = assessAdvancedMetricQualification({
    statsFieldLifecycle,
    deepStats,
    lambdaStatuses: displayStatuses,
  });
  const primaryTop1 = top1[0];
  const primaryTop1BettingQualified = Boolean(
    primaryTop1 &&
    (primaryTop1.inputEvidence?.status === "observed" || primaryTop1.inputEvidence?.status === "form-derived") &&
    !primaryTop1.rejected &&
    !selection.registryFallback &&
    !selection.rankOnlyRanking &&
    advancedMetricQualification.qualifies,
  );
  for (const pick of top10) {
    const bettingQualified = primaryTop1BettingQualified && pick.id === primaryTop1?.id;
    const reasons = [
      selection.rankOnlyRanking
        ? "Normal qualification gates returned no conventional picks; this evidence-backed list is rank-only."
        : null,
      selection.registryFallback
        ? "No usable evidence remained across the registry; this is not a betting approval."
        : null,
      match.fallbackMode ? "The match is marked fallback/low-confidence by the real-data engine." : null,
      pick.inputEvidence?.status !== "observed" && pick.inputEvidence?.status !== "form-derived"
        ? "This market lacks observed or form-derived lambda lineage."
        : null,
      !advancedMetricQualification.qualifies
        ? `Real-stat evidence threshold not met: ${advancedMetricQualification.reason}`
        : null,
      pick.rejected ? `Market quality gate rejected this pick: ${pick.rejectReason ?? "insufficient confidence evidence"}.` : null,
      pick.id !== primaryTop1?.id ? "Only the primary Top-1 can be betting-qualified." : null,
    ].filter((reason): reason is string => reason !== null);
    pick.qualification = {
      status: bettingQualified ? "betting-qualified" : "rank-only",
      reason: bettingQualified
        ? `Primary Top-1 passed the market and real-stat evidence gates: ${advancedMetricQualification.reason}`
        : reasons.join(" ") || "Rank-only display; not betting approval.",
    };
  }
  const qualificationStatus = top10.length === 0
    ? "no-data"
    : primaryTop1BettingQualified
      ? "betting-qualified"
      : "rank-only";
  const qualificationReason = qualificationStatus === "no-data"
    ? selection.skipped ?? "No selectable market is available from the current evidence."
    : qualificationStatus === "betting-qualified"
      ? top10[0]?.qualification?.reason ?? "Primary Top-1 passed all qualification gates."
      : top10[0]?.qualification?.reason ?? "Rank-only output; not betting approval.";

  // Chip-only families (Consecutive Goals) never occupy ranked/tiered output
  // slots either — the selector already excludes them from top1/3/5/10 and
  // this keeps the legacy safe-mode tiers aligned (Part 3: only reachable via
  // the dedicated UI chip). Ranking logic and factor weights are untouched.
  const safeMode = qualified
    .filter((m) => !isRankingExcluded(m) && isActionablePick(m) && m.hitRate > 0.8 && m.disagreementIndex < 0.08 && m.ciWidth < 0.05 && m.mqs > 8.0)
    .sort((a, b) => b.hitRate - a.hitRate)
    .slice(0, 12);

  const ultraSafe = qualified
    .filter((m) => !isRankingExcluded(m) && isActionablePick(m) && m.hitRate > 0.9 && m.disagreementIndex < 0.04 && m.ciLower > 0.88 && m.mqs > 8.8)
    .sort((a, b) => b.ciLower - a.ciLower)
    .slice(0, 8);

  const familyCounts: Record<string, number> = {};
  for (const m of markets) familyCounts[m.family] = (familyCounts[m.family] ?? 0) + 1;

  const roundNullable = (value: number | null, digits: number): number | null =>
    value === null ? null : round(value, digits);
  const roundNullableSum = (home: number | null, away: number | null, digits: number): number | null =>
    home === null || away === null ? null : round(home + away, digits);
  const legacyLambdas: Record<string, number | null> = {
    "λ Home Goals":      roundNullable(lam.homeGoals, 2),
    "λ Away Goals":      roundNullable(lam.awayGoals, 2),
    "λ Home Corners":    roundNullable(lam.homeCorners, 2),
    "λ Away Corners":    roundNullable(lam.awayCorners, 2),
    "λ Home Cards":      roundNullable(lam.homeCards, 2),
    "λ Away Cards":      roundNullable(lam.awayCards, 2),
    "λ Home SOT":        roundNullable(lam.homeSot, 2),
    "λ Away SOT":        roundNullable(lam.awaySot, 2),
    "λ Total Shots":     roundNullableSum(lam.homeShots, lam.awayShots, 2),
    "λ Total Throw-ins": roundNullableSum(lam.homeThrowIns, lam.awayThrowIns, 2),
    "P(Red Card)":       roundNullable(lam.redCardProb, 3),
    "P(Penalty)":        roundNullable(lam.penaltyProb, 3),
  };
  const lambdas = realLam ? realLambdaDisplay(realLam) : legacyLambdas;

  return {
    match, input, lambdas, scoreGrid, deepStats, agents: AGENTS,
    ...(displayStatuses ? { lambdaStatuses: displayStatuses } : {}),
    ...(statsFieldSources ? { fieldSources: statsFieldSources } : {}),
    ...(statsFieldLifecycle ? { statsFieldLifecycle: structuredClone(statsFieldLifecycle) } : {}),
    omittedMarketFamilies,
    markets, top1, top3, top5, top10,
    registryFallback: selection.registryFallback ?? false,
    rankOnlyRanking: selection.rankOnlyRanking ?? false,
    noUsableEvidence: selection.noUsableEvidence ?? false,
    qualification: {
      status: qualificationStatus,
      reason: qualificationReason,
      advancedMetrics: advancedMetricQualification,
    },
    safeMode, ultraSafe, rejected, familyCounts,
    totalMarkets:    markets.length,
    qualifiedMarkets: qualified.length,
    calibrationNotes: [
      ...extraNotes,
      "Market families were evaluated only when their required lambda inputs were available.",
      ...(selection.rankOnlyRanking
        ? ["Rank-only evidence-backed ranking used: normal market-quality gates returned no conventional picks, so only markets with observed/form-derived lambda lineage are shown; original rejection flags are retained."]
        : []),
      ...(selection.noUsableEvidence
        ? ["No usable evidence exists across the generated registry; no ranking was fabricated."]
        : []),
      ...(selection.registryFallback && !selection.noUsableEvidence
        ? ["Legacy full-registry ranking fallback used; every returned entry retains its original rejection/verifiability flags and is rank-only, not betting approval."]
        : []),
    ],
    generatedAt:     new Date().toISOString(),
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Manual / simulated entry (text-based, L0 kernel). */
export function runEngine(input: PredictInput): EngineResult {
  const { match, home, away } = buildMatchContext(input);
  const lam = buildLambdas(match, home, away);
  return assemble(match, lam, input, lam.calibrationNotes);
}

/** Real-data entry — grounds oracle in ESPN form + market odds. */
export function runEngineFromReal(
  fx:       FixtureLite,
  sum:      MatchSummary | null,
  profiles?: RealProfiles,
  opts?:    SelectOptions,
  statsTrace?: EngineStatsTrace | null,
  xgEnrichment?: XgEnrichmentLike | null,
): EngineResult {
  // Carry the complete aggregator result into real-lambda provenance. When a
  // trace is supplied it is authoritative for both the stats and its source map.
  const stats = statsTrace ? statsTrace.stats : opts?.stats ?? null;
  const { lam, completeness, notes, deepStats, evidence, formInsufficient, lambdaStatuses } =
    buildRealLambdas(fx, sum, profiles, stats, xgEnrichment, statsTrace);
  const buildOpts = { ...opts, stats, lambdaStatuses };

  const stage = /final/i.test(fx.statusDetail ?? "")
    ? "Final"
    : /cup|copa|champions|europa|libertadores|world|euro|nations/i.test(fx.leagueName)
      ? "Knockout / Group"
      : "League Match";

  // Only a referee the feed actually named is published (`statusDetail` carries
  // "Referee: <name>" when ESPN supplies one); otherwise the field says so
  // instead of inventing an official.
  const refereeName =
    fx.statusDetail?.match(/Referee:\s*([^,]+)/)?.[1]?.trim() || "Not reported by feed";

  const match: LockedMatchObject = {
    homeTeam:  fx.home.name,
    awayTeam:  fx.away.name,
    venue:     sum?.venue ?? fx.venue ?? (fx.neutralSite ? "Neutral Venue" : `${fx.home.name} (Home)`),
    venueType: fx.neutralSite ? "NEUTRAL" : "HOME",
    date:      fx.date.slice(0, 10),
    timeUtc:   new Date(fx.date).toISOString().slice(11, 16) + " UTC",
    tournamentStage:       stage,
    refereeName,
    // No weather feed is integrated: saying so is the honest value, and
    // `weatherMultipliers("")` correctly applies no adjustment.
    weatherForecast:       "No weather feed integrated",
    // Injury/suspension data is not fetched on this path, so no flags are
    // claimed (previously this published prose that looked like data).
    keyInjuryFlags:        [],
    dataCompletenessScore: formInsufficient ? Math.min(44, Math.round(completeness)) : Math.round(completeness),
    fallbackMode:          formInsufficient || completeness < 45,
    evidenceSamples:       evidence.samples,
    evidenceCoverage:      evidence.coverage,
  };

  const input: PredictInput = {
    auto:   true,
    match:  `${fx.home.name} vs ${fx.away.name}`,
    league: fx.leagueName,
    date:   fx.date.slice(0, 10),
  };

  // Keep unavailable rates nullable through ranking as well as assembly. The
  // selector's λ resolvers treat missing/non-finite mappings as unavailable;
  // this avoids relying on a cast or JavaScript null-to-zero coercion.
  return assemble(
    match,
    lam,
    input,
    notes,
    deepStats,
    buildOpts,
    lam,
    lambdaStatuses,
    statsTrace?.fieldSources,
    statsTrace && "lifecycle" in statsTrace ? statsTrace.lifecycle : undefined,
  );
}

/** In-flight mesh-profile fetch, keyed per (team, league, cutoff, request signal). */
interface MeshInFlightEntry {
  signal?: AbortSignal;
  promise: Promise<Awaited<ReturnType<typeof getCachedMeshProfile>>>;
}
const meshInFlight = new Map<string, MeshInFlightEntry[]>();

function meshProfileOnce(team: string, leagueSlug: string, beforeDate?: string, signal?: AbortSignal) {
  const key = `${leagueSlug}|${team}|${beforeDate ?? ""}`;
  const entries = meshInFlight.get(key) ?? [];
  const existing = entries.find((entry) => entry.signal === signal);
  if (existing) return existing.promise;

  let entry: MeshInFlightEntry;
  const walk = getCachedMeshProfile(team, leagueSlug, beforeDate, signal)
    .catch(() => null)
    .finally(() => {
      const remaining = (meshInFlight.get(key) ?? []).filter((candidate) => candidate !== entry);
      if (remaining.length > 0) meshInFlight.set(key, remaining);
      else meshInFlight.delete(key);
    });
  entry = { signal, promise: walk };
  entries.push(entry);
  meshInFlight.set(key, entries);
  return walk;
}

// These are the per-team profile fields buildRealLambdas consumes. A profile
// sample count alone is insufficient: missing fields are still missing.
const REQUIRED_PROFILE_FIELDS = [
  "shots", "sot", "corners", "cards", "fouls", "offsides", "saves", "interceptions", "passes",
] as const satisfies readonly (keyof TeamStatProfile)[];

// These engine/deep-stat inputs have no team-profile fallback, so a complete
// profile cannot justify skipping a registered source that could supply them.
const CANONICAL_ONLY_ENGINE_FIELDS = [
  "goalKicks", "throwIns", "aerialBattlesWon", "dribbling", "xga",
] as const satisfies readonly StatField[];

function missingProfileFields(profiles?: RealProfiles): string[] {
  const missing: string[] = [];
  for (const side of ["home", "away"] as const) {
    const profile = profiles?.[side] ?? null;
    for (const field of REQUIRED_PROFILE_FIELDS) {
      const distribution = profile?.[field];
      if (
        !distribution || !Number.isFinite(distribution.n) || distribution.n < MIN_PROFILE_SAMPLES ||
        distribution.mean === null || !Number.isFinite(distribution.mean) || distribution.mean < 0
      ) {
        missing.push(`${side}.${field}`);
      }
    }
  }
  return missing;
}

function statsQueryForFixture(fx: FixtureLite): MatchStatsQuery {
  return {
    leagueSlug: fx.leagueSlug,
    eventId:    fx.id,
    homeTeam:   fx.home.name,
    awayTeam:   fx.away.name,
    date:       fx.date,
    // Pre-match fixtures have no match statistics yet — sources route to
    // historical team stats instead of an empty /fixtures/statistics call.
    state:      fx.state,
  };
}

/** Emit the production Oracle source-attempt summary in the legacy aggregator log format. */
function logAggregatorAttempts(trace: EngineStatsTrace | null): void {
  if (!trace || ("from_cache" in trace && trace.from_cache)) return;
  for (const attempt of trace.attempts) {
    const skipped = (attempt.status === "unavailable" || attempt.status === "cooldown") &&
      (attempt.reason === "not-applicable" || attempt.reason === "key-missing" || attempt.reason === "cooldown");
    if (skipped) {
      console.log(`[aggregator] ${attempt.source} → SKIP (${attempt.reason})`);
      continue;
    }
    const succeeded = attempt.status === "ok" && attempt.fields > 0;
    console.log(`[aggregator] ${attempt.source} → ${succeeded ? "SUCCESS" : "FAIL"}`);
  }
}

/** Emit one honest outcome for every registered canonical xG provider. */
function logXgSourceTrace(fx: FixtureLite, trace: EngineStatsTrace | null): void {
  const readiness = new Map(
    oracleSourceReadiness(statsQueryForFixture(fx)).map((row) => [row.source, row]),
  );
  const xgSources = Object.entries(SOURCE_CAPABILITIES)
    .filter((entry): entry is [string, StatField[]] => Boolean(entry[1]?.includes("xg")))
    .map(([source]) => source);

  for (const source of xgSources) {
    const fromSides = (["home", "away"] as const).filter((side) =>
      trace?.stats?.[side].xg != null && trace.fieldSources[side].xg === source,
    );
    if (fromSides.length > 0) {
      console.log(`[engine][xG source] ${source}: used for ${fromSides.join(" + ")} xG.`);
      continue;
    }

    const attempt = trace?.attempts.find((row) => row.source === source);
    if (attempt) {
      const detail = attempt.status === "ok" && attempt.fields > 0
        ? `merged ${attempt.fields} field(s) but contributed no xG in the canonical trace`
        : `${attempt.status}${attempt.reason ? ` (${attempt.reason})` : ""}: ${attempt.detail ?? "no usable xG"}`;
      console.log(`[engine][xG source] ${source}: ${detail}.`);
      continue;
    }

    const state = readiness.get(source);
    if (!state?.registered) {
      console.log(`[engine][xG source] ${source}: skipped — no registered handler.`);
    } else if (state.coolingDown) {
      console.log(`[engine][xG source] ${source}: skipped — source cooldown is active.`);
    } else if (state.requiresEnv.length > 0 && state.keyPresent === false) {
      console.log(`[engine][xG source] ${source}: skipped — missing ${state.requiresEnv.join(" or ")}.`);
    } else if (state.applicable === false) {
      console.log(`[engine][xG source] ${source}: not applicable to ${fx.leagueSlug} / ${fx.state ?? "unknown"}.`);
    } else {
      console.log(`[engine][xG source] ${source}: not attempted — no per-source attempt is present in the canonical trace.`);
    }
  }
}

/** In-flight stats query, shared by modes owned by the same request signal. */
interface StatsInFlightEntry {
  signal?: AbortSignal;
  promise: Promise<OracleStatsFetchResult>;
}
const statsInFlight = new Map<string, StatsInFlightEntry[]>();

function fetchStatsOnce(
  fx: FixtureLite,
  signal?: AbortSignal,
  onBackgroundTask?: (task: Promise<void>) => void,
  globalDeadlineMs?: number,
): Promise<OracleStatsFetchResult> {
  const key = `${fx.leagueSlug}|${fx.id}|${fx.state ?? ""}`;
  const entries = statsInFlight.get(key) ?? [];
  const existing = entries.find((entry) => entry.signal === signal);
  if (existing) return existing.promise;

  const query = statsQueryForFixture(fx);
  let entry: StatsInFlightEntry;
  const walk = fetchOracleStats(query, {
    ...(signal ? { signal } : {}),
    ...(globalDeadlineMs !== undefined ? { global_deadline_ms: Math.max(1, globalDeadlineMs) } : {}),
    ...(onBackgroundTask ? {
      return_initial_on_first_result: true,
      on_background_task: onBackgroundTask,
    } : {}),
  }).catch((): OracleStatsFetchResult => ({
    stats: null,
    cacheKey: oracleStatsCacheKey(query),
    attempts: [],
    fieldSources: { home: {}, away: {} },
    lifecycle: {},
    requested_fields: [],
    version: 2,
    initial_deadline_expired: false,
    from_cache: false,
  })).finally(() => {
    const remaining = (statsInFlight.get(key) ?? []).filter((candidate) => candidate !== entry);
    if (remaining.length > 0) statsInFlight.set(key, remaining);
    else statsInFlight.delete(key);
  });
  entry = { signal, promise: walk };
  entries.push(entry);
  statsInFlight.set(key, entries);
  return walk;
}

/** Real-data + mesh profiles (async — used by live single-match route). */
export async function runEngineFromRealWithProfiles(
  fx:          FixtureLite,
  sum:         MatchSummary | null,
  liveStats?:  Record<string, number> | null,
  rankingMode?: RankingMode,
  beforeDate?: string,
  options: {
    signal?: AbortSignal;
    enrichment?: RealMatchEnrichment;
    onBackgroundTask?: (task: Promise<void>) => void;
    /** Bound the first-real-result wait to the caller's remaining request runway. */
    statsDeadlineMs?: number;
  } = {},
): Promise<EngineResult> {
  let profiles: RealProfiles | undefined;
  try {
    const [home, away] = await Promise.all([
      meshProfileOnce(fx.home.name, fx.leagueSlug, beforeDate, options.signal),
      meshProfileOnce(fx.away.name, fx.leagueSlug, beforeDate, options.signal),
    ]);
    if (home || away) profiles = { home, away };
  } catch {
    profiles = undefined;
  }

  const pointInTime = beforeDate !== undefined;
  // A cutoff makes caller-supplied ESPN summaries, market quotes, xG values,
  // scores, and live state untrusted: those objects carry no as-of timestamp.
  // Keep only fixture identity/venue metadata and the cutoff-filtered profiles.
  const predictionFixtureBase: FixtureLite = pointInTime
    ? {
        ...fx,
        state: "pre",
        statusDetail: "Scheduled (point-in-time)",
        clock: undefined,
        odds: null,
        home: { ...fx.home, score: null, record: null, form: null },
        away: { ...fx.away, score: null, record: null, form: null },
      }
    : fx;
  const summaryForPrediction = pointInTime ? null : sum;

  // Profiles cover secondary rates, but not xG or every canonical-only lambda
  // input. Walk only when coverage is incomplete or an eligible source can fill
  // a missing field; otherwise the no-network readiness snapshot below still
  // reports why each xG provider was skipped without probing ineligible feeds.
  const missingProfileCoverage = missingProfileFields(profiles);
  const profilesCoverInputs = missingProfileCoverage.length === 0;
  const statsQuery = statsQueryForFixture(fx);
  const cachedStatsTrace = profilesCoverInputs && !pointInTime
    ? peekOracleStats(statsQuery)
    : null;
  const cachedStats = cachedStatsTrace?.stats ?? null;
  const existingXg = resolveRealXg(summaryForPrediction, cachedStats, profiles);
  const hasResolvedXgPair = existingXg.realHomeXG !== null && existingXg.realAwayXG !== null;
  const xgSourceAvailable =
    profilesCoverInputs && !pointInTime && !hasResolvedXgPair
      ? hasAvailableOracleSourceForField("xg", statsQuery)
      : false;
  const missingCanonicalFields = CANONICAL_ONLY_ENGINE_FIELDS.filter(
    (field) => cachedStats?.home[field] == null || cachedStats?.away[field] == null,
  );
  const canonicalSourceAvailable =
    profilesCoverInputs && !pointInTime &&
    missingCanonicalFields.some((field) => hasAvailableOracleSourceForField(field, statsQuery));
  const shouldRunAggregator = !pointInTime && (
    !profilesCoverInputs || xgSourceAvailable || canonicalSourceAvailable
  );

  let statsTrace: OracleStatsFetchResult | null = cachedStatsTrace;
  if (pointInTime) {
    console.log(
      `[engine] point-in-time mode for ${fx.home.name} vs ${fx.away.name} — ` +
      "ignoring un-timestamped summary/live fields and skipping current canonical/market sources",
    );
  } else if (shouldRunAggregator) {
    if (!profilesCoverInputs) {
      console.log(
        `[engine] profile coverage missing ${missingProfileCoverage.join(", ")} for ` +
        `${fx.home.name} vs ${fx.away.name} — running aggregator walk`,
      );
    } else {
      const lookupReasons = [
        !hasResolvedXgPair
          ? `reported xG is incomplete${xgSourceAvailable ? " and a registered xG source is eligible" : "; walking sources to record every applicable/gated outcome"}`
          : null,
        canonicalSourceAvailable
          ? "canonical-only engine/deep-stat inputs are missing and a capable source is available"
          : null,
      ].filter((reason): reason is string => reason !== null);
      console.log(
        `[engine] ${lookupReasons.join("; ")} for ${fx.home.name} vs ${fx.away.name} — running aggregator walk`,
      );
    }

    // The full priority walk has no first-N cutoff. Partial results keep moving
    // through every registered source that could fill a still-null field.
    statsTrace = await fetchStatsOnce(
      fx,
      options.signal,
      options.onBackgroundTask,
      options.statsDeadlineMs,
    );
  } else {
    const skipReason = hasResolvedXgPair
      ? "reported/cached xG and profiles cover required inputs; no canonical-only source can fill a missing field"
      : "profiles cover inputs and no canonical source lookup is required";
    console.log(`[engine] ${skipReason} for ${fx.home.name} vs ${fx.away.name} — skipping aggregator walk`);
  }

  logAggregatorAttempts(statsTrace);
  const stats = statsTrace?.stats ?? null;
  const xgBeforeExternal = resolveRealXg(summaryForPrediction, stats, profiles, null, statsTrace);
  const needXg = xgBeforeExternal.realHomeXG === null || xgBeforeExternal.realAwayXG === null;
  if (needXg && !pointInTime) logXgSourceTrace(fx, statsTrace);

  const initialOdds = pointInTime
    ? null
    : mergeMarketOdds(summaryForPrediction?.odds ?? null, predictionFixtureBase.odds ?? null);
  const needOdds = missingOddsSides(initialOdds).length > 0;
  const external = options.enrichment ?? await fetchRealMatchEnrichment(predictionFixtureBase, initialOdds, {
    needXg,
    needOdds,
    pointInTime,
    signal: options.signal,
  });
  const finalOdds = pointInTime ? null : external.odds ?? initialOdds;
  const predictionFx = finalOdds ? { ...predictionFixtureBase, odds: finalOdds } : predictionFixtureBase;
  const predictionSum = summaryForPrediction
    ? ({ ...summaryForPrediction, odds: finalOdds } as MatchSummary)
    : null;

  const opts: SelectOptions = {
    stats,
    context:       buildRankingContext(predictionFx, predictionSum),
    sourceQuality: buildSourceQuality(predictionSum, stats, profiles),
    rankingMode,
  };

  const result = runEngineFromReal(
    predictionFx,
    predictionSum,
    profiles,
    opts,
    statsTrace,
    external.xg,
  );

  // In-play re-calibration — lock markets already decided mid-match
  if (!pointInTime && fx.state === "in" && liveStats) {
    applyLiveLock(fx, result, liveStats);
  }
  return result;
}

// ─── Ranking context for the single-match route ───────────────────────────────

/** Map an ESPN TeamForm onto the selector's TeamFormSignal. */
function teamFormSignal(name: string, tf: TeamForm | null): TeamFormSignal | null {
  if (!tf || !tf.games.length) return null;
  return {
    teamName: name,
    games:    tf.games.length,
    gfAvg:    tf.gfAvg,
    gaAvg:    tf.gaAvg,
    points:   tf.points,
  };
}

/** Derive match-importance flags from the fixture's league name + status. */
function deriveImportance(fx: FixtureLite): ImportanceContext | null {
  const text = `${fx.leagueName} ${fx.statusDetail ?? ""}`.toLowerCase();
  const importance: ImportanceContext = {
    derby:      /derby|classico|cl[aá]sico|rivalry/i.test(text),
    knockout:   /final|semi.?final|quarter.?final|round of 16|knockout|elimination|play.?off/i.test(text),
    friendly:   /friendl|pre-season|preseason|exhibition|testimonial/i.test(text),
    titleRace:  false,
    relegation: false,
  };
  return importance.derby || importance.knockout || importance.friendly ? importance : null;
}

/** Map ESPN H2H results onto the selector's HomeWin/Draw/AwayWin perspective. */
function h2hResultsFor(
  sum: MatchSummary | null,
  fx:  FixtureLite,
): Array<"HomeWin" | "Draw" | "AwayWin"> | null {
  const h2h = sum?.h2h;
  if (!h2h?.length) return null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const hn = norm(fx.home.name);
  const an = norm(fx.away.name);
  const out: Array<"HomeWin" | "Draw" | "AwayWin"> = [];
  for (const g of h2h) {
    const [hs, as] = g.score.split(/\s*-\s*/).map(Number);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    const gh = norm(g.home), ga = norm(g.away);
    // Align the historical meeting to the CURRENT fixture's home perspective.
    if (gh === hn && ga === an) {
      out.push(hs > as ? "HomeWin" : hs === as ? "Draw" : "AwayWin");
    } else if (gh === an && ga === hn) {
      out.push(as > hs ? "HomeWin" : hs === as ? "Draw" : "AwayWin");
    }
  }
  return out.length ? out : null;
}

/** Average goals across the real H2H meetings (null without ≥3 scored games). */
function h2hGoalsAvg(sum: MatchSummary | null): number | null {
  const h2h = sum?.h2h;
  if (!h2h?.length) return null;
  const totals: number[] = [];
  for (const g of h2h) {
    const [hs, as] = g.score.split(/\s*-\s*/).map(Number);
    if (Number.isFinite(hs) && Number.isFinite(as)) totals.push(hs + as);
  }
  return totals.length >= 3 ? totals.reduce((s, v) => s + v, 0) / totals.length : null;
}

/** Build the ranking context from the fixture + ESPN summary (real data only). */
export function buildRankingContext(fx: FixtureLite, sum: MatchSummary | null): RankingContext {
  return {
    homeForm: teamFormSignal(fx.home.name, sum?.homeForm ?? null),
    awayForm: teamFormSignal(fx.away.name, sum?.awayForm ?? null),
    tactical: {
      neutralSite:   fx.neutralSite,
      homeFormation: sum?.homeFormation ?? null,
      awayFormation: sum?.awayFormation ?? null,
      h2hGames:      sum?.h2h?.length ?? 0,
      h2hGoalsAvg:   h2hGoalsAvg(sum),
      h2hResults:    h2hResultsFor(sum, fx),
    },
    importance: deriveImportance(fx),
    leagueSlug: fx.leagueSlug,
    odds:       sum?.odds ?? fx.odds ?? null,
    injury:     sum?.injury ?? null,
    marketVolatility: null,
    weather:    sum?.weather ?? null,
  };
}

/** Source provenance for the confidence gate + all-data-mesh factor. */
export function buildSourceQuality(
  sum:      MatchSummary | null,
  stats:    CanonicalMatchStats | null,
  profiles?: RealProfiles,
): SourceQualityContext {
  const sources = new Set<string>();
  const addSource = (source: string | null | undefined) => {
    if (source?.trim()) sources.add(source.trim());
  };

  for (const form of [sum?.homeForm, sum?.awayForm]) {
    if (form) addSource(form.source ?? "ESPN");
  }
  if (sum?.odds) addSource(sum.odds.provider ?? "ESPN");
  if (
    sum?.h2h?.length || sum?.lineupAvailable ||
    sum?.homeFormation || sum?.awayFormation
  ) addSource("ESPN");
  addSource(stats?.metadata.source);
  for (const source of stats?.metadata.sources ?? []) addSource(source);
  for (const profile of [profiles?.home, profiles?.away]) {
    for (const provider of profile?.providers ?? []) addSource(provider);
  }

  // Report the highest-trust source that actually contributed a field; do not
  // claim ESPN when this request only had a fixture and an OpenFootball form.
  const tierOrder = { high: 0, medium: 1, low: 2, unknown: 3 } as const;
  const contributingSources = [...sources];
  const primarySource = contributingSources.sort((a, b) =>
    tierOrder[sourceTierOf(a)] - tierOrder[sourceTierOf(b)],
  )[0] ?? null;

  // Field coverage: which real signals this route actually carried.
  const fields = [
    sum?.homeForm, sum?.awayForm, sum?.odds,
    sum?.h2h?.length ? sum.h2h : null,
    sum?.homeFormation, sum?.awayFormation,
    stats,
  ];
  const filled = fields.filter((f) => f != null && f !== undefined).length;
  return {
    primarySource,
    contributingSources,
    fieldCoverage:       filled / fields.length,
  };
}

// ─── Post-match verification ──────────────────────────────────────────────────
export { evaluateFinishedMatch } from "./evaluator";

// ─── Live lock ────────────────────────────────────────────────────────────────
function applyLiveLock(fx: FixtureLite, res: EngineResult, bs: Record<string, number>) {
  const hn = fx.home.name;
  const an = fx.away.name;
  const hScore    = Number(fx.home.score) || 0;
  const aScore    = Number(fx.away.score) || 0;
  const totalGoals = hScore + aScore;

  const currentFor = (m: Market): number | null => {
    const n = m.name;
    if (n.includes("Total Goals"))   return totalGoals;
    if (n.includes(`${hn} Goals`))   return hScore;
    if (n.includes(`${an} Goals`))   return aScore;
    if (n.includes("Total Shots"))   return (bs.homeShots ?? 0) + (bs.awayShots ?? 0);
    if (n.includes("Total SOT"))     return (bs.homeSot   ?? 0) + (bs.awaySot   ?? 0);
    if (n.includes("Total Corners")) return (bs.homeCorners ?? 0) + (bs.awayCorners ?? 0);
    if (n.includes("Total Cards"))   return (bs.homeCards ?? 0) + (bs.awayCards ?? 0);
    if (n.includes("Total Offsides"))return (bs.homeOffsides ?? 0) + (bs.awayOffsides ?? 0);
    if (n.includes("Total Saves"))   return (bs.homeSaves ?? 0) + (bs.awaySaves ?? 0);
    return null;
  };

  const lock = (m: Market) => {
    const lineM = m.name.match(/O\/U\s+([\d.]+)/);
    if (!lineM) return;
    const line   = Number(lineM[1]);
    const cur    = currentFor(m);
    if (cur === null) return;
    const isOver = m.selection.startsWith("Over");
    if (isOver && cur > line)  m.outcome = "HIT";
    else if (!isOver && cur >= line) m.outcome = "MISS";
  };

  for (const m of res.markets) lock(m);
  for (const m of res.top10)   lock(m);
}
