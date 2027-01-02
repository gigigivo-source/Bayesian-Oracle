#!/usr/bin/env tsx
/**
 * Full, read-only V8 audit.
 *
 * Usage:
 *   ./node_modules/.bin/tsx scripts/full-v8-audit.ts
 *   ./node_modules/.bin/tsx scripts/full-v8-audit.ts --json
 *   ./node_modules/.bin/tsx scripts/full-v8-audit.ts --live-odds
 *   ./node_modules/.bin/tsx scripts/full-v8-audit.ts --offline
 *
 * Options:
 *   --season=2026-27  --week=20  --league=eng.1
 *   Space-separated forms such as --week 19 are also accepted.
 *   --budget=20       Conservative MW20 credit reserve (also V8_AUDIT_MW20_BUDGET)
 *   --json            Machine-readable report instead of the terminal dashboard
 *   --no-color        Disable ANSI colors (NO_COLOR is also respected)
 *   --offline         Forbid provider HTTP; live quota/freshness checks become UNKNOWN
 *   --live-odds       Make one strict, uncached odds GET in addition to the quota-free probe
 *
 * The database audit requires a real DATABASE_URL and uses BEGIN READ ONLY plus
 * ROLLBACK. It never inserts, updates, deletes, generates a snapshot, changes an
 * override, or writes a cache. Deterministic Vitest suites run in a subprocess
 * with DATABASE_URL and provider keys removed, so their in-memory fixtures cannot
 * touch Neon. The default provider probe is GET /v4/sports/, which The Odds API
 * documents as quota-free and which returns usage headers. --live-odds is the
 * only mode that spends odds-quota credits; it uses the strict fresh adapter with
 * persistent-cache reads and writes disabled.
 */

import dotenv from "dotenv";
dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  fixtureCutoffAt as clientFixtureCutoffAt,
  fixtureLockState,
  isFixtureLocked as clientIsFixtureLocked,
} from "../src/app/v4-predictor/_components/fixtureLock";
import {
  V8_CAUSAL_FEATURE_OBSERVATION_COUNT,
  V8_LIVE_CAUSAL_AUDIT_COUNT,
  validV8LiveInput,
  validV8MarketProvenance,
  validV8StoredCausalObservationTimes,
} from "../src/lib/v8-predictor-provenance";
import type { V8LiveInput } from "../src/lib/v8-predictor-server";
import type { V6LiveMarket } from "../src/lib/v6-predictor-server";
import type { FixtureLite } from "../src/lib/espn";
import type { RealBookOdds } from "../src/lib/va/realOddsFetcher";
import { invalidCacheRowIndexes, validCacheRow } from "../src/lib/va/cacheRowValidation";
import { dixonColesGrid, dixonColesTau } from "../src/lib/data/dixonColes";
import { negBinomPmf } from "../src/lib/engine/stats";
import type {
  V8SnapshotDraft,
  V8SnapshotPayload,
  V8SnapshotRow,
} from "../src/lib/v8-causal-snapshot/types";
import { hasImmutableMutationCoverage } from "../src/lib/v8-causal-snapshot/immutableTrigger";

const ROOT = process.cwd();
const DEFAULT_SEASON = "2026-27";
const DEFAULT_WEEK = 20;
const DEFAULT_LEAGUE = "eng.1";
const DEFAULT_MW20_BUDGET = 20;
const REQUIRED_LOCK_LEAD_MS = 60 * 60_000;
const EPSILON = 1e-6;
const SUPPRESSION_REASONS = new Set([
  "fresh_quote_fetch_failed",
  "causal_input_unavailable",
  "prediction_unavailable",
]);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
} as const;

const useColor = !process.env.NO_COLOR && !process.argv.includes("--no-color") &&
  (process.stdout.isTTY || process.env.FORCE_COLOR === "1");
const paint = (color: keyof typeof ANSI, value: string): string =>
  useColor ? `${ANSI[color]}${value}${ANSI.reset}` : value;

interface Options {
  season: string;
  week: number;
  league: string;
  budget: number;
  json: boolean;
  offline: boolean;
  liveOdds: boolean;
}

type CheckStatus = "PASS" | "FAIL" | "UNKNOWN";

interface CheckResult {
  name: string;
  passed: boolean;
  status: CheckStatus;
  details: string[];
  metrics?: Record<string, unknown>;
}

interface SectionResult {
  id: string;
  title: string;
  passed: boolean;
  status: CheckStatus;
  checks: CheckResult[];
}

interface TestResult {
  passed: boolean;
  output: string;
}

interface SnapshotRecord {
  id: number;
  key: string;
  season: string;
  week: number;
  league: string;
  generatedAt: Date;
  earliestKickoffAt: Date;
  cutoffAt: Date;
  createdAt: Date;
  payload: V8SnapshotPayload;
  quoteProvenance: unknown;
}

interface CacheRecord {
  league: string;
  sportKey: string;
  responseJson: unknown;
  fetchedAt: Date;
  expiresAt: Date;
}

interface DatabaseResult {
  section: SectionResult;
  records: SnapshotRecord[];
  cache: CacheRecord[];
  cacheMetrics: Record<string, number>;
}

interface Runtime {
  policy: typeof import("../src/lib/v8-causal-snapshot/policy");
  coordinator: typeof import("../src/lib/v8-causal-snapshot/coordinator");
  quote: typeof import("../src/lib/v8-causal-snapshot/quoteCheck");
  odds: typeof import("../src/lib/va/realOddsFetcher");
  ensemble: typeof import("../src/lib/backtest/v8Ensemble");
  production: typeof import("../src/lib/backtest/v8ProductionModel");
  protocol: typeof import("../src/lib/backtest/v8Protocol");
}

interface Context {
  options: Options;
  runtime: Runtime;
  pool?: Pool;
  /** All parsed rows, including invalid rows retained for forensic reporting. */
  allRecords: SnapshotRecord[];
  /** Fully valid rows eligible for real read-path stress tests. */
  records: SnapshotRecord[];
  cache: CacheRecord[];
  cacheMetrics: Record<string, number>;
  /** True only after all live database queries completed successfully. */
  databaseAvailable: boolean;
  tests: Map<string, TestResult>;
}

const SECTION_TITLES = [
  ["rolling", "Rolling Lock & UI Sync"],
  ["provenance", "Quote Provenance & Fresh Fetch"],
  ["quota", "API Quota & Rate Limit Survival"],
  ["fail-closed", "Fail-Closed Stress Test"],
  ["model", "Model Math & Ensemble Integrity"],
  ["database", "Database Health"],
] as const;

function check(
  name: string,
  passed: boolean,
  details: string | string[] = [],
  metrics?: Record<string, unknown>,
): CheckResult {
  return {
    name,
    passed,
    status: passed ? "PASS" : "FAIL",
    details: Array.isArray(details) ? details : [details],
    ...(metrics ? { metrics } : {}),
  };
}

function unknownCheck(
  name: string,
  details: string | string[] = [],
  metrics?: Record<string, unknown>,
): CheckResult {
  return { ...check(name, false, details, metrics), status: "UNKNOWN" };
}

