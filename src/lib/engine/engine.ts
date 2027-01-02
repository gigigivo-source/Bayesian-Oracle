// ĞIGI GIVØ — Orchestrator (L0→L11)
import { buildMatchContext } from "./context";
import { buildLambdas, type LambdaSet } from "./lambdas";
import { buildRealLambdas, type RealProfiles } from "./realLambdas";
import { getCachedMeshProfileWithStatus } from "./dataMesh";
import { MarketEngine } from "./markets";
import {
  selectTopPicks,
  lambdaDisplayMap,
  isRankingExcluded,
  type ImportanceContext,
  type RankingContext,
  type SelectOptions,
  type SourceQualityContext,
  type TeamFormSignal,
  type RankingMode,
} from "./selector";
import { isProvisionalPick, provisionalMarkets } from "./degradation";
import { fetchOracleStats, ORACLE_TEAM_METRIC_FIELDS, type OracleStatsFetchResult } from "../data/oracleStatsService";
import type { CanonicalMatchStats, MatchStatsQuery } from "../data/types";
import type {
  AgentSignal,
  DeepStatsVector,
  EngineResult,
  LockedMatchObject,
  Market,
  OracleStatsLookupProvenance,
  PredictInput,
  TeamProfileLookupProvenance,
} from "./types";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import { parseNonNegativeIntegerScore } from "../performance/resultState";
import { isDiagnosticReadOnly, recordDiagnosticBackgroundObservation, recordDiagnosticObservation } from "../diagnosticReadOnly";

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

