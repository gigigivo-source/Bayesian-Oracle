#!/usr/bin/env tsx
/**
 * Resolve a fixture from Postgres, then exercise the real match POST handler
 * in frozen and live diagnostic scopes. The default remains the known Brighton
 * vs Manchester United MW19 fixture; --team or --event-id can select another
 * fixture without guessing when a team matches multiple events.
 *
 * Usage:
 *   npx tsx scripts/diagnose-match-leaders.ts
 *   npx tsx scripts/diagnose-match-leaders.ts --team "Tottenham Hotspur"
 *   npx tsx scripts/diagnose-match-leaders.ts --event-id "<event-id>"
 *
 * Stdout is reserved for one JSON report. Application logs and warnings are
 * redirected to stderr so `> oracle-probe.json` captures valid JSON. If a team
 * matches multiple events, the error lists the IDs; rerun with --event-id.
 *
 * DATABASE_URL is loaded from .env.local/.env or the environment. All route DB
 * reads share one verified BEGIN READ ONLY connection. The transaction is
 * rolled back before the JSON report is printed. The live scope may make real
 * provider requests, but persistence and cache/monitoring/settlement writes are
 * suppressed and recorded; the frozen scope never enters the engine.
 */

// This import must remain first: it installs the stdout guard before any
// application module can emit import-time logging.
import { diagnosticOutput } from "../src/lib/diagnosticOutputGuard";
import {
  DIAGNOSTIC_PROBE_USAGE,
  parseDiagnosticProbeArgs,
  type DiagnosticProbeOptions,
} from "../src/lib/diagnosticProbeOptions";
import dotenv from "dotenv";
import { resolve } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { buildDatabasePoolConfig } from "../src/db/config";
import { v8CausalSnapshots } from "../src/db/schema";
import { LEAGUE_MAP } from "../src/lib/leagues";
import { sameTeam } from "../src/lib/market-odds";
import type { FixtureLite } from "../src/lib/espn";
import { parseNonNegativeIntegerScore } from "../src/lib/performance/resultState";
import type { RankingMode } from "../src/lib/engine/selector";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticObservations,
  diagnosticSuppressedWrites,
  isDiagnosticReadOnly,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
  type DiagnosticMode,
  type DiagnosticObservation,
  type SuppressedDiagnosticWrite,
} from "../src/lib/diagnosticReadOnly";
import { proveDiagnosticTransaction } from "../src/lib/diagnosticTransactionProof";

for (const file of [".env.local", ".env"]) {
  dotenv.config({ path: resolve(process.cwd(), file), override: false, quiet: true });
}

const HOME = "Brighton & Hove Albion";
const AWAY = "Manchester United";
const SEASON = "2026-27";
const MATCHWEEK = 19;
const LEAGUE_SLUG = "eng.1";
const MODES: readonly RankingMode[] = ["A", "B", "C", "D", "E"];
// Provider attempts have a 30-second ceiling. Allow those operations to finish
// after an outer route/source deadline, but keep the diagnostic bounded.
const DIAGNOSTIC_BACKGROUND_DRAIN_MS = 35_000;

type JsonObject = Record<string, unknown>;
type MatchPost = (request: Request) => Promise<Response>;

interface RunResult {
  mode: DiagnosticMode;
  status: number;
  body: JsonObject;
  observations: DiagnosticObservation[];
  suppressed: SuppressedDiagnosticWrite[];
  backgroundWorkSettled: boolean;
}

interface ResolvedFixture {
  fixture: FixtureLite;
  eventId: string;
  kickoffAt: string;
  leagueSlug: string;
  season: string;
  matchweek: number;
  state: FixtureLite["state"];
  home: string;
  away: string;
  snapshotId: number;
  generatedAt: string;
  identityVersions: Array<{ kickoffAt: string; state: string; snapshotId: number; generatedAt: string }>;
}

function isDefaultSelection(options: DiagnosticProbeOptions): boolean {
  return options.team === null && options.eventId === null;
}

function selectionLabel(options: DiagnosticProbeOptions): string {
  if (isDefaultSelection(options)) return `${HOME} vs ${AWAY} (default MW19 fixture)`;
  const selectors = [
    options.team ? `team=${options.team}` : null,
    options.eventId ? `event_id=${options.eventId}` : null,
  ].filter((value): value is string => value !== null);
  return selectors.join(", ");
}

function requestedFixtureReport(options: DiagnosticProbeOptions): JsonObject {
  if (isDefaultSelection(options)) {
    return { home: HOME, away: AWAY, season: SEASON, matchweek: MATCHWEEK, league_slug: LEAGUE_SLUG };
  }
  return {
    selection: selectionLabel(options),
    ...(options.team ? { team: options.team } : {}),
    ...(options.eventId ? { event_id: options.eventId } : {}),
  };
}