function makeSection(
  id: string,
  title: string,
  checks: CheckResult[],
): SectionResult {
  const status: CheckStatus = checks.some((item) => item.status === "FAIL") ? "FAIL" :
    checks.some((item) => item.status === "UNKNOWN") ? "UNKNOWN" : "PASS";
  return { id, title, passed: status === "PASS", status, checks };
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  const secrets = [
    process.env.DATABASE_URL,
    process.env.THE_ODDS_API_KEY,
    process.env.ODDS_API_KEY,
  ].filter((value): value is string => Boolean(value?.trim()));
  for (const secret of secrets) message = message.split(secret).join("[redacted]");
  return stripAnsi(message.replace(/([?&](?:apiKey|api_key)=)[^&\s]+/gi, "$1[redacted]"));
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function closeTo(left: number, right: number, epsilon = EPSILON): boolean {
  return Math.abs(left - right) <= epsilon;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function dateMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") return new Date(value).getTime();
  return Number.NaN;
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string | number);
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parsePayload(value: unknown): V8SnapshotPayload | null {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  const object = objectValue(parsed);
  return object && Array.isArray(object.rows) ? parsed as V8SnapshotPayload : null;
}

function parseOptions(argv: string[]): Options | null {
  const options: Options = {
    season: process.env.V8_AUDIT_SEASON?.trim() || DEFAULT_SEASON,
    week: Number(process.env.V8_AUDIT_WEEK || DEFAULT_WEEK),
    league: process.env.V8_AUDIT_LEAGUE?.trim() || DEFAULT_LEAGUE,
    budget: Number(process.env.V8_AUDIT_MW20_BUDGET || DEFAULT_MW20_BUDGET),
    json: false,
    offline: false,
    liveOdds: false,
  };
  const valueFlags = ["--season", "--week", "--league", "--budget"] as const;
  const readValue = (index: number, flag: string): { value: string; nextIndex: number } => {
    const argument = argv[index];
    if (argument.startsWith(`${flag}=`)) {
      const value = argument.slice(flag.length + 1).trim();
      if (!value) throw new Error(`${flag} requires a value`);
      return { value, nextIndex: index };
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("-")) {
      throw new Error(`${flag} requires a value`);
    }
    return { value: value.trim(), nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      console.log("Usage: tsx scripts/full-v8-audit.ts [--json] [--offline] [--live-odds] [--season YYYY-YY] [--week 1-38] [--league eng.1] [--budget 20] [--no-color]\nEquals forms such as --week=19 are also accepted.");
      return null;
    }
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (argument === "--offline") {
      options.offline = true;
      continue;
    }
    if (argument === "--live-odds") {
      options.liveOdds = true;
      continue;
    }
    if (argument === "--no-color") continue;

    const flag = valueFlags.find((candidate) =>
      argument === candidate || argument.startsWith(`${candidate}=`));
    if (!flag) throw new Error(`Unknown option: ${argument}`);
    const { value, nextIndex } = readValue(index, flag);
    switch (flag) {
      case "--season": options.season = value; break;
      case "--week": options.week = Number(value); break;
      case "--league": options.league = value; break;
      case "--budget": options.budget = Number(value); break;
    }
    index = nextIndex;
  }
  if (options.offline && options.liveOdds) {
    throw new Error("--offline and --live-odds are mutually exclusive");
  }
  if (!options.season || !options.league || !Number.isInteger(options.week) ||
      options.week < 1 || options.week > 38 || !finite(options.budget) || options.budget < 0) {
    throw new Error("Invalid audit target or MW20 budget");
  }
  return options;
}

const TEST_FILES = [
  "src/app/v4-predictor/rolling-locks.test.tsx",
  "src/app/v4-predictor/_components/CommanderHeader.test.tsx",
  "src/lib/v8-causal-snapshot/policy.test.ts",
  "src/lib/v8-causal-snapshot/immutableTrigger.test.ts",
  "src/lib/v8-causal-snapshot/coordinator.test.ts",
  "src/lib/v8-causal-snapshot/quoteCheck.test.ts",
  "src/lib/va/realOddsFetcher.test.ts",
  "src/lib/va/cacheRowValidation.test.ts",
  "src/lib/backtest/v8Ensemble.test.ts",
  "src/lib/v8-predictor.test.ts",
  "src/app/api/v8-predictor/auto/route.test.ts",
  "src/app/api/v8-predictor/quote-check/route.test.ts",
] as const;

function runRegressionSuites(): Map<string, TestResult> {
  const results = new Map<string, TestResult>();
  const executable = `${ROOT}/node_modules/.bin/vitest`;
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    CI: "1",
    V8_FORCE_FRESH: "0",
    SETTLEMENT_WORKER_ENABLED: "0",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  // Unit fixtures are intentionally isolated from the real audit database.
  delete environment.DATABASE_URL;
  delete environment.THE_ODDS_API_KEY;
  delete environment.ODDS_API_KEY;
  if (!existsSync(executable)) {
    for (const file of TEST_FILES) {
      results.set(file, { passed: false, output: "Vitest is not installed; dependencies are unavailable." });
    }
    return results;
  }
  for (const file of TEST_FILES) {
    const result = spawnSync(executable, ["run", file, "--reporter=dot"], {
      cwd: ROOT,
      env: environment,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    results.set(file, {
      passed: result.status === 0 && !result.error,
      output: result.error ? safeError(result.error) : output,
    });
  }
  return results;
}

function testCheck(context: Context, file: string): CheckResult {
  const result = context.tests.get(file);
  const name = `regression ${file} (isolated injected)`;
  if (!result) return check(name, false, "test was not executed");
  if (result.passed) return check(name, true, "in-memory test doubles; not live Neon or provider evidence");
  const tail = stripAnsi(result.output).split("\n").filter(Boolean).slice(-12).join("\n");
  return check(name, false, tail || "Vitest failed");
}

function makeRow(policy: Runtime["policy"]): V8SnapshotRow {
  const probabilities = policy.normalizedMarketProbabilities(2, 3.5, 4);
  if (!probabilities) throw new Error("could not construct audit market");
  const market: V6LiveMarket = {
    home: 2,
    draw: 3.5,
    away: 4,
    bookmaker: "Bet365",
    observedAt: "2027-10-24T13:00:00.000Z",
    timestampBasis: "client-observed-response",
    probabilities,
    overround: 1 / 2 + 1 / 3.5 + 1 / 4,
  };
  return {
    fixtureId: "audit-fixture-1",
    kickoffAt: "2027-10-24T16:00:00.000Z",
    leagueSlug: "eng.1",
    home: { name: "Arsenal", logo: null },
    away: { name: "Chelsea", logo: null },
    state: "pre",
    actual: null,
    form: { home: null, away: null },
    prediction: "2-1",
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    market,
    marketDiagnostics: {
      fixtureId: "audit-fixture-1",
      selectedBookmaker: "Bet365",
      skippedBookmakers: [],
      issues: [],
    },
  };
}

function liveQuotes(row: V8SnapshotRow, home = 2): RealBookOdds[] {
  return (["Home", "Draw", "Away"] as const).map((selection, index) => ({
    fixtureHome: row.home.name,
    fixtureAway: row.away.name,
    fixtureKickoff: row.kickoffAt,
    bookmaker: row.market?.bookmaker ?? "Bet365",
    marketLabel: "h2h",
    line: null,
    selection,
    odds: [home, 3.5, 4][index]!,
  }));
}

function causalTimes(marketObservedAt: string): string[] {
  return [
    marketObservedAt,
    ...Array.from({ length: 10 }, (_, index) =>
      `2027-10-24T12:${String(50 + index).padStart(2, "0")}:00.000Z`),
  ];
}

function auditRollingAndUi(context: Context): SectionResult {
  const { policy, coordinator } = context.runtime;
  const checks: CheckResult[] = [];
  const kickoffs = ["2027-10-24T16:00:00.000Z", "2027-10-24T20:00:00.000Z"];
  const lockIssues: string[] = [];
  if (policy.V8_SNAPSHOT_LOCK_LEAD_MS !== REQUIRED_LOCK_LEAD_MS) {
    lockIssues.push(`snapshot lock lead is ${policy.V8_SNAPSHOT_LOCK_LEAD_MS}ms, expected ${REQUIRED_LOCK_LEAD_MS}ms`);
  }
  for (const kickoff of kickoffs) {
    const expected = new Date(Date.parse(kickoff) - REQUIRED_LOCK_LEAD_MS).toISOString();
    if (policy.fixtureCutoffAt(kickoff) !== expected || clientFixtureCutoffAt(kickoff) !== expected) {
      lockIssues.push(`cutoff mismatch for ${kickoff}`);
    }
    const cutoff = Date.parse(expected);
    for (const [now, expectedLocked] of [
      [cutoff - 1, false],
      [cutoff, true],
      [cutoff + 1, true],
    ] as const) {
      if (policy.isFixtureLocked(kickoff, now) !== expectedLocked ||
          clientIsFixtureLocked({ kickoffAt: kickoff }, now) !== expectedLocked ||
          fixtureLockState({ kickoffAt: kickoff }, now).locked !== expectedLocked) {
        lockIssues.push(`lock mismatch at ${new Date(now).toISOString()}`);
      }
    }
  }
  if (policy.fixtureCutoffAt("not-a-date") !== null || clientFixtureCutoffAt("not-a-date") !== null ||
      !policy.isFixtureLocked("not-a-date", Date.now()) ||
      !clientIsFixtureLocked({ kickoffAt: "not-a-date" }, Date.now())) {
    lockIssues.push("invalid kickoff did not fail closed");
  }
  checks.push(check("server/client cutoff and event-time lock parity", lockIssues.length === 0,
    lockIssues.length ? lockIssues : "kickoff minus 60 minutes; invalid/missing time is locked"));

  const timing = policy.slateTiming([
    { date: kickoffs[1]! },
    { date: kickoffs[0]! },
  ]);
  const timingOkay = timing?.earliestKickoffAt === kickoffs[0] &&
    timing.cutoffAt === new Date(Date.parse(kickoffs[0]!) - REQUIRED_LOCK_LEAD_MS).toISOString() &&
    policy.slateTiming([{ date: "bad" }]) === null;
  checks.push(check("whole-slate earliest-cutoff derivation", timingOkay,
    timingOkay ? "unsorted input uses the earliest kickoff; invalid input returns null" : "invalid slate timing"));

  const target = context.records.find((record) =>
    record.season === context.options.season && record.week === context.options.week &&
    record.league === context.options.league);
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("real snapshot UI projection",
      "live database evidence is unavailable; deterministic lock checks still ran"));
  } else if (!target) {
    checks.push(check("real snapshot UI projection", false,
      `no valid ${context.options.season} MW${context.options.week} ${context.options.league} snapshot`));
  } else {
    const fixtures = target.payload.rows.map((row) => ({
      id: row.fixtureId,
      leagueSlug: row.leagueSlug,
      leagueName: row.leagueSlug,
      date: row.kickoffAt,
      state: row.state,
      statusDetail: row.state,
      venue: null,
      neutralSite: false,
      home: { name: row.home.name, score: null, logo: row.home.logo },
      away: { name: row.away.name, score: null, logo: row.away.logo },
    })) as FixtureLite[];
    const now = new Date(Date.parse(target.payload.generatedAt) + 1000);
    const response = coordinator.materializeV8Snapshot(
      { id: String(target.id), key: target.key, payload: target.payload },
      fixtures,
      target.payload.rows.map(() => null),
      now,
    );
    const projectionIssues: string[] = [];
    for (const row of response.fixtures) {
      const expectedCutoff = clientFixtureCutoffAt(row.kickoffAt);
      const expectedLocked = fixtureLockState({ kickoffAt: row.kickoffAt }, now.getTime()).locked;
      if (row.cutoffAt !== expectedCutoff || row.locked !== expectedLocked) {
        projectionIssues.push(`projection mismatch for ${row.fixtureId}`);
      }
    }
    if (response.snapshot.locked !== (now.getTime() >= Date.parse(target.payload.cutoffAt))) {
      projectionIssues.push("whole-snapshot lock mismatch");
    }
    checks.push(check("real snapshot to browser lock projection", projectionIssues.length === 0,
      projectionIssues.length ? projectionIssues : `snapshot ${target.id}; ${response.fixtures.length} rows aligned`));
  }
  checks.push(testCheck(context, "src/app/v4-predictor/rolling-locks.test.tsx"));
  checks.push(testCheck(context, "src/app/v4-predictor/_components/CommanderHeader.test.tsx"));
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/immutableTrigger.test.ts"));
  return makeSection("rolling", "Rolling Lock & UI Sync", checks);
}

function provenanceIssues(record: SnapshotRecord): string[] {
  const issues: string[] = [];
  const rows = record.payload.rows.filter((row) => Boolean(row && typeof row === "object"));
  const readyRows = rows.filter((row) => row.status === "ready");
  if (!Array.isArray(record.quoteProvenance)) {
    if (readyRows.length > 0) issues.push(`snapshot ${record.id}: ready rows lack quote_provenance`);
    return issues;
  }
  const entries = record.quoteProvenance.map(objectValue).filter((entry): entry is Record<string, unknown> => entry !== null);
  if (entries.length !== record.quoteProvenance.length) issues.push(`snapshot ${record.id}: malformed provenance entry`);
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = entry.fixture_id;
    if (typeof id !== "string" || !id) {
      issues.push(`snapshot ${record.id}: provenance fixture_id missing`);
      continue;
    }
    if (ids.has(id)) issues.push(`snapshot ${record.id}: duplicate provenance for ${id}`);
    ids.add(id);
    if (!rows.some((row) => row.fixtureId === id)) issues.push(`snapshot ${record.id}: provenance for unknown ${id}`);
    const storedRow = rows.find((row) => row.fixtureId === id);
    const observationTimes = storedRow ? validV8StoredCausalObservationTimes(
      record.payload.causalObservedAt?.[id], storedRow.market?.observedAt,
    ) : false;
    if (storedRow?.status === "ready" && storedRow.market?.observedAt && !observationTimes) {
      issues.push(`snapshot ${record.id}: incomplete causal observation audit for ${id}`);
    }
    if (!("cache_hit" in entry) ||
        (entry.cache_hit !== null && typeof entry.cache_hit !== "boolean")) {
      issues.push(`snapshot ${record.id}: invalid cache_hit for ${id}`);
    }
    if (!("drift_percentage" in entry) ||
        (entry.drift_percentage !== null && !finite(entry.drift_percentage))) {
      issues.push(`snapshot ${record.id}: invalid drift_percentage for ${id}`);
    } else if (finite(entry.drift_percentage) && entry.drift_percentage < 0) {
      issues.push(`snapshot ${record.id}: negative drift_percentage for ${id}`);
    }
    if (entry.live_fetch_timestamp !== null && !validDate(entry.live_fetch_timestamp)) {
      issues.push(`snapshot ${record.id}: invalid live_fetch_timestamp for ${id}`);
    }
  }
  for (const row of readyRows) {
    const entry = entries.find((candidate) => candidate.fixture_id === row.fixtureId);
    if (!entry) {
      issues.push(`snapshot ${record.id}: missing fresh-fetch evidence for ${row.fixtureId}`);
      continue;
    }
    if (entry.cache_hit !== false) issues.push(`snapshot ${record.id}: cached quote for ${row.fixtureId}`);
    if (!validDate(entry.live_fetch_timestamp)) {
      issues.push(`snapshot ${record.id}: missing live fetch time for ${row.fixtureId}`);
    } else {
      const fetched = Date.parse(entry.live_fetch_timestamp);
      if (fetched > dateMs(record.payload.generatedAt) || fetched >= dateMs(record.payload.cutoffAt)) {
        issues.push(`snapshot ${record.id}: non-causal live fetch for ${row.fixtureId}`);
      }
      if (row.market && validDate(row.market.observedAt) && fetched > Date.parse(row.market.observedAt)) {
        issues.push(`snapshot ${record.id}: market predates provider request for ${row.fixtureId}`);
      }
    }
  }
  return issues;
}