export function rankByHit(qualified: Market[], size: number): Market[] {
  const actionable = qualified.filter(isActionablePick);
  const sorted = [...actionable].sort((a, b) => {
    if (b.hitRate !== a.hitRate) return b.hitRate - a.hitRate;
    return a.name.localeCompare(b.name);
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

function assemble(
  match:      LockedMatchObject,
  lam:        LambdaSet,
  input:      PredictInput,
  extraNotes: string[],
  deepStats?: DeepStatsVector,
  opts?:      SelectOptions,
): EngineResult {
  const engine     = new MarketEngine(match, lam);
  const markets    = engine.buildAll();
  // The corrected score grid the 1X2 + Correct Score families were priced from
  // — published on the result so consumers never re-derive it.
  const scoreGrid  = engine.correctScoreGrid();
  const qualified  = markets.filter((m) => !m.rejected);
  const rejected   = markets.filter((m) => m.rejected);
  recordDiagnosticObservation("engine.input", {
    builtCount: markets.length,
    qualifiedCount: qualified.length,
    builtIds: markets.map((market) => market.id),
    qualifiedIds: qualified.map((market) => market.id),
    rejectedIds: rejected.map((market) => market.id),
  });

  const rankOrder = rankByHit(qualified, qualified.length);
  const confidenceMap: Record<string, number> = {};
  rankOrder.forEach((m, i) => {
    confidenceMap[m.id] = 1 - i / Math.max(1, rankOrder.length - 1);
  });

  const selection = selectTopPicks(qualified, lam, match.homeTeam, match.awayTeam, confidenceMap, opts);
  const { top10, top5, top3, top1 } = selection;

  // Keep the registry rows carrying the same explicit degradation metadata as
  // the served picks. This lets a later withholding layer recover the fallback
  // even after it clears the ordinary Top-N arrays.
  const provisionalById = new Map(
    selection.top10.filter(isProvisionalPick).map((market) => [market.id, market] as const),
  );
  for (const market of markets) {
    const provisional = provisionalById.get(market.id);
    if (!provisional) continue;
    market.status = provisional.status;
    market.degraded = provisional.degraded;
    market.degradationReason = provisional.degradationReason;
  }

  // Compatibility fields only. Confidence-bound "safe" tiers are disabled;
  // a model point estimate alone is not a safety qualification.
  const safeMode: Market[] = [];
  const ultraSafe: Market[] = [];

  const familyCounts: Record<string, number> = {};
  for (const m of markets) familyCounts[m.family] = (familyCounts[m.family] ?? 0) + 1;

  const lambdas = lambdaDisplayMap(lam);

  return {
    match, input, lambdas, scoreGrid, deepStats, agents: AGENTS,
    markets, top1, top3, top5, top10,
    // SAFEST LOCK: modes A–D attach it inside selectTopPicks (rank E never
    // does); lambdaUncertainty rides along so new captures can store Λ.
    lock: selection.lock,
    lambdaUncertainty: opts?.lambdaUncertainty,
    safeMode, ultraSafe, rejected, familyCounts,
    totalMarkets:    markets.length,
    qualifiedMarkets: qualified.length,
    calibrationNotes: [...extraNotes, "Empirical calibration applied across 13 market families."],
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

/**
 * Build the locked match consumed by MarketEngine from the same real fixture,
 * summary, completeness and evidence state used by runEngineFromReal().
 * Exported so standalone diagnostics can use the identical engine input.
 */
export function buildRealMatchContext(
  fx:            FixtureLite,
  sum:           MatchSummary | null,
  completeness:  number,
  deepStats:     DeepStatsVector,
): LockedMatchObject {
  const stage = /final/i.test(fx.statusDetail ?? "")
    ? "Final"
    : /cup|copa|champions|europa|libertadores|world|euro|nations/i.test(fx.leagueName)
      ? "Knockout / Group"
      : "League Match";
  const injuryFlags = sum?.lineupAvailable
    ? ["Confirmed lineups available in feed"]
    : ["Lineups not yet released — predicted XI (pre-match window)"];

  return {
    homeTeam:  fx.home.name,
    awayTeam:  fx.away.name,
    venue:     sum?.venue ?? fx.venue ?? (fx.neutralSite ? "Neutral Venue" : `${fx.home.name} (Home)`),
    venueType: fx.neutralSite ? "NEUTRAL" : "HOME",
    date:      fx.date.slice(0, 10),
    timeUtc:   new Date(fx.date).toISOString().slice(11, 16) + " UTC",
    tournamentStage:       stage,
    refereeName:           "Assigned near kickoff",
    weatherForecast:       "Live venue conditions applied at kickoff",
    keyInjuryFlags:        injuryFlags,
    dataCompletenessScore: Math.round(completeness),
    fallbackMode:          completeness < 45 || !deepStats.provenance?.hasUsableEvidence,
  };
}

/** Real-data entry — grounds oracle in ESPN form + market odds. */
export function runEngineFromReal(
  fx:       FixtureLite,
  sum:      MatchSummary | null,
  profiles?: RealProfiles,
  opts?:    SelectOptions,
): EngineResult {
  // Layer-2 xG: the aggregator stats (when the caller ran the walk) flow into
  // the lambda builder so stats.home.xg / stats.away.xg ground the goal λ.
  const { lam, completeness, notes, deepStats, uncertainty } =
    buildRealLambdas(fx, sum, profiles, opts?.stats ?? null);
  // Real provider-vs-model disagreement captured while blending the λ — the
  // SAFEST LOCK's Λ source (never synthetic jitter; absent → band 0).
  const lambdaUncertainty = opts?.lambdaUncertainty ?? uncertainty;

  const match = buildRealMatchContext(fx, sum, completeness, deepStats);
  const input: PredictInput = {
    auto:   true,
    match:  `${fx.home.name} vs ${fx.away.name}`,
    league: fx.leagueName,
    date:   fx.date.slice(0, 10),
  };

  return assemble(match, lam, input, notes, deepStats, { ...opts, lambdaUncertainty });
}

/** All real inputs shared by ranking modes for one fixture request. */
export interface RealEngineInputs {
  profiles: RealProfiles | undefined;
  stats: CanonicalMatchStats | null;
  statsLookup: OracleStatsLookupProvenance;
  teamProfileLookup: TeamProfileLookupProvenance;
}

// The canonical orchestrator has three ordered source waves. A pre-match
// PitchAPI/StrikerAPI history adapter may use up to 10s after earlier 3s waves;
// an outer 4s race returned before either history source could contribute and
// made the UI look like its rankings were empty. Keep a 30s ceiling to cover
// declared provider budgets with additional time for slower responses, while
// still returning a bounded result.
const REAL_STATS_LOOKUP_BUDGET_MS = 30_000;
const DIAGNOSTIC_WORK_GRACE_MS = 5_000;

/**
 * Let diagnostic provider work settle without allowing a stalled adapter to
 * hold the probe forever. The ALS scope remains attached to detached work, so
 * its database/cache guards stay active; the observation makes any pending
 * work visible in the final report.
 */
async function waitForDiagnosticWork(work: Promise<unknown>, label: string): Promise<boolean> {
  if (!isDiagnosticReadOnly()) return true;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timeoutHandle = setTimeout(() => resolve(false), DIAGNOSTIC_WORK_GRACE_MS);
  });
  const completed = await Promise.race([
    work.then(() => true, () => true),
    timeout,
  ]);
  if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  if (!completed) {
    recordDiagnosticBackgroundObservation({
      label,
      graceMs: DIAGNOSTIC_WORK_GRACE_MS,
    }, work);
  }
  return completed;
}

// An ESPN team profile is a multi-step walk: team resolution, schedule lookup,
// then up to 20 match boxscores in bounded batches. Every HTTP call still keeps
// the repository's 3s cap; a 3s aggregate race aborted this walk at its first
// timeout and prevented later eligible ESPN data from being tried. Leave enough
// time for the sequential stages without allowing this branch to exceed the
// match route's 60s maxDuration (profile work runs alongside canonical stats).
const TEAM_PROFILE_LOOKUP_BUDGET_MS = 25_000;

export interface LoadRealEngineInputsOptions {
  /** Re-query canonical provider statistics instead of using the result cache. */
  forceRefresh?: boolean;
  /** Load engine inputs without persistent profile, stats, or historical cache writes. */
  readOnly?: boolean;
}

interface TeamProfileLookupResult {
  profiles: RealProfiles | undefined;
  lookup: TeamProfileLookupProvenance;
}

async function fetchTeamProfilesWithBudget(
  fx: FixtureLite,
  beforeDate: string | undefined,
  forceRefresh: boolean,
  readOnly: boolean,
): Promise<TeamProfileLookupResult> {
  const profiles: RealProfiles = { home: null, away: null };
  const teams: TeamProfileLookupProvenance["teams"] = {
    home: "deferred",
    away: "deferred",
  };
  const totalShots: TeamProfileLookupProvenance["totalShots"] = {
    home: "deferred",
    away: "deferred",
  };
  const failures: string[] = [];
  const controller = new AbortController();

  const loadTeam = async (side: "home" | "away"): Promise<void> => {
    const name = fx[side].name;
    try {
      const result = readOnly
        ? await getCachedMeshProfileWithStatus(
            name, fx.leagueSlug, beforeDate, forceRefresh, controller.signal, { readOnly: true },
          )
        : await getCachedMeshProfileWithStatus(
            name, fx.leagueSlug, beforeDate, forceRefresh, controller.signal,
          );
      if (controller.signal.aborted) return;
      const profile = result.profile;
      profiles[side] = profile;
      teams[side] = result.status;
      const hasAttributedShots = Boolean(
        profile?.shots && Number.isFinite(profile.shots.n) && profile.shots.n > 0 &&
        profile.fieldSources?.shots?.some((source) => typeof source === "string" && source.trim().length > 0),
      );
      const shotsMayStillBeAvailable =
        result.status === "deferred" || result.failedProviders.length > 0;
      totalShots[side] = hasAttributedShots
        ? "available"
        : shotsMayStillBeAvailable ? "deferred" : "exhausted";
      if ((result.status === "deferred" || result.failedProviders.length > 0) && result.reason) {
        failures.push(`${name}: ${result.reason}`);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      teams[side] = "deferred";
      totalShots[side] = "deferred";
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${name}: ${detail}`);
    }
  };

  const work = Promise.all([loadTeam("home"), loadTeam("away")]);
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deferred">((resolve) => {
    timeoutHandle = setTimeout(() => {
      const reason = new Error(`Team profile lookup exceeded ${TEAM_PROFILE_LOOKUP_BUDGET_MS} ms.`);
      reason.name = "TimeoutError";
      controller.abort(reason);
      resolve("deferred");
    }, TEAM_PROFILE_LOOKUP_BUDGET_MS);
  });
  await Promise.race([work, deadline]);
  // Diagnostic work gets a bounded settle grace; normal requests retain the
  // original budget race behavior.
  await waitForDiagnosticWork(work, "team-profiles");
  if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

  const pendingTeams = (["home", "away"] as const)
    .filter((side) => teams[side] === "deferred")
    .map((side) => fx[side].name);
  const hasHome = profiles.home !== null;
  const hasAway = profiles.away !== null;
  const sourcesContributed = [...new Set([
    ...(profiles.home?.providers ?? []),
    ...(profiles.away?.providers ?? []),
  ].filter((source) => typeof source === "string" && source.trim().length > 0))];

  const shotsPending = totalShots.home === "deferred" || totalShots.away === "deferred";
  const status: TeamProfileLookupProvenance["status"] = pendingTeams.length > 0 || shotsPending
    ? "deferred"
    : hasHome && hasAway
      ? failures.length > 0 ? "partial" : "complete"
      : hasHome || hasAway
        ? "partial"
        : "exhausted";
  const reason = status === "deferred"
    ? failures.length > 0
      ? `Team profile lookup could not verify source exhaustion (${failures.join("; ")}).`
      : `Team profile lookup exceeded the ${TEAM_PROFILE_LOOKUP_BUDGET_MS} ms response budget; eligible sources may still be running for ${pendingTeams.join(", ")}.`
    : status === "partial"
      ? failures.length > 0
        ? `Team profile lookup returned partial data because provider requests failed (${failures.join("; ")}).`
        : `Team profile lookup completed, but no usable profile was returned for ${hasHome ? fx.away.name : fx.home.name}.`
      : status === "exhausted"
        ? "Team profile lookups completed without usable source-backed profiles for either team."
        : null;

  return {
    profiles: hasHome || hasAway ? { home: profiles.home, away: profiles.away } : undefined,
    lookup: {
      status,
      reason,
      teams: { ...teams },
      totalShots: { ...totalShots },
      sourcesContributed,
    },
  };
}

async function fetchCanonicalStatsWithBudget(
  fixture: FixtureLite,
  forceRefresh = false,
  readOnly = false,
): Promise<{ stats: CanonicalMatchStats | null; lookup: OracleStatsLookupProvenance }> {
  const query: MatchStatsQuery = {
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date,
    state: fixture.state,
  };
  const statsOptions: { force?: boolean; readOnly?: boolean } = {};
  if (forceRefresh) statsOptions.force = true;
  if (readOnly) statsOptions.readOnly = true;
  const work = fetchOracleStats(query, statsOptions).then(
    (result) => ({ kind: "complete" as const, result }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ kind: "deferred" }>((resolve) => {
    timeoutHandle = setTimeout(() => resolve({ kind: "deferred" }), REAL_STATS_LOOKUP_BUDGET_MS);
  });
  let outcome = await Promise.race([work, deadline]);
  // Use a completed source walk in a diagnostic run, but never wait forever
  // for a stalled adapter after the ordinary response budget expires.
  if (readOnly && await waitForDiagnosticWork(work, "canonical-stats")) {
    outcome = await work;
  }
  if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

  if (outcome.kind === "deferred") {
    return {
      stats: null,
      lookup: {
        status: "deferred",
        reason: `Canonical source lookup exceeded the ${REAL_STATS_LOOKUP_BUDGET_MS} ms response budget; eligible providers may still be running. This response has no completed source trace; use Refresh All to start or join another lookup.`,
        sourcesAttempted: [],
        sourcesContributed: [],
        fieldStatuses: {},
      },
    };
  }
  if (outcome.kind === "failed") {
    const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return {
      stats: null,
      lookup: {
        status: "deferred",
        reason: `Canonical stats orchestration failed before source exhaustion could be verified: ${detail}`,
        sourcesAttempted: [],
        sourcesContributed: [],
        fieldStatuses: {},
      },
    };
  }

  const result: OracleStatsFetchResult = outcome.result;
  const fieldStatuses: OracleStatsLookupProvenance["fieldStatuses"] = {};
  const fieldPendingSources: NonNullable<OracleStatsLookupProvenance["fieldPendingSources"]> = {};
  const fieldReasons: NonNullable<OracleStatsLookupProvenance["fieldReasons"]> = {};
  for (const field of ORACLE_TEAM_METRIC_FIELDS) {
    const lifecycle = result.lifecycle[field];
    const status = lifecycle?.status;
    if (!status) continue;
    fieldStatuses[field] = status;
    if ("pending_source_names" in lifecycle && lifecycle.pending_source_names.length > 0) {
      fieldPendingSources[field] = [...lifecycle.pending_source_names];
    }
    if (lifecycle.status === "exhausted") fieldReasons[field] = lifecycle.n_a_reason;
    else if (lifecycle.status === "deferred") fieldReasons[field] = "Eligible sources remain pending after the global deadline.";
    else if (lifecycle.status === "unresolved") fieldReasons[field] = "Eligible source attempts have not completed.";
  }
  const statuses = Object.values(fieldStatuses);
  const hasUnresolvedLifecycle = ORACLE_TEAM_METRIC_FIELDS.some((field) => !fieldStatuses[field]);
  const pending = statuses.some((status) => status === "deferred" || status === "unresolved") ||
    Object.values(fieldPendingSources).some((sources) => Boolean(sources?.length)) ||
    hasUnresolvedLifecycle;
  const observed = statuses.some((status) => status === "observed" || status === "conflicting");
  const exhausted = statuses.some((status) => status === "exhausted");
  const orchestratorFailed = result.attempts.some((attempt) =>
    attempt.source === "Oracle orchestrator" && attempt.status === "error",
  );
  const lookupStatus: OracleStatsLookupProvenance["status"] = pending || orchestratorFailed
    ? "deferred"
    : result.stats
      ? exhausted || statuses.some((status) => status === "conflicting") ? "partial" : "complete"
      : ORACLE_TEAM_METRIC_FIELDS.every((field) => fieldStatuses[field] === "exhausted")
        ? "exhausted"
        : observed ? "partial" : "deferred";
  const sourcesContributed = result.stats?.metadata.sources ?? [];
  const lookupReason = lookupStatus === "complete"
    ? null
    : lookupStatus === "partial"
      ? "Some canonical fields were sourced, but other requested metrics were missing after eligible provider attempts completed."
      : lookupStatus === "deferred"
        ? orchestratorFailed
          ? "The canonical stats orchestrator failed or returned incomplete lifecycle state; source exhaustion could not be verified."
          : "Some canonical metrics still have unresolved, pending, or deadline-deferred provider attempts."
        : "All eligible canonical-stat source attempts completed; no usable canonical stats were returned.";

  return {
    stats: result.stats,
    lookup: {
      status: lookupStatus,
      reason: lookupReason,
      sourcesAttempted: [...new Set(result.attempts.map((attempt) => attempt.source))],
      sourcesContributed: [...sourcesContributed],
      fieldStatuses,
      fieldPendingSources,
      fieldReasons,
      fromCache: result.from_cache,
    },
  };
}

/** Load profiles and the canonical stats source walk once for all ranking modes. */
export async function loadRealEngineInputs(
  fx: FixtureLite,
  beforeDate?: string,
  options: LoadRealEngineInputsOptions = {},
): Promise<RealEngineInputs> {
  const forceRefresh = options.forceRefresh === true;
  const readOnly = options.readOnly === true || isDiagnosticReadOnly();
  // Team profiles and canonical stats are independent squads. Start both at
  // once, and give profile fan-out its own hard response budget so an ESPN
  // schedule/boxscore walk cannot hold the match API open indefinitely.
  const [profiles, stats] = await Promise.all([
    fetchTeamProfilesWithBudget(fx, beforeDate, forceRefresh, readOnly),
    beforeDate === undefined
      ? fetchCanonicalStatsWithBudget(fx, forceRefresh, readOnly)
      : Promise.resolve(null),
  ]);

  if (beforeDate !== undefined) {
    return {
      profiles: profiles.profiles,
      teamProfileLookup: profiles.lookup,
      stats: null,
      statsLookup: {
        status: "not-requested",
        reason: "Live canonical providers are skipped for point-in-time runs; only cutoff-filtered profiles are eligible.",
        sourcesAttempted: [],
        sourcesContributed: [],
        fieldStatuses: {},
      },
    };
  }

  return {
    profiles: profiles.profiles,
    teamProfileLookup: profiles.lookup,
    stats: stats?.stats ?? null,
    statsLookup: stats?.lookup ?? {
      status: "deferred",
      reason: "Canonical source lookup was not completed; source exhaustion could not be verified.",
      sourcesAttempted: [],
      sourcesContributed: [],
      fieldStatuses: {},
    },
  };
}

/** Strip betting tiers while keeping an explicitly separate partial-evidence ranking, when permitted. */
function withholdUnavailablePrediction(
  result: EngineResult,
  rankOnlyMarkets: Market[] = [],
): EngineResult {
  const reason = result.deepStats?.provenance?.reason ??
    "No usable source-backed evidence remains; model-only predictions are withheld.";
  // A Vault-degraded statistical pick is informational, not a betting-qualified
  // prediction. Preserve it in the rank-only surface instead of losing the
  // fallback when the ordinary Top-N arrays are cleared.
  const provisional = provisionalMarkets({
    ...result,
    rankOnlyMarkets: [...(result.rankOnlyMarkets ?? []), ...rankOnlyMarkets],
  });
  const withheld: EngineResult = {
    ...result,
    lambdas: {},
    scoreGrid: undefined,
    markets: [],
    top1: [],
    top3: [],
    top5: [],
    top10: [],
    rankOnlyMarkets: provisional.length > 0 ? provisional.slice(0, 10) : rankOnlyMarkets,
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: {},
    totalMarkets: 0,
    qualifiedMarkets: 0,
    calibrationNotes: [...result.calibrationNotes, reason],
  };
  recordDiagnosticObservation("engine.withhold", {
    reason,
    rawLeaderIds: result.top1.map((market) => market.id),
    rawTop10Ids: result.top10.map((market) => market.id),
    servedLeaderIds: withheld.top1.map((market) => market.id),
    servedTop10Ids: withheld.top10.map((market) => market.id),
    rankOnlyIds: withheld.rankOnlyMarkets?.map((market) => market.id) ?? [],
  });
  return withheld;
}

export async function runEngineFromRealWithProfiles(
  fx:          FixtureLite,
  sum:         MatchSummary | null,
  liveStats?:  Record<string, number> | null,
  rankingMode?: RankingMode,
  beforeDate?: string,
  preloadedInputs?: RealEngineInputs,
): Promise<EngineResult> {
  const inputs = preloadedInputs ?? await loadRealEngineInputs(fx, beforeDate);
  const profiles = inputs.profiles;
  const stats = inputs.stats;
  const opts: SelectOptions = {
    stats,
    context:       buildRankingContext(fx, sum),
    sourceQuality: buildSourceQuality(sum, stats, profiles),
    rankingMode,
  };
  const result = runEngineFromReal(fx, sum, profiles, opts);
  if (result.deepStats?.provenance) {
    result.deepStats.provenance.statsLookup = inputs.statsLookup;
    result.deepStats.provenance.teamProfileLookup = inputs.teamProfileLookup;
    const pendingReasons = [
      inputs.statsLookup.status === "deferred" ? inputs.statsLookup.reason : null,
      inputs.teamProfileLookup.status === "deferred" ? inputs.teamProfileLookup.reason : null,
    ].filter((reason): reason is string => Boolean(reason));
    const provenance = result.deepStats.provenance;
    const pendingLookup = pendingReasons.length > 0;

    if (pendingLookup) {
      // Lookup lifecycle is an overall prediction state, independent of whether
      // partial or already-qualified evidence can support a separate display.
      provenance.status = "pending";
      provenance.reason = [
        ...pendingReasons,
        provenance.advancedEvidence.qualified
          ? "Advanced evidence already meets the betting threshold; qualified picks remain available while eligible provider lookups are pending."
          : provenance.hasUsableEvidence
            ? "Partial source-backed evidence is available; only a separate Rank-Only display is permitted until eligible provider lookups complete."
            : "Predictions are withheld until eligible provider lookups complete.",
      ].join(" ");

      if (!provenance.advancedEvidence.qualified) {
        const rankOnlyMarkets = provenance.hasUsableEvidence
          ? result.top10.length > 0
            ? result.top10.slice()
            : rankByHit(result.markets.filter((market) => !market.rejected), 10)
          : [];
        return withholdUnavailablePrediction(result, rankOnlyMarkets);
      }
    }
  }
  if (!result.deepStats?.provenance?.hasUsableEvidence) {
    return withholdUnavailablePrediction(result);
  }

  // In-play re-calibration — lock markets already decided mid-match
  if (fx.state === "in" && liveStats) applyLiveLock(fx, result, liveStats);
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
    injury:     null,   // no injury feed on this route — weight redistributed
    marketVolatility: null,
    weather:    null,
  };
}

/** Source provenance for the confidence gate + all-data-mesh factor. */
export function buildSourceQuality(
  sum:      MatchSummary | null,
  stats:    CanonicalMatchStats | null,
  profiles?: RealProfiles,
): SourceQualityContext {
  const sources = new Set<string>();
  const isUsableSource = (source: string) => {
    const normalized = source.trim().toLowerCase();
    return Boolean(normalized) && !normalized.includes("unknown") && !normalized.includes("synthetic");
  };
  // A MatchSummary is not inherently an ESPN payload: the read-only historical
  // adapter supplies the same shape with explicitly attributed CSV form. Keep
  // those providers separate instead of inventing an ESPN contribution.
  const forms = [sum?.homeForm, sum?.awayForm].filter((form) => form?.games.length);
  const explicitFormSources = forms
    .map((form) => form?.source)
    .filter((source): source is string => typeof source === "string" && isUsableSource(source));
  for (const source of explicitFormSources) sources.add(source);
  const hasNonFormSummaryData = Boolean(
    sum?.odds || sum?.h2h?.length || sum?.lineupAvailable ||
    sum?.homeFormation || sum?.awayFormation,
  );
  if ((forms.length > 0 && explicitFormSources.length < forms.length) ||
      (forms.length === 0 && hasNonFormSummaryData)) {
    sources.add("ESPN");
  }
  for (const source of stats?.metadata.sources ?? []) if (isUsableSource(source)) sources.add(source);
  for (const source of [
    ...Object.values(stats?.metadata.fieldSources?.home ?? {}),
    ...Object.values(stats?.metadata.fieldSources?.away ?? {}),
  ]) {
    if (isUsableSource(source)) sources.add(source);
  }
  if (!stats?.metadata.sources?.length && stats?.metadata.source && isUsableSource(stats.metadata.source)) {
    sources.add(stats.metadata.source);
  }
  for (const profile of [profiles?.home, profiles?.away]) {
    for (const source of profile?.providers ?? []) {
      if (isUsableSource(source) && source !== "TheSportsDB") sources.add(source);
    }
  }

  // Field coverage reflects real payloads, not a non-null object shell or a
  // hard-coded ESPN label when the summary request returned no usable fields.
  const realSignals = [
    Boolean(sum?.homeForm?.games.length),
    Boolean(sum?.awayForm?.games.length),
    Boolean(sum?.odds),
    Boolean(sum?.h2h?.length),
    Boolean(sum?.lineupAvailable),
    Boolean(sum?.homeFormation || sum?.awayFormation),
    Boolean(stats && (Object.values(stats.home).some((value) => value !== null) ||
      Object.values(stats.away).some((value) => value !== null))),
    Boolean(profiles?.home?.samples),
    Boolean(profiles?.away?.samples),
  ];
  const filled = realSignals.filter(Boolean).length;
  const primarySource = stats?.metadata.source && sources.has(stats.metadata.source)
    ? stats.metadata.source
    : [...sources][0] ?? null;
  return {
    primarySource,
    contributingSources: [...sources],
    fieldCoverage: filled / realSignals.length,
  };
}

// ─── Post-match verification ──────────────────────────────────────────────────
export { evaluateFinishedMatch } from "./evaluator";

// ─── Live lock ────────────────────────────────────────────────────────────────
function applyLiveLock(fx: FixtureLite, res: EngineResult, bs: Record<string, number>) {
  const hn = fx.home.name;
  const an = fx.away.name;
  const observedNumber = (value: unknown): number | null => {
    const parsed = typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const hScore = parseNonNegativeIntegerScore(fx.home.score);
  const aScore = parseNonNegativeIntegerScore(fx.away.score);
  const totalGoals = hScore !== null && aScore !== null ? hScore + aScore : null;
  const stat = (key: string) => observedNumber(bs[key]);
  const totalStat = (homeKey: string, awayKey: string): number | null => {
    const home = stat(homeKey);
    const away = stat(awayKey);
    return home !== null && away !== null ? home + away : null;
  };

  const currentFor = (m: Market): number | null => {
    const n = m.name;
    if (n.includes("Total Goals")) return totalGoals;
    if (n.includes(`${hn} Goals`)) return hScore;
    if (n.includes(`${an} Goals`)) return aScore;
    if (n.includes("Total Shots")) return totalStat("homeShots", "awayShots");
    if (n.includes("Total SOT")) return totalStat("homeSot", "awaySot");
    if (n.includes("Total Corners")) return totalStat("homeCorners", "awayCorners");
    if (n.includes("Total Cards")) return totalStat("homeCards", "awayCards");
    if (n.includes("Total Offsides")) return totalStat("homeOffsides", "awayOffsides");
    if (n.includes("Total Saves")) return totalStat("homeSaves", "awaySaves");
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