function objectValue(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function marketIds(value: unknown): unknown[] {
  return arrayValue(value).map((entry) => {
    const market = objectValue(entry);
    return market && "id" in market ? market.id : entry;
  });
}

/**
 * Read the final Rank E assessment from either served or rank-only response
 * tiers. The route withholds model-only picks into rankOnlyMarkets, so looking
 * only at top10 would hide the gate evidence.
 */
function vaultStatusReport(prediction: JsonObject | null | undefined): JsonObject[] {
  if (!prediction) return [];

  const candidates = [
    ...arrayValue(prediction.top10),
    ...arrayValue(prediction.rankOnlyMarkets),
    ...arrayValue(prediction.top1),
  ];
  const seen = new Set<string>();
  const statuses: JsonObject[] = [];

  for (const [index, entry] of candidates.entries()) {
    const market = objectValue(entry);
    const status = objectValue(market?.rankEStatus);
    if (!market || !status) continue;

    const id = market.id;
    const key = typeof id === "string" ? `id:${id}` : `index:${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    statuses.push({
      marketId: jsonSafe(id),
      unanimousTop1: jsonSafe(status.unanimousTop1),
      qualified: jsonSafe(status.qualified),
      passedGates: jsonSafe(status.passedGates),
    });
  }

  return statuses;
}

function typeName(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** JSON-safe report values; undefined remains explicit in leaderIdEntries. */
const UNDEFINED_LEADER_VALUE = "__undefined__";

function jsonSafeLeaderValue(value: unknown): unknown {
  return value === undefined ? UNDEFINED_LEADER_VALUE : jsonSafe(value);
}

function jsonSafeLeaderValues(values: readonly unknown[]): unknown[] {
  return values.map(jsonSafeLeaderValue);
}

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "string") return safeError(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject).map(([key, nested]) => [key, jsonSafe(nested)]),
    );
  }
  return value;
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [process.env.DATABASE_URL, process.env.THE_ODDS_API_KEY, process.env.ODDS_API_KEY]) {
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]")
    .replace(/([?&](?:apiKey|api_key)=)[^&\s]+/gi, "$1[redacted]");
}

function teamMatches(actual: string, expected: string): boolean {
  // The shared alias table deliberately rejects unknown/partial club names.
  // Never add a fuzzy fallback here: selecting the wrong Spurs fixture is
  // worse than returning an explicit no-match or ambiguity error.
  return sameTeam(actual, expected);
}

function asFixtureState(value: string): FixtureLite["state"] {
  if (value === "pre" || value === "in" || value === "post") return value;
  throw new Error(`Unsupported fixture state in V8 payload: ${value}`);
}

/** Resolve identity only from immutable rows in the live DB. */
async function resolveFixture(
  client: PoolClient,
  options: DiagnosticProbeOptions,
): Promise<ResolvedFixture> {
  const auditDb = drizzle(client);
  const defaultSelection = isDefaultSelection(options);
  // The default retains its original bounded MW19 query. Explicit selectors
  // search all immutable snapshots so a Tottenham event is not silently
  // restricted to Brighton's league/matchweek.
  const where = defaultSelection
    ? and(
        eq(v8CausalSnapshots.season, SEASON),
        eq(v8CausalSnapshots.matchweek, MATCHWEEK),
        eq(v8CausalSnapshots.leagueSlug, LEAGUE_SLUG),
      )
    : undefined;
  const rows = await auditDb.select().from(v8CausalSnapshots)
    .where(where)
    .orderBy(desc(v8CausalSnapshots.generatedAt), desc(v8CausalSnapshots.id));

  const candidates: Array<{
    row: typeof v8CausalSnapshots.$inferSelect;
    value: JsonObject;
    home: JsonObject;
    away: JsonObject;
  }> = [];
  for (const row of rows) {
    const payload = objectValue(row.payload);
    for (const value of arrayValue(payload?.rows)) {
      const item = objectValue(value);
      if (!item) continue;
      const home = objectValue(item.home);
      const away = objectValue(item.away);
      const homeName = stringValue(home?.name);
      const awayName = stringValue(away?.name);
      if (!homeName || !awayName) continue;
      const eventId = stringValue(item.fixtureId);
      if (defaultSelection) {
        if (!teamMatches(homeName, HOME) || !teamMatches(awayName, AWAY)) continue;
      } else {
        if (options.eventId !== null && eventId !== options.eventId) continue;
        if (options.team !== null &&
            !teamMatches(homeName, options.team) && !teamMatches(awayName, options.team)) continue;
      }
      candidates.push({ row, value: item, home: home!, away: away! });
    }
  }

  if (candidates.length === 0) {
    const scope = defaultSelection
      ? `${SEASON} MW${MATCHWEEK} ${LEAGUE_SLUG}`
      : "all immutable V8 snapshots";
    throw new Error(`No fixture matching ${selectionLabel(options)} found in ${scope} (${rows.length} rows inspected).`);
  }
  const incomplete = candidates.filter(({ value }) =>
    !stringValue(value.fixtureId) || !stringValue(value.kickoffAt) || !stringValue(value.state)
  );
  if (incomplete.length > 0) {
    throw new Error(`Fixture identity has ${incomplete.length} matching row(s) with missing event ID, kickoff, or state; refusing to guess.`);
  }
  const eventIds = [...new Set(candidates.map(({ value }) => stringValue(value.fixtureId)).filter((id): id is string => id !== null))];
  if (eventIds.length !== 1) {
    throw new Error(`Fixture resolution for ${selectionLabel(options)} was ambiguous; expected one event ID, found ${eventIds.length}: ${eventIds.join(", ") || "missing"}. Use --event-id to select one exact event.`);
  }

  const kickoffs = new Set(candidates.map(({ value }) => stringValue(value.kickoffAt)).filter((value): value is string => value !== null));
  if (kickoffs.size !== 1) {
    throw new Error(`Fixture resolution found conflicting kickoff timestamps: ${[...kickoffs].join(", ") || "missing"}.`);
  }
  const leagueSlugs = new Set(candidates.map(({ row, value }) =>
    stringValue(value.leagueSlug) ?? row.leagueSlug
  ));
  if (leagueSlugs.size !== 1) {
    throw new Error(`Fixture resolution found conflicting league identities: ${[...leagueSlugs].join(", ") || "missing"}.`);
  }
  const slateIdentities = new Set(candidates.map(({ row }) => `${row.season}|${row.matchweek}`));
  if (slateIdentities.size !== 1) {
    throw new Error(`Fixture resolution found conflicting season/matchweek identities: ${[...slateIdentities].join(", ") || "missing"}.`);
  }
  const firstCandidate = candidates[0]!;
  const firstHome = stringValue(firstCandidate.home.name) ?? "";
  const firstAway = stringValue(firstCandidate.away.name) ?? "";
  const conflictingPairing = candidates.some(({ home, away }) =>
    !teamMatches(stringValue(home.name) ?? "", firstHome) ||
    !teamMatches(stringValue(away.name) ?? "", firstAway)
  );
  if (conflictingPairing) {
    throw new Error(`Fixture resolution for ${selectionLabel(options)} found conflicting home/away pairings; refusing to guess.`);
  }

  candidates.sort((left, right) => {
    const byGenerated = right.row.generatedAt.getTime() - left.row.generatedAt.getTime();
    return byGenerated || right.row.id - left.row.id;
  });
  const selected = candidates[0]!;
  const eventId = stringValue(selected.value.fixtureId)!;
  const kickoffAt = stringValue(selected.value.kickoffAt)!;
  if (!Number.isFinite(Date.parse(kickoffAt))) throw new Error(`Invalid kickoffAt for event ${eventId}.`);
  const state = asFixtureState(stringValue(selected.value.state) ?? "");
  const leagueSlug = stringValue(selected.value.leagueSlug) ?? selected.row.leagueSlug;
  if (leagueSlug !== selected.row.leagueSlug) {
    throw new Error(`Unexpected league slug for event ${eventId}: ${leagueSlug} (snapshot row: ${selected.row.leagueSlug}).`);
  }
  const season = selected.row.season;
  const matchweek = selected.row.matchweek;
  const home = stringValue(selected.home.name)!;
  const away = stringValue(selected.away.name)!;
  const identityVersions = candidates.map(({ row, value }) => ({
    kickoffAt: stringValue(value.kickoffAt) ?? kickoffAt,
    state: stringValue(value.state) ?? state,
    snapshotId: row.id,
    generatedAt: row.generatedAt.toISOString(),
  })).filter((version, index, all) => all.findIndex((other) =>
    other.kickoffAt === version.kickoffAt && other.state === version.state && other.snapshotId === version.snapshotId
  ) === index);

  const actual = arrayValue(selected.value.actual);
  const actualHome = state === "post" ? parseNonNegativeIntegerScore(actual[0]) : null;
  const actualAway = state === "post" ? parseNonNegativeIntegerScore(actual[1]) : null;
  const scores = actualHome !== null && actualAway !== null
    ? { home: String(actualHome), away: String(actualAway) }
    : { home: null, away: null };
  const team = (name: string, side: "home" | "away", source: JsonObject, score: string | null) => ({
    id: stringValue(source.id) ?? "",
    name,
    shortName: name,
    abbrev: name.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase(),
    logo: stringValue(source.logo),
    color: null,
    score,
    homeAway: side,
  });
  const fixture: FixtureLite = {
    id: eventId,
    leagueSlug,
    competitionSlug: leagueSlug,
    leagueName: LEAGUE_MAP[leagueSlug]?.name ?? leagueSlug,
    date: kickoffAt,
    state,
    statusDetail: state,
    venue: null,
    neutralSite: false,
    home: team(home, "home", selected.home, scores.home),
    away: team(away, "away", selected.away, scores.away),
    matchweek,
  };

  return {
    fixture,
    eventId,
    kickoffAt,
    leagueSlug,
    season,
    matchweek,
    state,
    home,
    away,
    snapshotId: selected.row.id,
    generatedAt: selected.row.generatedAt.toISOString(),
    identityVersions,
  };
}

async function runRoute(
  mode: DiagnosticMode,
  fixture: FixtureLite,
  client: PoolClient,
  post: MatchPost,
): Promise<RunResult> {
  return runDiagnosticReadOnly(mode, async () => {
    const url = new URL("http://diagnostic.local/api/match");
    url.searchParams.set("ranking", "all");
    url.searchParams.set("diagnostic", mode);
    if (mode === "live") url.searchParams.set("refresh", "1");
    const response = await post(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fixture }),
    }));
    const body = objectValue(await response.json()) ?? { non_object_response: true };
    const backgroundWorkSettled = isDiagnosticReadOnly()
      ? await waitForDiagnosticBackgroundWork(DIAGNOSTIC_BACKGROUND_DRAIN_MS)
      : false;
    return {
      mode,
      status: response.status,
      body,
      observations: [...diagnosticObservations()],
      suppressed: [...diagnosticSuppressedWrites()],
      backgroundWorkSettled,
    };
  }, { databaseClient: client });
}

function lastObservation(observations: readonly DiagnosticObservation[], kind: string, mode: RankingMode): DiagnosticObservation | undefined {
  const matching = observations.filter((observation) => {
    if (observation.kind !== kind) return false;
    if (observation.data.mode === mode || observation.data.rankingMode === mode) return true;
    if (observation.label === mode || observation.label.startsWith(`${mode}.`)) return true;
    if (kind === "frozen.missing") {
      return arrayValue(observation.data.modes).includes(mode) || observation.data.mode === mode;
    }
    return false;
  });
  return matching[matching.length - 1];
}

function observationsOfKind(observations: readonly DiagnosticObservation[], kind: string, mode: RankingMode): DiagnosticObservation[] {
  return observations.filter((observation) => {
    if (observation.kind !== kind) return false;
    return observation.data.mode === mode || observation.data.rankingMode === mode ||
      observation.label === mode || observation.label.startsWith(`${mode}.`);
  });
}

function validateIds(
  values: readonly unknown[],
  sourceIds: ReadonlySet<string>,
  isRegisteredMarketId: (id: string) => boolean,
): JsonObject {
  const entries = values.map((value, index) => ({
    index,
    value: jsonSafeLeaderValue(value),
    type: typeName(value),
    present: value !== undefined,
  }));
  const strings = values.filter((value): value is string => typeof value === "string" && value.length > 0);
  const unique = new Set(strings);
  const unresolvableIds = strings.filter((id) => !isRegisteredMarketId(id));
  const sourceEvidenceAvailable = sourceIds.size > 0;
  const outsideSourceIds = sourceEvidenceAvailable ? strings.filter((id) => !sourceIds.has(id)) : [];
  const identicalNonempty = strings.length > 1 && unique.size === 1;
  return {
    values: jsonSafeLeaderValues(values),
    types: values.map(typeName),
    entries,
    nonemptyCount: strings.length,
    distinct: values.length === 0 || new Set(values).size === values.length,
    allPresent: values.every((value) => value !== undefined && value !== null),
    allNonemptyStrings: values.length > 0 && strings.length === values.length,
    allResolvable: values.length > 0 && strings.length === values.length && unresolvableIds.length === 0,
    sourceEvidenceAvailable,
    unresolvableIds,
    outsideSourceIds,
    identicalNonempty,
    // Equal IDs can be a legitimate unanimous Top-1. Call this phantom only
    // when the repeated value is also outside the source or registry evidence.
    phantomIdentical: identicalNonempty && (unresolvableIds.length > 0 || outsideSourceIds.length > 0),
  };
}

function emptyPayloadCause(
  mode: RankingMode,
  run: RunResult,
  servedTop10Ids: readonly unknown[],
  rawTop10Ids: readonly unknown[],
  sourceInput: Record<string, unknown> | undefined,
  sourceReturnedNothing: boolean | null,
  integrity: DiagnosticObservation | undefined,
  engineWithhold: DiagnosticObservation | undefined,
  routeWithhold: DiagnosticObservation | undefined,
  selectorResult: DiagnosticObservation | undefined,
): string {
  if (servedTop10Ids.length > 0) return "not-empty";
  if (run.status !== 200) return "route-error";
  if (run.mode === "frozen") {
    return sourceReturnedNothing === true
      ? "source-empty-stored-payload"
      : "stored-frozen-payload-not-recomputed";
  }
  if (sourceReturnedNothing === true || sourceInput?.sourceReturnedNothing === true) {
    return "source-returned-nothing";
  }
  const integrityData = integrity?.data;
  if (integrityData && Number(integrityData.inputCount) > 0 && Number(integrityData.outputCount) === 0) {
    return "selector-integrity-filtering";
  }
  if (sourceInput?.statsPresent === false || Number(sourceInput?.statsNonNullFieldCount ?? 1) === 0) {
    return "source-returned-no-canonical-stats";
  }
  const engineInput = lastObservation(run.observations, "engine.input", mode)?.data;
  if (engineInput && Number(engineInput.builtCount) === 0) return "engine-produced-no-markets";
  if (engineWithhold && rawTop10Ids.length > 0) return "engine-withhold";
  if (routeWithhold?.data.withheld === true && rawTop10Ids.length > 0) return "route-withhold";
  if (selectorResult && arrayValue(selectorResult.data.top10Ids).length === 0) return "selector-other-gate";
  if (rawTop10Ids.length > 0) return "response-withhold-unclassified";
  return "unknown";
}

function buildModeReport(
  mode: RankingMode,
  run: RunResult,
  isRegisteredMarketId: (id: string) => boolean,
): JsonObject {
  const engineInput = lastObservation(run.observations, "engine.input", mode)?.data;
  const sourceInput = run.observations.find((observation) => observation.kind === "source.inputs")?.data;
  const selectorInput = lastObservation(run.observations, "selector.input", mode)?.data;
  const integrity = lastObservation(run.observations, "selector.integrity", mode);
  const integrityProbes = observationsOfKind(run.observations, "selector.integrity", mode);
  const selectorResult = lastObservation(run.observations, "selector.result", mode);
  const routeWithhold = lastObservation(run.observations, "route.withhold", mode);
  const engineWithhold = lastObservation(run.observations, "engine.withhold", mode);
  const vaultLeaders = lastObservation(run.observations, "vault.leaders", mode);
  const vaultInput = mode === "E" ? lastObservation(run.observations, "vault.input", mode) : undefined;
  const frozenSource = lastObservation(run.observations, "frozen.source", mode)?.data;
  const frozenServed = lastObservation(run.observations, "frozen.served", mode)?.data;
  const rankings = objectValue(run.body.rankings);
  const responsePrediction = objectValue(objectValue(rankings?.[mode])?.prediction)
    ?? (run.body.rankingMode === mode ? objectValue(run.body.prediction) : undefined);

  const rawLeaderIds = run.mode === "frozen"
    ? marketIds(frozenSource ? frozenSource.storedLeaderIds : responsePrediction?.top1)
    : mode === "E" && vaultLeaders
      ? arrayValue(vaultLeaders.data.leaderIds)
      : marketIds(engineWithhold?.data.rawLeaderIds ?? selectorResult?.data.leaderIds ?? routeWithhold?.data.rawLeaderIds);
  const rawTop10Ids = run.mode === "frozen"
    ? marketIds(frozenSource ? frozenSource.storedTop10Ids : responsePrediction?.top10)
    : marketIds(engineWithhold?.data.rawTop10Ids ?? selectorResult?.data.top10Ids ?? routeWithhold?.data.rawTop10Ids);
  const servedLeaderIds = marketIds(responsePrediction?.top1)
    .length > 0 || responsePrediction
    ? marketIds(responsePrediction?.top1)
    : marketIds(frozenServed?.servedLeaderIds ?? routeWithhold?.data.servedLeaderIds);
  const servedTop10Ids = responsePrediction
    ? marketIds(responsePrediction.top10)
    : marketIds(frozenServed?.servedTop10Ids ?? routeWithhold?.data.servedTop10Ids);
  const sourceIds = new Set<string>([
    ...marketIds(engineInput?.builtIds),
    ...marketIds(engineInput?.qualifiedIds),
    ...marketIds(selectorInput?.inputIds),
    ...marketIds(frozenSource?.storedMarketIds),
  ].filter((id): id is string => typeof id === "string"));
  const leaderValidation = validateIds(rawLeaderIds, sourceIds, isRegisteredMarketId);
  const pickValidation = validateIds(servedTop10Ids, sourceIds, isRegisteredMarketId);
  const sourceReturnedNothing = run.mode === "frozen"
    ? frozenSource ? Number(frozenSource.storedMarketCount) === 0 : null
    : sourceInput ? sourceInput.sourceReturnedNothing === true : null;
  const frozenCapturedAt = frozenSource?.frozenCapturedAt ?? frozenServed?.frozenCapturedAt ?? null;
  const snapshotId = frozenSource?.snapshotId ?? frozenServed?.snapshotId ?? null;
  const integrityFiltered = integrity
    ? Number(integrity.data.inputCount) > Number(integrity.data.outputCount)
    : null;

  return {
    mode,
    responseStatus: run.status,
    frozen: run.mode === "frozen" || run.body.frozen === true,
    frozenCapturedAt,
    snapshotId,
    source: frozenSource?.source ?? (run.mode === "frozen" ? "missing" : "live-engine"),
    leaderIds: leaderValidation.values,
    leaderIdTypes: leaderValidation.types,
    leaderIdEntries: leaderValidation.entries,
    leaderValidation,
    construction: {
      engineInputObserved: Boolean(engineInput),
      selectorInputObserved: Boolean(selectorInput),
      selectorResultObserved: Boolean(selectorResult),
      vaultInputObserved: mode === "E" ? Boolean(vaultInput) : null,
      executed: Boolean(engineInput && selectorInput && selectorResult && (mode !== "E" || vaultInput)),
    },
    rawTop10Ids: jsonSafe(rawTop10Ids),
    servedLeaderIds: jsonSafe(servedLeaderIds),
    servedTop10Ids: jsonSafe(servedTop10Ids),
    selectorPickLeaderIds: mode === "E" ? jsonSafeLeaderValues(marketIds(selectorResult?.data.leaderIds)) : null,
    vaultLeaderIds: mode === "E" && vaultLeaders ? jsonSafeLeaderValues(arrayValue(vaultLeaders.data.leaderIds)) : null,
    vaultLeaderEntries: mode === "E" && vaultLeaders ? jsonSafe(vaultLeaders.data.leaders) : null,
    vaultStatus: mode === "E" ? vaultStatusReport(responsePrediction) : null,
    pickValidation,
    sourceVersusSelector: {
      sourceInput: jsonSafe(sourceInput ?? null),
      statsNonNullFieldCount: sourceInput?.statsNonNullFieldCount ?? null,
      sourceReturnedNothingScope: run.mode === "frozen"
        ? "stored prediction.market pool"
        : "canonical stats + team profiles",
      sourceReturnedNothing,
      builtCount: engineInput?.builtCount ?? frozenSource?.storedMarketCount ?? null,
      qualifiedCount: engineInput?.qualifiedCount ?? null,
      selectorInputCount: selectorInput?.inputCount ?? null,
      selectorOutputCount: selectorResult ? arrayValue(selectorResult.data.top10Ids).length : null,
      integrityFiltered,
      integrityProbes: integrityProbes.map((probe) => ({ label: probe.label, data: jsonSafe(probe.data) })),
      integrityInputIds: integrity ? jsonSafe(integrity.data.inputIds) : null,
      integrityOutputIds: integrity ? jsonSafe(integrity.data.outputIds) : null,
      filteredIds: integrity ? jsonSafe(integrity.data.filteredIds) : null,
      selectorGaps: selectorResult ? jsonSafe(selectorResult.data.gaps) : null,
      engineWithheld: engineWithhold?.data ?? null,
      routeWithheld: routeWithhold?.data ?? null,
    },
    emptyPayloadCause: emptyPayloadCause(
      mode, run, servedTop10Ids, rawTop10Ids, sourceInput, sourceReturnedNothing,
      integrity, engineWithhold, routeWithhold, selectorResult,
    ),
  };
}

function buildRunReport(run: RunResult, isRegisteredMarketId: (id: string) => boolean): JsonObject {
  return {
    requestedMode: run.mode,
    responseStatus: run.status,
    responseFrozen: run.body.frozen === true,
    responseFrozenCapturedAt: run.body.frozenCapturedAt ?? null,
    modes: MODES.map((mode) => buildModeReport(mode, run, isRegisteredMarketId)),
    observations: jsonSafe(run.observations),
    suppressedWrites: jsonSafe(run.suppressed),
    engineRunCount: run.observations.filter((observation) => observation.kind === "engine.input").length,
    backgroundWorkPending: countPendingDiagnosticBackgroundWork(run.observations),
    backgroundWorkSettled: run.backgroundWorkSettled,
  };
}

async function run(options: DiagnosticProbeOptions): Promise<number> {
  let pool: Pool | undefined;
  let client: PoolClient | undefined;
  let transactionOpen = false;
  let report: JsonObject = {
    schema: "match-leader-diagnostic-v1",
    fixture: requestedFixtureReport(options),
    safety: { database_writes: 0, transaction_rolled_back: false },
  };
  type Outcome = { code: 0 | 2; report: JsonObject };

  // pg emits errors on both the pool (idle clients) and the checked-out client
  // (active queries). Turn either event into the same fail-closed outcome as a
  // rejected query instead of allowing an unhandled EventEmitter error.
  let databaseError: { error: unknown } | null = null;
  let rejectDatabaseError: (error: unknown) => void = () => undefined;
  const databaseErrorPromise = new Promise<never>((_, reject) => {
    rejectDatabaseError = reject;
  });
  // A late event must not become an unhandled rejection after the race ends.
  void databaseErrorPromise.catch(() => undefined);

  const onDatabaseError = (error: unknown): void => {
    if (databaseError) return;
    databaseError = { error };
    rejectDatabaseError(error);
  };
  const failureReport = (error: unknown): JsonObject => ({
    ...report,
    error: safeError(error),
    conclusion: "ERROR",
  });
  const currentDatabaseError = (): { error: unknown } | null => databaseError;

  const execute = async (): Promise<JsonObject> => {
    if (!process.env.DATABASE_URL?.trim()) {
      throw new Error("DATABASE_URL is required; no in-memory or synthetic database fallback is permitted.");
    }
    pool = new Pool({
      ...buildDatabasePoolConfig(),
      // A live source walk can span several provider budgets. Do not let the
      // app's 15-second idle-transaction default terminate this read-only run.
      max: 1,
      idle_in_transaction_session_timeout: 0,
    });
    pool.on("error", onDatabaseError);
    client = await pool.connect();
    client.on("error", onDatabaseError);
    await client.query("BEGIN READ ONLY");
    transactionOpen = true;
    const readOnly = await client.query<{ setting: string }>("SELECT current_setting('transaction_read_only') AS setting");
    if (readOnly.rows[0]?.setting !== "on") {
      throw new Error(`expected transaction_read_only=on, received ${readOnly.rows[0]?.setting ?? "unknown"}`);
    }

    const resolved = await resolveFixture(client, options);
    const transactionProof = await proveDiagnosticTransaction(client, resolved.snapshotId);
    (report.safety as JsonObject).transaction_proof = jsonSafe(transactionProof);
    if (!transactionProof.passed) {
      throw new Error(`PostgreSQL read-only/locking proof failed: ${transactionProof.errors.join("; ")}`);
    }
    const { POST } = await import("../src/app/api/match/route");
    const { isRegisteredMarketId } = await import("../src/lib/engine/registry");
    const frozen = await runRoute("frozen", resolved.fixture, client, POST);
    const live = await runRoute("live", resolved.fixture, client, POST);
    const frozenReport = buildRunReport(frozen, isRegisteredMarketId);
    const liveReport = buildRunReport(live, isRegisteredMarketId);
    const allModeReports = [...frozenReport.modes as JsonObject[], ...liveReport.modes as JsonObject[]];
    const constructionFixRequired = allModeReports.some((mode) =>
      objectValue(mode.leaderValidation)?.phantomIdentical === true
    );
    const constructionComplete = (liveReport.modes as JsonObject[]).every((mode) =>
      objectValue(mode.construction)?.executed === true
    );
    const routeFailures = [frozen, live].filter((run) => run.status !== 200).map((run) => ({
      mode: run.mode,
      status: run.status,
      body: jsonSafe(run.body),
    }));
    const backgroundWorkPending = Number(frozenReport.backgroundWorkPending ?? 0) +
      Number(liveReport.backgroundWorkPending ?? 0);
    const backgroundWorkSettled = frozen.backgroundWorkSettled && live.backgroundWorkSettled;
    const diagnosticIncomplete = !constructionComplete || routeFailures.length > 0 ||
      backgroundWorkPending > 0 || !backgroundWorkSettled;

    report = {
      schema: "match-leader-diagnostic-v1",
      report_encoding: { undefined_leader_value: UNDEFINED_LEADER_VALUE },
      fixture: {
        event_id: resolved.eventId,
        kickoffAt: resolved.kickoffAt,
        league_slug: resolved.leagueSlug,
        state: resolved.state,
        home: resolved.home,
        away: resolved.away,
        season: resolved.season,
        matchweek: resolved.matchweek,
        selection: isDefaultSelection(options) ? "default-mw19" : selectionLabel(options),
        identity_source: "v8_causal_snapshots",
        identity_snapshot_id: resolved.snapshotId,
        identity_generated_at: resolved.generatedAt,
        identity_versions: resolved.identityVersions,
      },
      safety: {
        database_read_only: true,
        transaction_read_only_setting: readOnly.rows[0]?.setting,
        transaction_proof: jsonSafe(transactionProof),
        transaction_rolled_back: false,
        database_writes: 0,
        suppressed_write_attempts: frozen.suppressed.length + live.suppressed.length,
        background_work_pending: backgroundWorkPending,
        background_work_settled: backgroundWorkSettled,
        note: "Postgres rejected any write that reached the read-only transaction; application guards recorded attempted writes. Timeout observations are retained and only genuinely unsettled provider work is counted as pending.",
      },
      runs: { frozen: frozenReport, live: liveReport },
      construction_complete: constructionComplete,
      route_failures: routeFailures,
      construction_fix_required: constructionFixRequired,
      conclusion: diagnosticIncomplete
        ? "INCOMPLETE_DIAGNOSTIC"
        : constructionFixRequired
          ? "CONSTRUCTION_FIX_REQUIRED_PHANTOM_IDENTICAL_LEADERS"
          : "PAYLOAD_EVIDENCE_COLLECTED",
    };

    await client.query("ROLLBACK");
    transactionOpen = false;
    (report.safety as JsonObject).transaction_rolled_back = true;
    return report;
  };

  // Always handle the operation's rejection. If an emitted database error wins
  // the race, this promise is awaited before the client is released.
  const executeOutcome = execute().then(
    (value): Outcome => ({ code: 0, report: value }),
    (error: unknown): Outcome => ({ code: 2, report: failureReport(error) }),
  );
  // If an emitted error wins the race, route work may still be unwinding.
  // Keep that later rejection handled even though cleanup does not await it.
  void executeOutcome.catch(() => undefined);

  let outcome: Outcome;
  try {
    outcome = await Promise.race([executeOutcome, databaseErrorPromise]);
  } catch (error) {
    onDatabaseError(error);
    outcome = { code: 2, report: failureReport(error) };
  }

  // Roll back only while the connection is known to be usable. After a database
  // error, destroying the checked-out client is safer than waiting on another
  // query; the route operation remains handled by executeOutcome above.
  if (client && transactionOpen && !currentDatabaseError()) {
    try {
      await client.query("ROLLBACK");
      transactionOpen = false;
      (report.safety as JsonObject).transaction_rolled_back = true;
    } catch (error) {
      onDatabaseError(error);
    }
  }

  if (client) {
    try {
      if (currentDatabaseError()) client.release(true);
      else client.release();
    } catch (error) {
      onDatabaseError(error);
    }
  }
  if (pool) {
    try { await pool.end(); } catch (error) { onDatabaseError(error); }
  }

  // Cleanup errors are failures too; never print a successful report after a
  // database error has been observed.
  const finalDatabaseError = currentDatabaseError();
  if (finalDatabaseError) {
    outcome = { code: 2, report: failureReport(finalDatabaseError.error) };
  }

  // Use the saved native stream: console.log and direct stdout writes from
  // application/dependency code have been forwarded to stderr by the guard.
  diagnosticOutput.writeJson(jsonSafe(outcome.report));
  return outcome.code;
}

const parsedArguments = parseDiagnosticProbeArgs(process.argv.slice(2));
if (parsedArguments.kind === "help") {
  process.stderr.write(`${DIAGNOSTIC_PROBE_USAGE}\n`);
} else if (parsedArguments.kind === "error") {
  diagnosticOutput.writeJson(jsonSafe({
    schema: "match-leader-diagnostic-v1",
    fixture: { selection: "invalid arguments" },
    error: parsedArguments.error,
    conclusion: "ERROR",
    usage: DIAGNOSTIC_PROBE_USAGE,
  }));
  process.exitCode = 2;
} else {
  run(parsedArguments.options).then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    const failure = {
      schema: "match-leader-diagnostic-v1",
      fixture: requestedFixtureReport(parsedArguments.options),
      error: safeError(error),
      conclusion: "ERROR",
    };
    diagnosticOutput.writeJson(jsonSafe(failure));
    process.exitCode = 2;
  });
}