async function auditProvenanceAndFreshFetch(context: Context): Promise<SectionResult> {
  const { policy, quote, odds } = context.runtime;
  const checks: CheckResult[] = [];
  const target = context.allRecords.filter((record) =>
    record.season === context.options.season && record.week === context.options.week &&
    record.league === context.options.league);
  const rawTargetRows = target.flatMap((record) => record.payload.rows);
  const targetRows = rawTargetRows.filter((row) => Boolean(row && typeof row === "object"));
  const targetShapeIssues = rawTargetRows.length === targetRows.length ? [] :
    [`${rawTargetRows.length - targetRows.length} malformed target fixture row(s)`];
  const provenanceIssuesAll = [...target.flatMap(provenanceIssues), ...targetShapeIssues];
  const targetReadyRows = targetRows.filter((row) => row.status === "ready");
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("persisted fresh-fetch provenance",
      "live database evidence is unavailable; no fresh-fetch claim is made"));
  } else {
    checks.push(check("persisted fresh-fetch provenance", provenanceIssuesAll.length === 0 && targetReadyRows.length > 0,
      provenanceIssuesAll.length ? provenanceIssuesAll.slice(0, 20) :
        targetReadyRows.length ? `${targetReadyRows.length} ready row(s) across ${target.length} target snapshot(s) have explicit fresh-fetch evidence` :
          target.length ? `target snapshots exist (${target.length}), but none has a ready row requiring fresh-fetch evidence` :
            "no target snapshots found", { snapshots: target.length, readyRows: targetReadyRows.length }));
  }

  const row = makeRow(policy);
  const current = policy.evaluateQuoteCheck(row, liveQuotes(row), row.market!.observedAt, "2027-10-24T14:00:00.000Z");
  const locked = policy.evaluateQuoteCheck(row, liveQuotes(row), row.market!.observedAt, "2027-10-24T15:00:00.000Z");
  const missing = policy.evaluateQuoteCheck(row, [], row.market!.observedAt, "2027-10-24T14:00:00.000Z");
  const quoteOkay = current.status === "current" && locked.status === "quote_unavailable" &&
    locked.reason === "post_cutoff_quote" && missing.status === "quote_unavailable";
  checks.push(check("same-book quote arithmetic and cutoff fail-closed (synthetic pure check)", quoteOkay,
    quoteOkay ? "current/stale evaluation is bound to the frozen book and cutoff" : "quote evaluation contract mismatch"));

  let freshOkay = false;
  let freshDetail = "strict fresh adapter was not live-called; persisted evidence and injected adapter checks used";
  try {
    let requests = 0;
    let persistentCacheDisabled = false;
    const loader: typeof odds.fetchLeagueRealOdds = async (
      _league, _earliest, _force, options = {},
    ) => {
      requests += 1;
      persistentCacheDisabled = options.usePersistentCache === false && options.bypassSingleFlight === true;
      options.onRequest?.();
      options.onResponse?.(new Response(null, { status: 200 }));
      return liveQuotes(row);
    };
    const fresh = await odds.fetchLeagueRealOddsFresh("eng.1", null, loader);
    freshOkay = requests === 1 && persistentCacheDisabled && fresh.cacheHit === false &&
      validDate(fresh.liveFetchTimestamp) && Date.parse(fresh.observedAt) >= Date.parse(fresh.liveFetchTimestamp) &&
      fresh.rows.length > 0;
    freshDetail = freshOkay ? "one uncached request; cacheHit=false; request/receipt timestamps ordered" : "strict fresh adapter contract mismatch";
  } catch (error) {
    freshDetail = safeError(error);
  }
  checks.push(check("strict fresh-fetch wrapper (injected, zero network)", freshOkay, freshDetail));

  if (!context.options.liveOdds) {
    checks.push(unknownCheck("live strict fresh odds fetch",
      context.options.offline
        ? "offline mode forbids the opt-in provider request; live freshness was not verified"
        : "not requested; use --live-odds to explicitly authorize one uncached provider fetch"));
  } else {
    try {
      const validTarget = context.records.filter((record) =>
        record.season === context.options.season && record.week === context.options.week &&
        record.league === context.options.league);
      const earliest = validTarget.flatMap((record) => record.payload.rows.map((row) => Date.parse(row.kickoffAt)))
        .filter(Number.isFinite);
      let adapterCalls = 0;
      let httpRequests = 0;
      let cacheDisabled = false;
      let singleFlightBypassed = false;
      let forceRequested = false;
      const liveLoader: typeof odds.fetchLeagueRealOdds = async (
        league, earliestKickoff, forceRefresh, options = {},
      ) => {
        adapterCalls += 1;
        cacheDisabled = options.usePersistentCache === false;
        singleFlightBypassed = options.bypassSingleFlight === true;
        forceRequested = forceRefresh === true;
        const onRequest = options.onRequest;
        options.onRequest = () => {
          httpRequests += 1;
          onRequest?.();
        };
        return odds.fetchLeagueRealOdds(league, earliestKickoff, forceRefresh, options);
      };
      const fresh = await odds.fetchLeagueRealOddsFresh(
        context.options.league,
        earliest.length ? new Date(Math.min(...earliest)) : null,
        liveLoader,
      );
      const storedRows = validTarget.flatMap((record) => record.payload.rows);
      const quoteMatchesTarget = fresh.rows.some((quote) => storedRows.some((stored) =>
        odds.fixtureKickoffsMatch(quote.fixtureKickoff, stored.kickoffAt) &&
        odds.teamNamesMatch(quote.fixtureHome, stored.home.name) &&
        odds.teamNamesMatch(quote.fixtureAway, stored.away.name) &&
        (!stored.market || quote.bookmaker === stored.market.bookmaker)));
      const liveOkay = adapterCalls === 1 && httpRequests === 1 && cacheDisabled &&
        singleFlightBypassed && forceRequested && fresh.cacheHit === false && fresh.rows.length > 0 &&
        fresh.rows.every(validCacheRow) && quoteMatchesTarget && validDate(fresh.liveFetchTimestamp) &&
        validDate(fresh.observedAt) && Date.parse(fresh.observedAt) >= Date.parse(fresh.liveFetchTimestamp);
      checks.push(check("live strict fresh odds fetch", liveOkay,
        liveOkay ? `rows=${fresh.rows.length}; one uncached HTTP request; cache disabled; fixture/bookmaker binding verified` :
          `adapterCalls=${adapterCalls}; httpRequests=${httpRequests}; cacheDisabled=${cacheDisabled}; bypass=${singleFlightBypassed}; rows=${fresh.rows.length}; targetBinding=${quoteMatchesTarget}`, {
        rows: fresh.rows.length,
        httpRequests,
        liveFetchTimestamp: fresh.liveFetchTimestamp,
        observedAt: fresh.observedAt,
      }));
    } catch (error) {
      checks.push(check("live strict fresh odds fetch", false, safeError(error)));
    }
  }
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/quoteCheck.test.ts"));
  checks.push(testCheck(context, "src/lib/va/realOddsFetcher.test.ts"));
  checks.push(testCheck(context, "src/lib/va/cacheRowValidation.test.ts"));
  return makeSection("provenance", "Quote Provenance & Fresh Fetch", checks);
}

