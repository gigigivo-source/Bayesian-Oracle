// ĞIGI GIVØ — Multi-Provider Real Data Mesh.
//
// Aggregates REAL per-team statistical distributions from several independent
// public providers, cross-checks them, and merges into one trust-weighted
// consensus profile. More providers = wider coverage + more reliable calibration.
//
// Providers (all reachable server-side, no paid keys required):
//   1. ESPN match boxscore      — per-match shots/SOT/corners/cards/fouls/saves
//   2. ESPN Core season stats   — season per-game aggregates (2nd ESPN signal)
//   3. football-data.org        — real results/standings (goal grounding)
//   4. TheSportsDB              — team resolution + cross-provider ID mapping
//
// Each source is fail-soft: if one is down/missing, the mesh uses the rest.

import {
  buildTeamStatProfile,
  type ProfileBuildDiagnostics,
  type TeamStatProfile,
  type StatDistribution,
} from "./sofascore";
import { ESPN_REQUEST_TIMEOUT_MS, resilientJsonWithOutcome } from "./httpClient";
import { db } from "@/db";
import { teamProfiles } from "@/db/schema";
import { eq, desc } from "drizzle-orm";
import { isDiagnosticReadOnly } from "../diagnosticReadOnly";

const ESPN_CORE = "https://sports.core.api.espn.com/v2/sports/soccer";
const TSDB      = "https://www.thesportsdb.com/api/v1/json/3";
const OTHER_PROFILE_REQUEST_BUDGET_MS = 3_000;

function fdKey(): string {
  return process.env.FOOTBALL_DATA_KEY ?? "";
}