interface QuotaProbe {
  ok: boolean;
  status: number;
  remaining: number | null;
  used: number | null;
  last: number | null;
  lastPresent: boolean;
}

function headerNumber(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function probeQuota(): Promise<QuotaProbe> {
  const key = process.env.THE_ODDS_API_KEY?.trim() || process.env.ODDS_API_KEY?.trim();
  if (!key) throw new Error("THE_ODDS_API_KEY or ODDS_API_KEY is required; no synthetic quota is permitted");
  const base = (process.env.ODDS_API_BASE || "https://api.the-odds-api.com/v4").replace(/\/+$/, "");
  const url = new URL(`${base}/sports/`);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    throw new Error("ODDS_API_BASE must use HTTPS for a non-loopback audit");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    // The API key is sent in a header, never in a logged URL. /sports/ is
    // documented by The Odds API as not counting against usage quota.
    const response = await fetch(url, {
      method: "GET",
      headers: { "x-api-key": key, accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null) as unknown;
    const probe: QuotaProbe = {
      ok: response.status >= 200 && response.status < 300 && Array.isArray(body),
      status: response.status,
      remaining: headerNumber(response, "x-requests-remaining"),
      used: headerNumber(response, "x-requests-used"),
      last: headerNumber(response, "x-requests-last"),
      lastPresent: (response.headers.get("x-requests-last") ?? "").trim() !== "",
    };
    return probe;
  } finally {
    clearTimeout(timer);
  }
}

async function auditQuota(context: Context): Promise<SectionResult> {
  const checks: CheckResult[] = [];
  let probe: QuotaProbe | null = null;
  if (context.options.offline) {
    checks.push(unknownCheck("live provider quota probe",
      "offline mode forbids provider HTTP; current quota was not verified"));
  } else {
    try {
      probe = await probeQuota();
      const headersOkay = probe.remaining !== null && probe.used !== null &&
        (!probe.lastPresent || probe.last !== null);
      const quotaDetails = `HTTP ${probe.status}; used=${probe.used ?? "unknown"}; remaining=${probe.remaining ?? "unknown"}; last=${probe.last ?? "unknown"}`;
      const quotaMetrics = {
        httpStatus: probe.status,
        requestsUsed: probe.used,
        requestsRemaining: probe.remaining,
        requestsLast: probe.last,
      };
      if (!probe.ok) checks.push(check("provider usage and remaining quota", false, quotaDetails, quotaMetrics));
      else if (!headersOkay) checks.push(unknownCheck("provider usage and remaining quota",
        `${quotaDetails}; required usage headers were not returned`, quotaMetrics));
      else checks.push(check("provider usage and remaining quota", true, quotaDetails, quotaMetrics));
    } catch (error) {
      checks.push(unknownCheck("provider usage and remaining quota", safeError(error)));
    }
  }
  if (probe && !probe.ok) {
    checks.push(check(`MW20 reserve (${context.options.budget} credits)`, false,
      `provider probe failed with HTTP ${probe.status}; reserve cannot be established`));
  } else if (!probe || probe.remaining === null || probe.used === null) {
    checks.push(unknownCheck(`MW20 reserve (${context.options.budget} credits)`,
      `quota is unknown; required reserve=${context.options.budget} credits`, {
        reserveCredits: context.options.budget,
        remainingCredits: probe?.remaining ?? null,
      }));
  } else {
    const enough = probe.remaining >= context.options.budget;
    checks.push(check(`MW20 reserve (${context.options.budget} credits)`, enough,
      enough ? `remaining ${probe.remaining} >= reserve ${context.options.budget}; margin ${probe.remaining - context.options.budget}` :
        `remaining ${probe.remaining} < required reserve=${context.options.budget}`, {
        reserveCredits: context.options.budget,
        remainingCredits: probe.remaining,
        marginCredits: probe.remaining - context.options.budget,
      }));
  }

  // A 429 must not be retried blindly or converted into a cached success.
  let rateLimitOkay = false;
  let rateLimitDetail = "not executed";
  try {
    let calls = 0;
    const result = await context.runtime.quote.loadLiveQuoteLeague("audit-rate-limit-429", null, {
      loader: async (_league, _earliest, _force, options = {}) => {
        calls += 1;
        options.onFailure?.({ kind: "http", status: 429 });
        return [];
      },
      clock: () => new Date("2027-10-24T14:00:00.000Z"),
    });
    rateLimitOkay = calls === 1 && result.rows.length === 0 &&
      result.providerFailure?.kind === "http" && result.providerFailure.status === 429;
    rateLimitDetail = rateLimitOkay ? "HTTP 429 returned no rows after one attempt; failure was not cached" : "429 retry/cache contract mismatch";
  } catch (error) {
    rateLimitDetail = safeError(error);
  }
  checks.push(check("HTTP 429 rate-limit survival (injected, zero network)", rateLimitOkay, rateLimitDetail, { loaderCalls: rateLimitOkay ? 1 : undefined }));
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("persistent cache integrity (quota context only)",
      "live database evidence is unavailable; cache was not used as fresh-fetch proof"));
  } else {
    const cacheIntegrityOkay = context.cacheMetrics.rows !== undefined &&
      (context.cacheMetrics.invalid ?? 1) === 0;
    checks.push(check("persistent cache integrity (quota context only)", cacheIntegrityOkay,
      `cache rows=${context.cache.length}; valid=${context.cacheMetrics.valid ?? 0}; expired=${context.cacheMetrics.expired ?? 0}; invalid=${context.cacheMetrics.invalid ?? "unknown"}; never used as fresh-fetch proof`,
      context.cacheMetrics));
  }
  checks.push(testCheck(context, "src/lib/va/realOddsFetcher.test.ts"));
  return makeSection("quota", "API Quota & Rate Limit Survival", checks);
}

function validRecordsForFailClosed(records: SnapshotRecord[]): SnapshotRecord | null {
  return records.find((record) => record.payload.rows.length > 0 &&
    record.payload.rows.every((row) => row && typeof row === "object")) ?? null;
}

async function auditFailClosed(context: Context): Promise<SectionResult> {
  const { policy, quote } = context.runtime;
  const checks: CheckResult[] = [];
  const row = makeRow(policy);
  const targetRecords = context.allRecords.filter((record) =>
    record.season === context.options.season && record.week === context.options.week &&
    record.league === context.options.league);
  const rawTargetRows = targetRecords.flatMap((record) => record.payload.rows);
  const targetRows = rawTargetRows.filter((row) => Boolean(row && typeof row === "object"));
  const malformedTarget = rawTargetRows.length - targetRows.length;
  const suppressionOkay = malformedTarget === 0 && targetRows.length > 0 && targetRows.every((row) =>
    row.status !== "suppressed" ||
    (row.prediction === null && row.market === null && row.v8 === null && row.targetPts === 0 &&
      SUPPRESSION_REASONS.has(row.insufficientReason ?? "")));
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("suppressed draft contract across target rows",
      "live database evidence is unavailable; persisted suppression was not verified"));
  } else {
    checks.push(check("suppressed draft contract across target rows", suppressionOkay,
      suppressionOkay ? `${targetRows.length} stored target row(s) have suppression-only shape and allowed reasons` :
        malformedTarget ? `${malformedTarget} malformed target row(s) prevent validation` :
          targetRows.length ? "a suppressed row retains prediction inputs or has an unexpected reason" :
            "no target rows available; persisted suppression cannot be verified"));
  }

  // Cache expiry/outage behavior is covered by the isolated regression process.
  // The audit itself does not prime, clear, or write either quote cache.
  const outageRegression = context.tests.get("src/lib/v8-causal-snapshot/quoteCheck.test.ts");
  const outageRegressionPassed = outageRegression?.passed === true;
  const outageRegressionDetail = outageRegressionPassed
    ? "isolated injected quote-loader regression passed; no live provider or persistent cache used"
    : stripAnsi(outageRegression?.output ?? "quote-loader regression was not executed")
      .split("\n").filter(Boolean).slice(-12).join("\n");
  checks.push(check("provider outage/stale-cache regression (isolated injected)",
    outageRegressionPassed, outageRegressionDetail || "quote-loader regression failed"));

  // Exercise the real read-only quote path against a real stored snapshot when
  // one is available. The injected loader never performs network or DB writes.
  const target = context.records.find((record) =>
    record.season === context.options.season && record.week === context.options.week &&
    record.league === context.options.league && record.payload.rows.some((row) => row.status === "ready"));
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("real read path returns quote_unavailable on injected provider failure",
      "live database evidence is unavailable; injected outage checks still ran"));
  } else if (!target) {
    checks.push(check("real quote endpoint provider-outage path", false,
      "no valid ready target snapshot is available for a real read-path stress test"));
  } else {
    const ready = target.payload.rows.find((row) => row.status === "ready")!;
    const generated = Date.parse(target.payload.generatedAt);
    const cutoff = Date.parse(target.payload.cutoffAt);
    const probeMs = generated + (cutoff - generated) / 2;
    let calls = 0;
    let persistentCacheDisabled = false;
    try {
      const result = await quote.checkV8SnapshotQuotes(target.id.toString(), [ready.fixtureId], {
        clock: () => new Date(probeMs),
        loader: async (_league, _earliest, _force, options = {}) => {
          calls += 1;
          persistentCacheDisabled = options.usePersistentCache === false;
          options.onFailure?.({ kind: "http", status: 503 });
          return [];
        },
      });
      const item = result.status === "ok" ? result.checks[0] : null;
      const okay = result.status === "ok" && item?.status === "quote_unavailable" &&
        item.reason === "live_quote_http_503" && calls === 2 && persistentCacheDisabled;
      checks.push(check("real read path returns quote_unavailable on injected provider failure", okay,
        okay ? `snapshot ${target.id}; injected HTTP 503 -> quote_unavailable; no stale fallback; no network` :
          `unexpected result ${JSON.stringify(result)}; calls=${calls}`));
    } catch (error) {
      checks.push(check("real read path returns quote_unavailable on injected provider failure", false, safeError(error)));
    }
  }

  // Build a suppression-shaped draft from a real row in memory only. This
  // verifies the generation-side contract without inserting or mutating Neon.
  const draftTarget = validRecordsForFailClosed(targetRecords);
  if (!context.databaseAvailable) {
    checks.push(unknownCheck("suppressed draft contract",
      "live database evidence is unavailable; no generation or persistence path was invoked"));
  } else if (draftTarget) {
    const original = draftTarget.payload.rows[0]!;
    const suppressed: V8SnapshotRow = {
      ...original,
      prediction: null,
      category: "V8: SUPPRESSED",
      targetPts: 0,
      status: "suppressed",
      insufficientReason: "fresh_quote_fetch_failed",
      v8: null,
      market: null,
      marketDiagnostics: {
        fixtureId: original.fixtureId,
        selectedBookmaker: null,
        skippedBookmakers: [],
        issues: ["fresh_quote_fetch_failed"],
      },
    };
    const draft: V8SnapshotDraft = {
      rows: [suppressed],
      causalObservedAt: { [suppressed.fixtureId]: [] },
      settlement: { fixtures: [], predictions: [], actuals: [] },
    };
    const invalid = policy.validateSnapshotDraft(
      draft,
      { earliestKickoffAt: draftTarget.payload.earliestKickoffAt, cutoffAt: draftTarget.payload.cutoffAt },
      new Date(draftTarget.payload.generatedAt),
    );
    checks.push(check("suppressed draft has no pick, market, or causal fallback (in-memory contract)", invalid === null &&
      suppressed.prediction === null && suppressed.market === null && suppressed.v8 === null,
      invalid ?? "suppressed status is valid and all prediction inputs are withheld"));
  } else {
    checks.push(check("suppressed draft contract", false, "no target snapshot available"));
  }
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/quoteCheck.test.ts"));
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/coordinator.test.ts"));
  checks.push(testCheck(context, "src/app/api/v8-predictor/auto/route.test.ts"));
  checks.push(testCheck(context, "src/app/api/v8-predictor/quote-check/route.test.ts"));
  return makeSection("fail-closed", "Fail-Closed Stress Test", checks);
}

function auditModelMath(context: Context): SectionResult {
  const { policy, ensemble, production, protocol } = context.runtime;
  const checks: CheckResult[] = [];
  const issues: string[] = [];
  const model = production.getV8ProductionModel();
  if (!model) issues.push("frozen production model did not load");
  if (ensemble.V8_ENSEMBLE_WEIGHT !== 0.5 || protocol.V8_ENSEMBLE_WEIGHT !== 0.5 ||
      protocol.V8_NB_SIZE !== 6 || protocol.V8_MAX_GOALS !== 10 || protocol.V8_RHO !== -0.1 ||
      protocol.V8_PROTOCOL_VERSION !== "v8-no-cheat-1") {
    issues.push("frozen ensemble/protocol constants changed");
  }
  const metadata = production.V8_PRODUCTION_MODEL_METADATA;
  if (metadata.trainingArchiveSha256 !==
      "b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218" ||
      metadata.freshEplExamUsedForFit !== false || metadata.trainingData !== "non-EPL only" ||
      metadata.selectedRidgeLambda !== 10 || metadata.protocolVersion !== protocol.V8_PROTOCOL_VERSION ||
      metadata.status !== "training_complete_fresh_exam_pending" ||
      metadata.productionDeploymentApproved !== false || metadata.championQualified !== false) {
    issues.push("frozen training-artifact provenance or approval gate changed");
  }
  if (protocol.V8_FROZEN_PROTOCOL.correctScoreMarket !== "absent; not inferred from 1X2" ||
      protocol.V8_FROZEN_PROTOCOL.trainingData !== "non-EPL only") {
    issues.push("frozen no-cheat protocol metadata changed");
  }

  const market = { home: 2.2, draw: 3.4, away: 3.1 };
  const probabilities = policy.normalizedMarketProbabilities(market.home, market.draw, market.away);
  if (!probabilities || !closeTo(sum(probabilities), 1, 1e-9) ||
      policy.normalizedMarketProbabilities(1, 3.5, 4) !== null) {
    issues.push("market de-vigging invariant failed");
  }
  for (const [score, expected] of [["2-1", "Home"], ["1-1", "Draw"], ["0-2", "Away"]] as const) {
    if (policy.exactScoreSelection(score) !== expected) issues.push(`exact-score mapping failed for ${score}`);
  }
  if (policy.exactScoreSelection("2--1") !== null || policy.exactScoreSelection("x") !== null) {
    issues.push("invalid exact-score input was accepted");
  }

  const causalMarket = makeRow(policy).market!;
  const causalFeatures = [
    1.4, 1.1, 1.5, 1.2, 5.2, 0.8, 0.9, 1.1, 1.3, 4.8,
    ...causalMarket.probabilities.map((probability) => Math.log(probability)),
  ];
  const causalInput: V8LiveInput = {
    homeXg: 1.4,
    awayXg: 0.8,
    features: causalFeatures,
    market: causalMarket,
    causalObservedAt: causalTimes(causalMarket.observedAt),
  };
  const causalIssues: string[] = [];
  if (causalInput.causalObservedAt.length !== V8_LIVE_CAUSAL_AUDIT_COUNT ||
      causalInput.causalObservedAt.length - 1 !== V8_CAUSAL_FEATURE_OBSERVATION_COUNT) {
    causalIssues.push("causal audit does not contain ten feature observations plus the market receipt");
  }
  if (!validV8LiveInput(causalInput)) causalIssues.push("valid synthetic live input was rejected");
  if (validV8LiveInput({
    ...causalInput,
    causalObservedAt: causalInput.causalObservedAt.slice(1),
  })) causalIssues.push("market-only/incomplete causal audit was accepted");
  const unboundFeatures = [...causalFeatures];
  unboundFeatures[10] = (unboundFeatures[10] ?? 0) + 0.01;
  if (validV8LiveInput({ ...causalInput, features: unboundFeatures })) {
    causalIssues.push("log-market feature binding was not enforced");
  }
  checks.push(check("causal input timestamps and feature bindings", causalIssues.length === 0,
    causalIssues.length ? causalIssues : "11 timestamps; ten team observations; xG and log-market bindings enforced"));

  if (model) {
    const input = {
      homeXg: 1.4,
      awayXg: 0.8,
      features: [1.4, 1.1, 1.5, 1.2, 5.2, 0.8, 0.9, 1.1, 1.3, 4.8, -0.8, -1.1, -1.3],
      market,
    };
    const pick = ensemble.predictV8Ensemble(model, input);
    const repeated = ensemble.predictV8Ensemble(model, input);
    if (!pick || !repeated) {
      issues.push("ensemble returned no pick for a valid deterministic input");
    } else {
      const outcomes = ["H", "D", "A"] as const;
      const outcomeTotal = sum(outcomes.map((outcome) => pick.ensembleOutcomeProbabilities[outcome]));
      const gridTotal = sum(outcomes.map((outcome) => pick.modelEnsembleOutcomeProbabilities[outcome]));
      if (!outcomes.every((outcome) => {
        const expected = ensemble.V8_ENSEMBLE_WEIGHT * pick.v6BlendedOutcomeProbabilities[outcome] +
          (1 - ensemble.V8_ENSEMBLE_WEIGHT) * pick.mlBlendedOutcomeProbabilities[outcome];
        return finite(pick.ensembleOutcomeProbabilities[outcome]) &&
          pick.ensembleOutcomeProbabilities[outcome] >= 0 && closeTo(pick.ensembleOutcomeProbabilities[outcome], expected, 1e-9);
      })) issues.push("ensemble outcome weights are not the frozen 50/50 blend");
      if (!closeTo(outcomeTotal, 1, 1e-8) || !closeTo(gridTotal, 1, 1e-8)) {
        issues.push("ensemble probability distributions do not sum to one");
      }
      if (pick.ensembleWeight !== 0.5 || pick.outcomeProbability !== pick.ensembleOutcomeProbabilities[pick.outcome] ||
          !finite(pick.exactProbability) || pick.exactProbability <= 0 || pick.exactProbability > 1 ||
          !closeTo(pick.expectedPoints, 10 * pick.outcomeProbability + 10 * pick.exactProbability, 1e-8)) {
        issues.push("ensemble diagnostics/expected-points invariant failed");
      }
      const mapped = policy.exactScoreSelection(pick.scoreline);
      const expectedOutcome = mapped === "Home" ? "H" : mapped === "Draw" ? "D" : mapped === "Away" ? "A" : null;
      if (expectedOutcome !== pick.outcome) issues.push("modal exact score and locked outcome disagree");
      if (!finite(pick.homeMean) || !finite(pick.awayMean) || pick.homeMean < 0 || pick.awayMean < 0 ||
          pick.rho !== model.rho || JSON.stringify(pick) !== JSON.stringify(repeated)) {
        issues.push("ensemble means, rho, or determinism invariant failed");
      }

      interface AuditScoreCell {
        homeGoals: number;
        awayGoals: number;
        probability: number;
      }
      const gridIssues: string[] = [];
      const outcomeOf = (cell: AuditScoreCell): "H" | "D" | "A" =>
        cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
      const v6Cells = dixonColesGrid(input.homeXg, input.awayXg, model.rho, model.maxGoals).cells;
      const mlRawCells: AuditScoreCell[] = [];
      for (let homeGoals = 0; homeGoals <= model.maxGoals; homeGoals += 1) {
        for (let awayGoals = 0; awayGoals <= model.maxGoals; awayGoals += 1) {
          const probability = negBinomPmf(homeGoals, pick.homeMean, model.home.size) *
            negBinomPmf(awayGoals, pick.awayMean, model.away.size) *
            dixonColesTau(homeGoals, awayGoals, pick.homeMean, pick.awayMean, model.rho);
          mlRawCells.push({ homeGoals, awayGoals, probability });
        }
      }
      const v6Total = sum(v6Cells.map((cell) => cell.probability));
      const mlTotal = sum(mlRawCells.map((cell) => cell.probability));
      if (!finite(v6Total) || !finite(mlTotal) || v6Total <= 0 || mlTotal <= 0 ||
          ![...v6Cells, ...mlRawCells].every((cell) => finite(cell.probability) && cell.probability >= 0)) {
        gridIssues.push("component score grids are not finite, non-negative distributions");
      } else {
        const mlByKey = new Map(mlRawCells.map((cell) => [
          `${cell.homeGoals}:${cell.awayGoals}`,
          { ...cell, probability: cell.probability / mlTotal },
        ]));
        const blended: Array<AuditScoreCell | null> = v6Cells.map((cell) => {
          const ml = mlByKey.get(`${cell.homeGoals}:${cell.awayGoals}`);
          if (!ml) return null;
          return {
            homeGoals: cell.homeGoals,
            awayGoals: cell.awayGoals,
            probability: ensemble.V8_ENSEMBLE_WEIGHT * (cell.probability / v6Total) +
              (1 - ensemble.V8_ENSEMBLE_WEIGHT) * ml.probability,
          };
        });
        const cells = blended.filter((cell): cell is AuditScoreCell => cell !== null);
        const blendedTotal = sum(cells.map((cell) => cell.probability));
        if (cells.length !== v6Cells.length || cells.length !== mlRawCells.length ||
            !finite(blendedTotal) || blendedTotal <= 0) {
          gridIssues.push("component score grids do not have matching finite cells");
        } else {
          for (const cell of cells) cell.probability /= blendedTotal;
          const expectedModal = cells.filter((cell) => outcomeOf(cell) === pick.outcome).sort((left, right) => {
            const probabilityDifference = right.probability - left.probability;
            if (Math.abs(probabilityDifference) > 1e-12) return probabilityDifference;
            const totalDifference = left.homeGoals + left.awayGoals - right.homeGoals - right.awayGoals;
            if (totalDifference !== 0) return totalDifference;
            return left.homeGoals - right.homeGoals || left.awayGoals - right.awayGoals;
          })[0];
          if (!expectedModal || pick.scoreline !== `${expectedModal.homeGoals}-${expectedModal.awayGoals}` ||
              !closeTo(pick.exactProbability, expectedModal.probability, 1e-8) ||
              !closeTo(sum(cells.map((cell) => cell.probability)), 1, 1e-8)) {
            gridIssues.push("exact-score grid is not normalized or its modal cell/probability is wrong");
          }
          const expectedModelOutcome: Record<"H" | "D" | "A", number> = { H: 0, D: 0, A: 0 };
          for (const cell of cells) expectedModelOutcome[outcomeOf(cell)] += cell.probability;
          for (const outcome of outcomes) {
            if (!closeTo(pick.modelEnsembleOutcomeProbabilities[outcome], expectedModelOutcome[outcome], 1e-8)) {
              gridIssues.push(`model-only grid outcome ${outcome} does not match the exact-score grid`);
            }
          }
        }
      }
      for (const [label, distribution] of [
        ["V6", pick.v6BlendedOutcomeProbabilities],
        ["NB", pick.mlBlendedOutcomeProbabilities],
      ] as const) {
        if (!outcomes.every((outcome) => finite(distribution[outcome]) && distribution[outcome] >= 0) ||
            !closeTo(sum(outcomes.map((outcome) => distribution[outcome])), 1, 1e-8)) {
          gridIssues.push(`${label} blended outcome distribution is invalid`);
        }
      }
      issues.push(...gridIssues.map((issue) => `exact-score grid: ${issue}`));
    }
  }
  checks.push(check("probabilities, exact-score mapping, causal weights, and deterministic ensemble", issues.length === 0,
    issues.length ? issues.slice(0, 20) : "50/50 outcome and grid blends; normalized probabilities; modal score/outcome agreement; expected-points formula verified",
    { ensembleWeight: ensemble.V8_ENSEMBLE_WEIGHT, protocolVersion: protocol.V8_PROTOCOL_VERSION }));
  checks.push(testCheck(context, "src/lib/backtest/v8Ensemble.test.ts"));
  checks.push(testCheck(context, "src/lib/v8-predictor.test.ts"));
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/policy.test.ts"));
  checks.push(testCheck(context, "src/lib/v8-causal-snapshot/coordinator.test.ts"));
  return makeSection("model", "Model Math & Ensemble Integrity", checks);
}