async function j<T>(
  url: string,
  headers: Record<string, string> = {},
  forceRefresh = false,
  signal?: AbortSignal,
  diagnostics?: ProfileBuildDiagnostics,
  provider = "ESPN Core",
): Promise<T | null> {
  if (signal?.aborted) return null;
  const requestBudgetMs = provider === "ESPN Core"
    ? ESPN_REQUEST_TIMEOUT_MS
    : OTHER_PROFILE_REQUEST_BUDGET_MS;
  const outcome = await resilientJsonWithOutcome<T>(url, {
    headers,
    revalidate: 3600,
    cacheTtlMs: 3600 * 1000,
    forceRefresh,
    timeoutMs: requestBudgetMs,
    totalTimeoutMs: requestBudgetMs,
    ...(signal ? { signal } : {}),
  });
  if (outcome.kind === "transport-error") diagnostics?.failedProviders.add(provider);
  return outcome.kind === "response" ? outcome.data : null;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ProviderStat {
  provider:  string;
  shots?:    number;
  sot?:      number;
  corners?:  number;
  cards?:    number;
  fouls?:    number;
  offsides?: number;
  saves?:    number;
}

export type MeshProfileField =
  | "shots"
  | "sot"
  | "corners"
  | "cards"
  | "fouls"
  | "offsides"
  | "saves"
  | "possession"
  | "passes"
  | "passAccuracy"
  | "crosses"
  | "longBalls"
  | "tackles"
  | "clearances"
  | "interceptions"
  | "blockedShots";

export interface MeshProfile extends TeamStatProfile {
  /** Sources that supplied numeric observations, not identity-resolution aids. */
  providers:     string[];
  providerCount: number;
  /** Provider attribution retained for each profile distribution. */
  fieldSources:  Partial<Record<MeshProfileField, string[]>>;
}

const MESH_PROFILE_FIELDS: readonly MeshProfileField[] = [
  "shots", "sot", "corners", "cards", "fouls", "offsides", "saves",
  "possession", "passes", "passAccuracy", "crosses", "longBalls",
  "tackles", "clearances", "interceptions", "blockedShots",
];

/** Old DB rows without exact per-field provenance are not valid evidence. */
function hasExactMeshFieldSources(value: unknown): value is MeshProfile {
  if (!value || typeof value !== "object") return false;
  const profile = value as Partial<MeshProfile>;
  if (
    !Array.isArray(profile.providers) || profile.providers.length === 0 ||
    !profile.fieldSources || typeof profile.fieldSources !== "object"
  ) {
    return false;
  }
  return MESH_PROFILE_FIELDS.every((field) => {
    const distribution = profile[field] as StatDistribution | undefined;
    if (!distribution || !Number.isFinite(distribution.n) || distribution.n < 0) return false;
    if (distribution.n === 0) return true;
    return (profile.fieldSources?.[field] ?? []).some(
      (source) => typeof source === "string" && source.trim().length > 0,
    );
  });
}

// ─── Provider 2: ESPN Core season per-game aggregates ────────────────────────

interface EspnCoreStats {
  splits?: {
    categories?: Array<{
      name?:  string;
      stats?: Array<{ name?: string; perGameValue?: number; value?: number }>;
    }>;
  };
}

async function espnCoreSeasonStats(
  leagueSlug: string,
  teamId: string,
  forceRefresh = false,
  signal?: AbortSignal,
  diagnostics?: ProfileBuildDiagnostics,
): Promise<ProviderStat | null> {
  const yr = new Date().getFullYear();
  for (const season of [yr, yr - 1]) {
    if (signal?.aborted) return null;
    const d = await j<EspnCoreStats>(
      `${ESPN_CORE}/leagues/${leagueSlug}/seasons/${season}/types/1/teams/${teamId}/statistics/0`,
      {},
      forceRefresh,
      signal,
      diagnostics,
    );
    const cats = d?.splits?.categories;
    if (!cats) continue;

    const pick = (cat: string, stat: string): number | undefined => {
      const c = cats.find((x) => x.name === cat);
      const s = c?.stats?.find((x) => x.name === stat);
      const value = s?.perGameValue ?? (s?.value != null ? s.value / 38 : undefined);
      return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : undefined;
    };

    const shots = pick("offensive", "totalShots") ?? pick("offensive", "shotsTotal");
    const sot   = pick("offensive", "shotsOnTarget");
    const fouls = pick("general",   "foulsCommitted");
    const saves = pick("goalKeeping", "saves");

    if ([shots, sot, fouls, saves].some((value) => value !== undefined)) {
      return { provider: "ESPN Core (season)", shots, sot, fouls, saves };
    }
  }
  return null;
}

// ─── Provider 4: TheSportsDB team resolution ──────────────────────────────────

interface TsdbTeam {
  teams?: Array<{ idTeam?: string; idESPN?: string; strTeam?: string }>;
}

async function tsdbResolve(
  teamName: string,
  forceRefresh = false,
  signal?: AbortSignal,
  diagnostics?: ProfileBuildDiagnostics,
): Promise<{ tsdbId?: string; espnId?: string } | null> {
  const d = await j<TsdbTeam>(
    `${TSDB}/searchteams.php?t=${encodeURIComponent(teamName)}`,
    {},
    forceRefresh,
    signal,
    diagnostics,
    "TheSportsDB",
  );
  const t = d?.teams?.[0];
  if (!t) return null;
  return { tsdbId: t.idTeam, espnId: t.idESPN };
}

// ─── Merge helpers ────────────────────────────────────────────────────────────

// Merge a provider point-estimate into an existing distribution as an extra
// sample, nudging the mean toward cross-source consensus (trust-weighted).
function blendInto(
  dist: StatDistribution,
  value: number | undefined,
  weight: number,
): StatDistribution {
  if (value === undefined || !Number.isFinite(value) || value < 0) return dist;
  if (dist.n === 0) return { mean: value, std: value * 0.3, n: 1 };
  const totalW = 1 + weight;
  const mean   = (dist.mean * 1 + value * weight) / totalW;
  return { mean, std: dist.std, n: dist.n + 1 };
}

// ─── Main mesh builder ────────────────────────────────────────────────────────

/**
 * Build a consensus real-stat profile for a team from ALL reachable providers.
 * Starts from the ESPN match-boxscore distributions (richest, per-match spreads)
 * then cross-checks/merges season aggregates from other providers.
 */
export async function buildMeshProfile(
  teamName:   string,
  leagueSlug: string,
  beforeDate?: string,
  forceRefresh = false,
  signal?: AbortSignal,
  diagnostics?: ProfileBuildDiagnostics,
): Promise<MeshProfile | null> {
  if (signal?.aborted) return null;

  // Provider 1: ESPN per-match boxscore distributions (primary). Soft-fail
  // errors are recorded separately from a successful empty response so the
  // caller cannot mistake an outage for exhausted profile data.
  const base = await buildTeamStatProfile(
    teamName, leagueSlug, beforeDate, forceRefresh, signal, diagnostics,
  ).catch(() => {
    diagnostics?.failedProviders.add("ESPN");
    return null;
  });
  if (signal?.aborted) return null;

  // TheSportsDB is only an identity aid. Skip it when ESPN already resolved an
  // ID; it has no numeric contribution to this profile.
  const ids = base?.teamId
    ? null
    : await tsdbResolve(teamName, forceRefresh, signal, diagnostics).catch(() => {
      diagnostics?.failedProviders.add("TheSportsDB");
      return null;
    });

  // Provider 2: ESPN Core season aggregates (second independent ESPN signal).
  const espnId = base?.teamId ?? ids?.espnId;
  let core: ProviderStat | null = null;
  // Current season aggregates cannot be reconstructed as of a past cutoff.
  if (espnId && beforeDate === undefined && !signal?.aborted) {
    core = await espnCoreSeasonStats(leagueSlug, espnId, forceRefresh, signal, diagnostics).catch(() => {
      diagnostics?.failedProviders.add("ESPN Core");
      return null;
    });
  }
  if (signal?.aborted) return null;

  if (!base && !core) return null;

  const empty: StatDistribution = { mean: 0, std: 0, n: 0 };
  const start: TeamStatProfile = base ?? {
    teamId:        espnId ?? "",
    samples:       0,
    shots:         { ...empty }, sot:           { ...empty },
    corners:       { ...empty }, cards:         { ...empty },
    fouls:         { ...empty }, offsides:      { ...empty },
    saves:         { ...empty }, possession:    { ...empty },
    passes:        { ...empty }, passAccuracy:  { ...empty },
    crosses:       { ...empty }, longBalls:     { ...empty },
    tackles:       { ...empty }, clearances:    { ...empty },
    interceptions: { ...empty }, blockedShots:  { ...empty },
  };

  // Cross-check: blend the season aggregate at half-weight (supporting signal).
  const merged: TeamStatProfile = core
    ? {
        ...start,
        shots:  blendInto(start.shots,  core.shots,  0.5),
        sot:    blendInto(start.sot,    core.sot,    0.5),
        fouls:  blendInto(start.fouls,  core.fouls,  0.5),
        saves:  blendInto(start.saves,  core.saves,  0.5),
      }
    : start;

  const fieldSources: MeshProfile["fieldSources"] = {};
  for (const field of MESH_PROFILE_FIELDS) {
    if ((base?.[field].n ?? 0) > 0) fieldSources[field] = ["ESPN Boxscore"];
  }
  if (core) {
    for (const field of ["shots", "sot", "fouls", "saves"] as const) {
      if (core[field] !== undefined) {
        fieldSources[field] = [...new Set([...(fieldSources[field] ?? []), core.provider])];
      }
    }
  }
  const providers = [...new Set(Object.values(fieldSources).flat())];

  return {
    ...merged,
    samples:       Math.max(merged.samples, core ? 1 : 0),
    providers,
    providerCount: providers.length,
    fieldSources,
  };
}

// ─── DB-cached mesh profile (6-hour TTL) ─────────────────────────────────────

const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

export type MeshProfileLookupStatus = "available" | "exhausted" | "deferred";

export interface MeshProfileLookupResult {
  profile: MeshProfile | null;
  status: MeshProfileLookupStatus;
  reason: string | null;
  failedProviders: string[];
}

function profileLookupResult(
  profile: MeshProfile | null,
  diagnostics: ProfileBuildDiagnostics,
  signal?: AbortSignal,
): MeshProfileLookupResult {
  const failedProviders = [...diagnostics.failedProviders];
  if (profile) {
    return {
      profile,
      status: "available",
      reason: failedProviders.length > 0
        ? `Profile provider request(s) failed (${failedProviders.join(", ")}); some profile fields may be incomplete.`
        : null,
      failedProviders,
    };
  }
  if (signal?.aborted) {
    return {
      profile: null,
      status: "deferred",
      reason: "Team profile lookup was cancelled before eligible providers were exhausted.",
      failedProviders,
    };
  }
  if (failedProviders.length > 0) {
    return {
      profile: null,
      status: "deferred",
      reason:
        `Profile provider request(s) failed (${failedProviders.join(", ")}); ` +
        "source exhaustion could not be verified.",
      failedProviders,
    };
  }
  return {
    profile: null,
    status: "exhausted",
    reason: "Eligible profile providers completed without source-backed data.",
    failedProviders,
  };
}

/**
 * Cached wrapper around buildMeshProfile with explicit lifecycle provenance.
 * Reads from DB when a fresh profile exists within TTL, otherwise fetches from
 * providers and persists it. Database-cache failures remain fail-soft and do
 * not imply that source-backed profile providers were exhausted.
 */
export interface MeshProfileLookupOptions {
  /** Return provider data without entering the persistent write-through path. */
  readOnly?: boolean;
}

export async function getCachedMeshProfileWithStatus(
  teamName:   string,
  leagueSlug: string,
  beforeDate?: string,
  forceRefresh = false,
  signal?: AbortSignal,
  options: MeshProfileLookupOptions = {},
): Promise<MeshProfileLookupResult> {
  const diagnostics: ProfileBuildDiagnostics = { failedProviders: new Set() };
  const readOnly = options.readOnly === true || isDiagnosticReadOnly();
  if (signal?.aborted) return profileLookupResult(null, diagnostics, signal);
  if (beforeDate !== undefined) {
    const profile = await buildMeshProfile(
      teamName, leagueSlug, beforeDate, forceRefresh, signal, diagnostics,
    );
    return profileLookupResult(profile, diagnostics, signal);
  }

  const key = `${leagueSlug}|${teamName}`.toLowerCase().trim();
  const canUsePersistentCache = Boolean(process.env.DATABASE_URL?.trim());

  // 1. Try cache unless the caller explicitly requested fresh provider data.
  if (canUsePersistentCache && !forceRefresh) {
    try {
      const rows = await db
        .select()
        .from(teamProfiles)
        .where(eq(teamProfiles.teamKey, key))
        .orderBy(desc(teamProfiles.updatedAt))
        .limit(1);
      const row = rows[0];
      if (
        row &&
        Date.now() - new Date(row.updatedAt).getTime() < PROFILE_TTL_MS &&
        hasExactMeshFieldSources(row.profile)
      ) {
        return profileLookupResult(row.profile, diagnostics, signal);
      }
    } catch {
      // ignore cache read failure → fetch fresh
    }
  }

  // 2. Fetch fresh from the provider mesh even when persistent caching is not
  // configured. The caller applies its own response budget; a source must not
  // be silently disabled just because the optional cache is unavailable.
  if (signal?.aborted) return profileLookupResult(null, diagnostics, signal);
  const fresh = await buildMeshProfile(
    teamName, leagueSlug, undefined, forceRefresh, signal, diagnostics,
  );
  // Read-only callers use the fresh provider result as request-local data.
  // Do not even enter the write-through branch or record a blocked upsert.
  if (!fresh || !canUsePersistentCache || signal?.aborted || readOnly) {
    return profileLookupResult(fresh, diagnostics, signal);
  }

  // 3. Persist — best-effort upsert by team key. Diagnostic runs may read
  // stored profiles, but must never turn a fresh provider result into a write.
  try {
    const existing = await db
      .select({ id: teamProfiles.id })
      .from(teamProfiles)
      .where(eq(teamProfiles.teamKey, key))
      .limit(1);

    if (existing[0]) {
      await db
        .update(teamProfiles)
        .set({ profile: fresh, providers: fresh.providers, updatedAt: new Date() })
        .where(eq(teamProfiles.id, existing[0].id));
    } else {
      await db
        .insert(teamProfiles)
        .values({ teamKey: key, profile: fresh, providers: fresh.providers });
    }
  } catch {
    // persistence is optional — return the fresh profile regardless
  }

  return profileLookupResult(fresh, diagnostics, signal);
}

/** Backwards-compatible profile-only API for consumers that do not render lifecycle status. */
export async function getCachedMeshProfile(
  teamName:   string,
  leagueSlug: string,
  beforeDate?: string,
  forceRefresh = false,
  signal?: AbortSignal,
  options: MeshProfileLookupOptions = {},
): Promise<MeshProfile | null> {
  const result = await getCachedMeshProfileWithStatus(
    teamName, leagueSlug, beforeDate, forceRefresh, signal, options,
  );
  return result.profile;
}

// Suppress unused import — fdKey is reserved for Provider 3 (football-data.org)
// integration which reads real results for goal-count grounding.
void fdKey;