const REQUIRED_COLUMNS: Record<string, Record<string, string>> = {
  v8_causal_snapshots: {
    id: "integer", snapshot_key: "text", season: "text", matchweek: "integer", league_slug: "text",
    generated_at: "timestamp with time zone", earliest_kickoff_at: "timestamp with time zone",
    cutoff_at: "timestamp with time zone", payload: "jsonb", quote_provenance: "jsonb",
    created_at: "timestamp with time zone",
  },
  league_odds_cache: {
    league_slug: "text", sport_key: "text", response_json: "jsonb",
    fetched_at: "timestamp with time zone", expires_at: "timestamp with time zone",
  },
  ranking_forecast_snapshots: {
    id: "integer", event_id: "text", ranking_mode: "text", kickoff_at: "timestamp with time zone",
    captured_at: "timestamp with time zone", model_version: "text", forecast_payload: "jsonb",
    input_provenance: "jsonb", snapshot_hash: "text", data_completeness_score: "integer",
  },
  performance_log: {
    id: "integer", event_id: "text", ranking_mode: "text", actual_result_status: "text",
    home_score: "integer", away_score: "integer", total_picks: "integer", hits: "integer",
    misses: "integer", pending: "integer", accuracy: "real", top10_detail: "jsonb",
    forecast_snapshot_id: "integer",
  },
  predictions: { forecast_snapshot_id: "integer", ranking_mode: "text" },
};

interface SchemaColumn extends QueryResultRow {
  table_name: string;
  column_name: string;
  data_type: string;
}

interface SnapshotDbRow extends QueryResultRow {
  id: number;
  snapshot_key: string;
  season: string;
  matchweek: number;
  league_slug: string;
  generated_at: Date;
  earliest_kickoff_at: Date;
  cutoff_at: Date;
  payload: unknown;
  quote_provenance: unknown;
  created_at: Date;
}

interface CacheDbRow extends QueryResultRow {
  league_slug: string;
  sport_key: string;
  response_json: unknown;
  fetched_at: Date;
  expires_at: Date;
}

async function schemaIssues(client: PoolClient): Promise<string[]> {
  const tables = Object.keys(REQUIRED_COLUMNS);
  const result = await client.query<SchemaColumn>(
    `SELECT table_name, column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [tables],
  );
  const actual = new Map(result.rows.map((row) => [`${row.table_name}.${row.column_name}`, row.data_type]));
  const issues: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    for (const [column, type] of Object.entries(columns)) {
      const key = `${table}.${column}`;
      if (!actual.has(key)) issues.push(`missing ${key}`);
      else if (actual.get(key) !== type) issues.push(`${key} has type ${actual.get(key)}, expected ${type}`);
    }
  }
  return issues;
}

async function constraintIssues(client: PoolClient): Promise<string[]> {
  const issues: string[] = [];
  const constraints = await client.query<{ name: string; definition: string | null }>(
    `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = 'v8_causal_snapshots'`,
  );
  const byName = new Map(constraints.rows.map((row) => [row.name, row.definition ?? ""]));
  for (const name of ["v8_causal_snapshots_cutoff_check", "v8_causal_snapshots_lock_check"]) {
    if (!byName.has(name)) issues.push(`missing constraint ${name}`);
  }
  const cutoffDefinition = (byName.get("v8_causal_snapshots_cutoff_check") ?? "").replace(/\s+/g, " ");
  if (!cutoffDefinition.includes("generated_at") || !cutoffDefinition.includes("cutoff_at") ||
      !cutoffDefinition.includes("<")) {
    issues.push("cutoff constraint does not bind generated_at < cutoff_at");
  }
  const lockDefinition = (byName.get("v8_causal_snapshots_lock_check") ?? "").replace(/\s+/g, " ");
  const oneHour = ["1 hour", "01:00:00", "1:00:00", "3600 seconds"].some((value) =>
    lockDefinition.toLowerCase().includes(value));
  if (!lockDefinition.includes("earliest_kickoff_at") || !lockDefinition.includes("cutoff_at") ||
      !lockDefinition.includes("interval") || !oneHour) {
    issues.push("lock constraint does not enforce earliest kickoff minus one hour");
  }
  const indexes = await client.query<{ name: string; definition: string }>(
    `SELECT indexname AS name, indexdef AS definition
       FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'v8_causal_snapshots'`,
  );
  const unique = indexes.rows.find((row) => row.name === "v8_causal_snapshots_key_generated_uidx");
  if (!unique || !/CREATE UNIQUE INDEX/i.test(unique.definition) ||
      !unique.definition.includes("snapshot_key") || !unique.definition.includes("generated_at")) {
    issues.push("missing or incorrect unique snapshot key/generated-at index");
  }
  const triggers = await client.query<{
    name: string;
    definition: string;
    enabled: string;
    functionName: string;
    functionDefinition: string;
  }>(
    `SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS definition,
            t.tgenabled AS enabled, p.proname AS "functionName",
            pg_get_functiondef(p.oid) AS "functionDefinition"
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = 'public' AND c.relname = 'v8_causal_snapshots' AND NOT t.tgisinternal`,
  );
  const immutable = triggers.rows.find((row) => row.name === "v8_causal_snapshots_immutable_trg");
  if (!immutable) {
    issues.push("missing immutable V8 snapshot trigger v8_causal_snapshots_immutable_trg");
  } else {
    if (!hasImmutableMutationCoverage(immutable.definition)) {
      issues.push(`immutable trigger does not provide unconditional BEFORE coverage for unrestricted UPDATE and DELETE; definition: ${immutable.definition.replace(/\s+/g, " ")}`);
    }
    if (!["O", "A"].includes(immutable.enabled)) {
      issues.push(`immutable trigger is disabled (tgenabled=${immutable.enabled})`);
    }
    if (immutable.functionName !== "reject_v8_causal_snapshot_mutation") {
      issues.push(`immutable trigger uses unexpected function ${immutable.functionName}`);
    }
    if (!/RAISE\s+EXCEPTION/i.test(immutable.functionDefinition)) {
      issues.push("immutable trigger function does not raise an exception");
    }
  }
  return issues;
}

function inspectSnapshot(
  runtime: Runtime,
  raw: SnapshotDbRow,
): { record: SnapshotRecord | null; issues: string[] } {
  const issues: string[] = [];
  const payload = parsePayload(raw.payload);
  if (!payload) return { record: null, issues: [`snapshot ${raw.id}: payload is not an object with rows`] };
  const record: SnapshotRecord = {
    id: raw.id,
    key: raw.snapshot_key,
    season: raw.season,
    week: raw.matchweek,
    league: raw.league_slug,
    generatedAt: raw.generated_at,
    earliestKickoffAt: raw.earliest_kickoff_at,
    cutoffAt: raw.cutoff_at,
    createdAt: raw.created_at,
    payload,
    quoteProvenance: raw.quote_provenance,
  };
  try {
    // The payload is untrusted database input. Keep inspecting other rows if
    // one malformed row causes a validator or property access to throw.
    const invalid = runtime.policy.validateSnapshotPayload(payload);
    if (invalid) issues.push(`snapshot ${raw.id}: ${invalid}`);
    const expectedKey = runtime.policy.causalSnapshotKey(payload.season, payload.week, payload.leagueSlug);
    if (!expectedKey || record.key !== expectedKey || payload.week !== record.week ||
        payload.season !== record.season || payload.leagueSlug !== record.league) {
      issues.push(`snapshot ${raw.id}: key/column/payload identity mismatch`);
    }
    const generated = Date.parse(payload.generatedAt);
    const earliest = Date.parse(payload.earliestKickoffAt);
    const cutoff = Date.parse(payload.cutoffAt);
    if (!Number.isFinite(generated) || !Number.isFinite(earliest) || !Number.isFinite(cutoff) ||
        generated >= cutoff || cutoff !== earliest - REQUIRED_LOCK_LEAD_MS ||
        dateMs(record.generatedAt) !== generated || dateMs(record.earliestKickoffAt) !== earliest ||
        dateMs(record.cutoffAt) !== cutoff) {
      issues.push(`snapshot ${raw.id}: invalid or mismatched lock timestamps`);
    }
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    const ids = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row !== "object") {
        issues.push(`snapshot ${raw.id}: malformed fixture row`);
        continue;
      }
      const fixtureId = typeof row.fixtureId === "string" ? row.fixtureId : "<missing>";
      if (ids.has(fixtureId)) issues.push(`snapshot ${raw.id}: duplicate fixture ${fixtureId}`);
      ids.add(fixtureId);
      if (row.status === "ready") {
        if (!row.prediction || !runtime.policy.exactScoreSelection(row.prediction) || row.targetPts !== 20) {
          issues.push(`snapshot ${raw.id}/${fixtureId}: invalid ready pick or target points`);
        }
        if (!validV8MarketProvenance(row.market)) {
          issues.push(`snapshot ${raw.id}/${fixtureId}: invalid market provenance`);
        } else {
          const expected = runtime.policy.normalizedMarketProbabilities(row.market.home, row.market.draw, row.market.away);
          if (!expected || expected.some((value, index) => !closeTo(value, row.market!.probabilities[index]!))) {
            issues.push(`snapshot ${raw.id}/${fixtureId}: market probabilities do not match odds`);
          }
          const observed = Date.parse(row.market.observedAt);
          if (!Number.isFinite(observed) || observed >= cutoff || observed > generated) {
            issues.push(`snapshot ${raw.id}/${fixtureId}: non-causal market receipt`);
          }
        }
        const diagnostics = row.v8;
        if (!diagnostics) {
          issues.push(`snapshot ${raw.id}/${fixtureId}: ready row has no model diagnostics`);
        } else {
          const values = [diagnostics.expectedPoints, diagnostics.outcomeProbability, diagnostics.exactProbability,
            diagnostics.homeMean, diagnostics.awayMean, diagnostics.ensembleWeight];
          if (!values.every(finite) || diagnostics.outcomeProbability <= 0 || diagnostics.outcomeProbability > 1 ||
              diagnostics.exactProbability <= 0 || diagnostics.exactProbability > 1 ||
              diagnostics.homeMean < 0 || diagnostics.awayMean < 0 ||
              !closeTo(diagnostics.ensembleWeight, runtime.ensemble.V8_ENSEMBLE_WEIGHT, 1e-9) ||
              !closeTo(diagnostics.expectedPoints,
                10 * diagnostics.outcomeProbability + 10 * diagnostics.exactProbability, 1e-6)) {
            issues.push(`snapshot ${raw.id}/${fixtureId}: invalid model diagnostics`);
          }
        }
      }
      if (row.status === "suppressed" &&
          (row.prediction !== null || row.market !== null || row.v8 !== null || row.targetPts !== 0)) {
        issues.push(`snapshot ${raw.id}/${fixtureId}: suppressed row retains prediction inputs`);
      }
      if (row.status === "suppressed" && !SUPPRESSION_REASONS.has(row.insufficientReason ?? "")) {
        issues.push(`snapshot ${raw.id}/${fixtureId}: suppressed row has an invalid reason`);
      }
      const observations = payload.causalObservedAt?.[fixtureId];
      if (row.status === "ready" &&
          !validV8StoredCausalObservationTimes(observations, row.market?.observedAt)) {
        issues.push(`snapshot ${raw.id}/${fixtureId}: incomplete causal observation audit`);
      }
      if (Array.isArray(observations)) {
        for (const observed of observations) {
          const timestamp = Date.parse(observed);
          if (!Number.isFinite(timestamp) || timestamp >= cutoff || timestamp > generated) {
            issues.push(`snapshot ${raw.id}/${fixtureId}: non-causal observation retained`);
            break;
          }
        }
      }
    }
    issues.push(...provenanceIssues(record));
  } catch (error) {
    issues.push(`snapshot ${raw.id}: row inspection failed closed: ${safeError(error)}`);
  }
  return { record, issues };
}

async function auditDatabase(context: Context, client: PoolClient): Promise<DatabaseResult> {
  const checks: CheckResult[] = [];
  const readOnly = await client.query<{ setting: string }>("SELECT current_setting('transaction_read_only') AS setting");
  checks.push(check("PostgreSQL transaction is read-only", readOnly.rows[0]?.setting === "on",
    `transaction_read_only=${readOnly.rows[0]?.setting ?? "unknown"}`));

  const schema = await schemaIssues(client);
  checks.push(check("Neon schema columns and types", schema.length === 0,
    schema.length ? schema.slice(0, 30) : "V8, odds-cache, forecast, performance, and prediction contracts present"));
  const constraints = await constraintIssues(client);
  checks.push(check("V8 constraints, unique index, and immutable trigger", constraints.length === 0,
    constraints.length ? constraints : "cutoff/lock checks, unique version index, and immutable trigger verified"));

  const rawRows = await client.query<SnapshotDbRow>(
    `SELECT id, snapshot_key, season, matchweek, league_slug, generated_at,
            earliest_kickoff_at, cutoff_at, payload, quote_provenance, created_at
       FROM public.v8_causal_snapshots
      ORDER BY generated_at DESC, id DESC`,
  );
  const allRecords: SnapshotRecord[] = [];
  const validRecords: SnapshotRecord[] = [];
  const rowIssues: string[] = [];
  for (const raw of rawRows.rows) {
    const inspected = inspectSnapshot(context.runtime, raw);
    if (inspected.record) {
      allRecords.push(inspected.record);
      if (inspected.issues.length === 0) validRecords.push(inspected.record);
    }
    rowIssues.push(...inspected.issues);
  }
  const targetCount = allRecords.filter((record) => record.season === context.options.season &&
    record.week === context.options.week && record.league === context.options.league).length;
  checks.push(check("V8 snapshot row integrity", rowIssues.length === 0 && rawRows.rowCount !== 0 && targetCount > 0,
    rowIssues.length ? rowIssues.slice(0, 30) : rawRows.rowCount === 0 ? "no V8 snapshots found" :
      targetCount === 0 ? `no target rows for ${context.options.season} MW${context.options.week} ${context.options.league}` :
        `${rawRows.rowCount} snapshot row(s) passed payload, provenance, math, and causal-time checks; ${targetCount} target row(s)`, {
    rows: rawRows.rowCount ?? 0,
    targetRows: targetCount,
    issues: rowIssues.length,
  }));
  const availableTargets = allRecords.map((record) =>
    `${record.season}/MW${record.week}/${record.league}`).slice(0, 8);
  checks.push(check(`MW${context.options.week} target snapshot presence`, targetCount > 0,
    targetCount > 0 ? `${targetCount} target snapshot(s) found` :
      `no rows for ${context.options.season} MW${context.options.week} ${context.options.league}; available: ${availableTargets.length ? availableTargets.join(", ") : "none"}; use --season 2026-27 --week 19 --league eng.1 (or --week=19) to select an existing target`));

  const rawCache = await client.query<CacheDbRow>(
    `SELECT league_slug, sport_key, response_json, fetched_at, expires_at
       FROM public.league_odds_cache
      ORDER BY league_slug`,
  );
  const cache: CacheRecord[] = [];
  const cacheIssues: string[] = [];
  let valid = 0;
  let expired = 0;
  const now = Date.now();
  for (const raw of rawCache.rows) {
    cache.push({
      league: raw.league_slug,
      sportKey: raw.sport_key,
      responseJson: raw.response_json,
      fetchedAt: raw.fetched_at,
      expiresAt: raw.expires_at,
    });
    const invalidIndexes = invalidCacheRowIndexes(raw.response_json);
    if (invalidIndexes === null) {
      cacheIssues.push(`cache ${raw.league_slug}: response_json is not an array`);
    } else if (invalidIndexes.length > 0) {
      cacheIssues.push(`cache ${raw.league_slug}: malformed response_json row index(es) ${invalidIndexes.slice(0, 10).join(",")}`);
    }
    if (!(raw.fetched_at instanceof Date) || !(raw.expires_at instanceof Date) ||
        !Number.isFinite(raw.fetched_at.getTime()) || !Number.isFinite(raw.expires_at.getTime()) ||
        raw.expires_at.getTime() <= raw.fetched_at.getTime()) {
      cacheIssues.push(`cache ${raw.league_slug}: invalid fetch/expiry timestamps`);
    } else if (raw.expires_at.getTime() <= now) expired += 1;
    else valid += 1;
    const expectedSport = context.runtime.odds.sportKeyForLeague(raw.league_slug);
    if (expectedSport && expectedSport !== raw.sport_key) cacheIssues.push(`cache ${raw.league_slug}: sport key mismatch`);
  }
  const cacheMetrics = { rows: cache.length, valid, expired, invalid: cacheIssues.length };
  checks.push(check("odds-cache row integrity", cacheIssues.length === 0,
    cacheIssues.length ? cacheIssues.slice(0, 20) : `${cache.length} cache row(s) structurally valid; expiry is reported separately`, cacheMetrics));

  const ranking = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM public.ranking_forecast_snapshots
      WHERE captured_at >= kickoff_at OR ranking_mode NOT IN ('A','B','C','D','E')`,
  );
  checks.push(check("immutable forecast rows satisfy capture/mode invariants", ranking.rows[0]?.count === 0,
    `violations=${ranking.rows[0]?.count ?? "unknown"}`));
  const performance = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM public.performance_log
      WHERE total_picks < 0 OR hits < 0 OR misses < 0 OR pending < 0
         OR hits + misses + pending <> total_picks
         OR accuracy::text IN ('NaN', 'Infinity', '-Infinity') OR accuracy < 0 OR accuracy > 1
         OR actual_result_status NOT IN ('pending', 'verified', 'unavailable', 'unverified')
         OR (actual_result_status = 'verified' AND
             (home_score IS NULL OR away_score IS NULL OR home_score < 0 OR away_score < 0
              OR actual_result_source IS NULL OR actual_result_verified_at IS NULL))
         OR (actual_result_status = 'pending' AND (home_score IS NOT NULL OR away_score IS NOT NULL))`,
  );
  checks.push(check("performance rows satisfy score/count invariants", performance.rows[0]?.count === 0,
    `violations=${performance.rows[0]?.count ?? "unknown"}`));

  context.allRecords = allRecords;
  context.records = validRecords;
  context.cache = cache;
  context.cacheMetrics = cacheMetrics;
  return {
    section: makeSection("database", "Database Health", checks),
    records: validRecords,
    cache,
    cacheMetrics,
  };
}

function printDashboard(sections: SectionResult[], options: Options, started: number): void {
  const passedSections = sections.filter((section) => section.status === "PASS").length;
  const failedChecks = sections.flatMap((section) => section.checks).filter((item) => item.status === "FAIL").length;
  const unknownChecks = sections.flatMap((section) => section.checks).filter((item) => item.status === "UNKNOWN").length;
  const overall: CheckStatus = sections.some((section) => section.status === "FAIL") ? "FAIL" :
    sections.some((section) => section.status === "UNKNOWN") ? "UNKNOWN" : "PASS";
  const statusPaint = (status: CheckStatus, value: string): string =>
    paint(status === "PASS" ? "green" : status === "FAIL" ? "red" : "yellow", value);
  console.log(`\n${paint("cyan", "=".repeat(78))}`);
  console.log(paint("bold", "V8 FULL-SYSTEM AUDIT — READ-ONLY DASHBOARD"));
  console.log(`${paint("cyan", "Target")}: ${options.season} · MW${options.week} · ${options.league} · ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`${paint("cyan", "Mode")}: ${options.offline ? "offline (provider HTTP forbidden)" : "quota-free live probe"}${options.liveOdds ? " + one strict odds fetch" : ""}`);
  console.log(paint("cyan", "-".repeat(78)));
  for (const section of sections) {
    console.log(`${statusPaint(section.status, section.status)}  ${section.title}`);
    for (const item of section.checks) {
      const mark = item.status === "PASS" ? paint("green", "✓") : item.status === "FAIL" ? paint("red", "✗") : paint("yellow", "?");
      const unknownLabel = item.status === "UNKNOWN" ? ` ${paint("yellow", "UNKNOWN")}` : "";
      console.log(`  ${mark} ${item.name}${unknownLabel}`);
      if (item.status !== "PASS") {
        for (const detail of item.details.slice(0, 8)) {
          console.log(`      ${statusPaint(item.status, detail)}`);
        }
      } else if (["provider usage and remaining quota", `MW20 reserve (${options.budget} credits)`].includes(item.name) ||
          item.name.includes("isolated injected")) {
        for (const detail of item.details) console.log(`      ${paint("green", detail)}`);
      }
    }
  }
  console.log(paint("cyan", "-".repeat(78)));
  console.log(`${statusPaint(overall, overall)}  ${passedSections}/${sections.length} sections passed · ${failedChecks} failed · ${unknownChecks} unknown`);
  console.log("Read-only guarantee: no database writes, generation, overrides, or cache writes; any opened Neon transaction is rolled back.");
}

function printJson(sections: SectionResult[], options: Options, started: number, exitCode: number): void {
  console.log(JSON.stringify({
    schema: "full-v8-audit-v1",
    auditedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    target: { season: options.season, week: options.week, league: options.league },
    mode: { offline: options.offline, liveOdds: options.liveOdds },
    readOnly: { databaseTransaction: "BEGIN READ ONLY / ROLLBACK (when DATABASE_URL is configured)", databaseWrites: 0, cacheWrites: 0 },
    passed: sections.every((section) => section.passed),
    exitCode,
    sections,
  }, null, 2));
}

async function main(): Promise<number> {
  const started = Date.now();
  let options: Options | null;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(paint("red", `FAIL configuration: ${safeError(error)}`));
    return 2;
  }
  if (!options) return 0;

  const hasDatabaseUrl = Boolean(process.env.DATABASE_URL?.trim());
  const runtime: Runtime = {
    policy: await import("../src/lib/v8-causal-snapshot/policy"),
    coordinator: await import("../src/lib/v8-causal-snapshot/coordinator"),
    quote: await import("../src/lib/v8-causal-snapshot/quoteCheck"),
    odds: await import("../src/lib/va/realOddsFetcher"),
    ensemble: await import("../src/lib/backtest/v8Ensemble"),
    production: await import("../src/lib/backtest/v8ProductionModel"),
    protocol: await import("../src/lib/backtest/v8Protocol"),
  };
  const context: Context = {
    options,
    runtime,
    allRecords: [],
    records: [],
    cache: [],
    cacheMetrics: {},
    databaseAvailable: false,
    tests: runRegressionSuites(),
  };
  const sections = new Map<string, SectionResult>();
  let rollbackFailure: string | null = null;
  let destroyClient = false;
  if (!hasDatabaseUrl) {
    sections.set("database", makeSection("database", "Database Health",
      [unknownCheck("real DATABASE_URL required",
        "set a real DATABASE_URL for Neon evidence; no synthetic or in-memory database fallback was used")]));
  } else {
    try {
      const { pool } = await import("../src/db");
      context.pool = pool;
      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        await client.query("BEGIN READ ONLY");
        const database = await auditDatabase(context, client);
        context.databaseAvailable = true;
        sections.set("database", database.section);
      } catch (error) {
        sections.set("database", makeSection("database", "Database Health",
          [check("Neon connection/read-only audit", false, safeError(error))]));
      } finally {
        if (client) {
          try {
            await client.query("ROLLBACK");
          } catch (error) {
            rollbackFailure = safeError(error);
            destroyClient = true;
          } finally {
            client.release(destroyClient);
          }
        }
      }
    } catch (error) {
      sections.set("database", makeSection("database", "Database Health",
        [check("database initialization", false, safeError(error))]));
    }
  }
  if (rollbackFailure) {
    context.databaseAvailable = false;
    const existing = sections.get("database");
    sections.set("database", makeSection("database", "Database Health", [
      ...(existing?.checks ?? [unknownCheck("database evidence unavailable")]),
      check("Neon transaction rollback", false, rollbackFailure),
    ]));
  }

  const runners: Array<[string, () => SectionResult | Promise<SectionResult>]> = [
    ["rolling", () => auditRollingAndUi(context)],
    ["provenance", () => auditProvenanceAndFreshFetch(context)],
    ["quota", () => auditQuota(context)],
    ["fail-closed", () => auditFailClosed(context)],
    ["model", () => auditModelMath(context)],
  ];
  for (const [id, run] of runners) {
    try {
      sections.set(id, await run());
    } catch (error) {
      const title = SECTION_TITLES.find(([sectionId]) => sectionId === id)?.[1] ?? id;
      sections.set(id, makeSection(id, title, [check("section completed", false, safeError(error))]));
    }
  }

  const ordered = SECTION_TITLES
    .map(([id]) => sections.get(id))
    .filter((section): section is SectionResult => Boolean(section));
  const hasFailure = ordered.some((section) => section.checks.some((item) => item.status === "FAIL"));
  const hasUnknown = ordered.some((section) => section.checks.some((item) => item.status === "UNKNOWN"));
  const exitCode = hasFailure ? 1 : hasUnknown ? 2 : 0;
  if (options.json) printJson(ordered, options, started, exitCode);
  else printDashboard(ordered, options, started);
  if (context.pool) {
    try {
      await context.pool.end();
    } catch {
      // The dashboard result is more useful than a secondary pool-close error.
    }
  }
  return exitCode;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  console.error(paint("red", `FAIL audit aborted: ${safeError(error)}`));
  process.exitCode = 2;
});
