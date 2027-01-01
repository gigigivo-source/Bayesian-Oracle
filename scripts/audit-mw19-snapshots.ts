#!/usr/bin/env tsx
/**
 * Read-only forensic audit for the 2026-27 Premier League Matchweek 19
 * V8 causal snapshots. This script deliberately does NOT call the live quote
 * loader: doing so could make a new provider request or populate a cache.
 *
 * Usage:
 *   npx tsx scripts/audit-mw19-snapshots.ts
 *   npx tsx scripts/audit-mw19-snapshots.ts --json
 *
 * DATABASE_URL is loaded from the environment, .env.local, or .env using the
 * app's existing pool configuration. There is no memory-store fallback. All
 * queries run in one PostgreSQL READ ONLY transaction and are rolled back.
 *
 * The current schema persists stored market.observedAt in each snapshot, but
 * it does not persist a historical per-check live_fetch_timestamp, cache_hit,
 * or drift result. Those values therefore remain null unless an explicit
 * quote-check object is present in the snapshot payload. In particular,
 * league_odds_cache.fetched_at is current cache metadata and is never copied
 * into a snapshot's live-fetch field.
 */

import dotenv from "dotenv";
dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });

import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { pool } from "../src/db";
import { leagueOddsCache, v8CausalSnapshots } from "../src/db/schema";
import { sameTeam } from "../src/lib/market-odds";
import type { V8SnapshotPayload } from "../src/lib/v8-causal-snapshot/types";

const SEASON = "2026-27";
const MATCHWEEK = 19;
const LEAGUE_SLUG = "eng.1";
const SNAPSHOT_COUNT = 5;

const TARGET_FIXTURES = [
  { label: "Arsenal–Ipswich", home: "Arsenal", away: "Ipswich Town" },
  { label: "Man City–Spurs", home: "Manchester City", away: "Tottenham Hotspur" },
  { label: "Chelsea–Newcastle", home: "Chelsea", away: "Newcastle United" },
] as const;

type JsonObject = Record<string, unknown>;

interface QuoteEvidence {
  liveFetchTimestamp: string | null;
  cacheHit: boolean | null;
  driftPercentage: number | null;
  rawQuoteCheck: JsonObject | null;
}

interface FixtureAudit {
  snapshot_id: string;
  snapshot_ordinal: number;
  fixture_id: string | null;
  home: string;
  away: string;
  kickoff_at: string | null;
  stored_quote_timestamp: string | null;
  live_fetch_timestamp: string | null;
  cache_hit: boolean | null;
  drift_percentage: number | null;
  provenance_flag: string;
  stored_market: unknown;
  raw_quote_check: unknown;
}

function objectValue(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function firstString(values: JsonObject[], keys: readonly string[]): string | null {
  for (const value of values) {
    for (const key of keys) {
      const result = stringValue(value[key]);
      if (result !== null) return result;
    }
  }
  return null;
}

function firstBoolean(values: JsonObject[], keys: readonly string[]): boolean | null {
  for (const value of values) {
    for (const key of keys) {
      const result = booleanValue(value[key]);
      if (result !== null) return result;
    }
  }
  return null;
}

function firstNumber(values: JsonObject[], keys: readonly string[]): number | null {
  for (const value of values) {
    for (const key of keys) {
      const result = numberValue(value[key]);
      if (result !== null) return result;
    }
  }
  return null;
}

/**
 * Read only explicitly named historical quote-check evidence. Never infer a
 * provider request time from generatedAt, market.observedAt, or cache fetchedAt.
 */
function quoteEvidence(
  fixture: JsonObject,
  payload: V8SnapshotPayload,
): QuoteEvidence {
  const candidates: JsonObject[] = [fixture];
  const rawChecks: JsonObject[] = [];
  for (const key of ["quoteCheck", "quote_check"] as const) {
    const check = objectValue(fixture[key]);
    if (check) {
      candidates.push(check);
      rawChecks.push(check);
    }
  }

  const payloadObject = payload as unknown as JsonObject;
  const checks = payloadObject.quoteChecks;
  if (Array.isArray(checks)) {
    const fixtureId = stringValue(fixture.fixtureId);
    for (const value of checks) {
      const check = objectValue(value);
      if (check && stringValue(check.fixtureId) === fixtureId) {
        candidates.push(check);
        rawChecks.push(check);
      }
    }
  } else {
    const byFixture = objectValue(checks);
    const fixtureId = stringValue(fixture.fixtureId);
    const check = fixtureId ? objectValue(byFixture?.[fixtureId]) : null;
    if (check) {
      candidates.push(check);
      rawChecks.push(check);
    }
  }

  // These names describe an actual provider request. Do not accept a generic
  // fetchedAt/observedAt field as a substitute for that evidence.
  const liveFetchTimestamp = firstString(candidates, [
    "liveFetchTimestamp",
    "live_fetch_timestamp",
    "providerRequestTimestamp",
    "provider_request_timestamp",
    "providerRequestAt",
    "provider_request_at",
  ]);
  const cacheHit = firstBoolean(candidates, ["cacheHit", "cache_hit"]);
  const explicitPercentage = firstNumber(candidates, [
    "driftPercentage",
    "drift_percentage",
  ]);
  // V8QuoteCheck.drift is a relative fraction; the requested output is percent.
  const relativeDrift = firstNumber(rawChecks, ["drift"]);
  const driftPercentage = explicitPercentage ??
    (relativeDrift === null ? null : relativeDrift * 100);

  return {
    liveFetchTimestamp,
    cacheHit,
    driftPercentage,
    rawQuoteCheck: rawChecks[0] ?? null,
  };
}

function sameTimestamp(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs === rightMs;
  return left === right;
}

function provenanceFlag(
  storedQuoteTimestamp: string | null,
  evidence: QuoteEvidence,
): string {
  const { liveFetchTimestamp, cacheHit, driftPercentage } = evidence;
  if (cacheHit === true) {
    if (!liveFetchTimestamp || sameTimestamp(liveFetchTimestamp, storedQuoteTimestamp)) {
      return "DEGENERATE";
    }
    // Even a distinct cached receipt is reused quote evidence, not a fresh fetch.
    return "DEGENERATE_CACHE_REUSE";
  }
  if (!liveFetchTimestamp || cacheHit === null) {
    return "UNPROVEN_NO_FRESH_FETCH_EVIDENCE";
  }
  if (driftPercentage === null) return "UNPROVEN_NO_DRIFT_EVIDENCE";
  if (driftPercentage === 0) return "SUSPICIOUS_ZERO_DRIFT";
  return "RECORDED_FIELDS_REVIEW_REQUIRED";
}

function parsePayload(value: unknown): V8SnapshotPayload | null {
  const payload = objectValue(value) as unknown as V8SnapshotPayload | null;
  if (!payload || !Array.isArray(payload.rows)) return null;
  return payload;
}

function auditFixture(
  snapshotId: string,
  ordinal: number,
  value: unknown,
  payload: V8SnapshotPayload,
): FixtureAudit {
  const fixture = objectValue(value) ?? {};
  const market = objectValue(fixture.market);
  const storedQuoteTimestamp = stringValue(market?.observedAt);
  const evidence = quoteEvidence(fixture, payload);
  const home = stringValue(objectValue(fixture.home)?.name) ?? "UNKNOWN_HOME";
  const away = stringValue(objectValue(fixture.away)?.name) ?? "UNKNOWN_AWAY";
  return {
    snapshot_id: snapshotId,
    snapshot_ordinal: ordinal,
    fixture_id: stringValue(fixture.fixtureId),
    home,
    away,
    kickoff_at: stringValue(fixture.kickoffAt),
    stored_quote_timestamp: storedQuoteTimestamp,
    live_fetch_timestamp: evidence.liveFetchTimestamp,
    cache_hit: evidence.cacheHit,
    drift_percentage: evidence.driftPercentage,
    provenance_flag: provenanceFlag(storedQuoteTimestamp, evidence),
    stored_market: fixture.market ?? null,
    raw_quote_check: evidence.rawQuoteCheck,
  };
}

function targetAudit(
  fixtures: readonly FixtureAudit[],
  target: (typeof TARGET_FIXTURES)[number],
  snapshotId: string,
  ordinal: number,
): FixtureAudit {
  const match = fixtures.find((fixture) =>
    sameTeam(fixture.home, target.home) && sameTeam(fixture.away, target.away)
  );
  if (match) return match;
  return {
    snapshot_id: snapshotId,
    snapshot_ordinal: ordinal,
    fixture_id: null,
    home: target.home,
    away: target.away,
    kickoff_at: null,
    stored_quote_timestamp: null,
    live_fetch_timestamp: null,
    cache_hit: null,
    drift_percentage: null,
    provenance_flag: "FIXTURE_NOT_FOUND",
    stored_market: null,
    raw_quote_check: null,
  };
}

function auditSnapshot(
  row: typeof v8CausalSnapshots.$inferSelect,
  ordinal: number,
): Record<string, unknown> {
  const snapshotId = String(row.id);
  const payload = parsePayload(row.payload);
  const fixtures = payload
    ? payload.rows.map((fixture) => auditFixture(snapshotId, ordinal, fixture, payload))
    : [];
  const targets = TARGET_FIXTURES.map((target) =>
    targetAudit(fixtures, target, snapshotId, ordinal)
  );
  const allDriftPresent = fixtures.length > 0 &&
    fixtures.every((fixture) => fixture.drift_percentage !== null);
  const zeroDriftAcrossAllFixtures = allDriftPresent &&
    fixtures.every((fixture) => fixture.drift_percentage === 0);
  const hasDegenerate = fixtures.some((fixture) =>
    fixture.provenance_flag.startsWith("DEGENERATE")
  );
  const hasUnproven = fixtures.some((fixture) =>
    fixture.provenance_flag.startsWith("UNPROVEN") || fixture.provenance_flag === "FIXTURE_NOT_FOUND"
  );
  const snapshotFlag = hasDegenerate
    ? "DEGENERATE"
    : zeroDriftAcrossAllFixtures
      ? "SUSPICIOUS_ZERO_DRIFT"
      : hasUnproven || fixtures.length === 0
        ? "UNPROVEN"
        : "REVIEW_REQUIRED";

  return {
    snapshot_ordinal: ordinal,
    snapshot_id: snapshotId,
    snapshot_key: row.snapshotKey,
    season: row.season,
    matchweek: row.matchweek,
    league_slug: row.leagueSlug,
    generated_at: row.generatedAt.toISOString(),
    earliest_kickoff_at: row.earliestKickoffAt.toISOString(),
    cutoff_at: row.cutoffAt.toISOString(),
    created_at: row.createdAt.toISOString(),
    fixture_count: fixtures.length,
    all_ten_zero_drift: fixtures.length === 10 && zeroDriftAcrossAllFixtures,
    zero_drift_across_all_available_fixtures: zeroDriftAcrossAllFixtures,
    snapshot_flag: snapshotFlag,
    target_fixtures: targets,
    fixtures,
    payload_error: payload ? null : "invalid_or_missing_snapshot_rows",
  };
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const secrets = [process.env.DATABASE_URL, process.env.THE_ODDS_API_KEY, process.env.ODDS_API_KEY]
    .filter((value): value is string => Boolean(value?.trim()));
  let safe = message;
  for (const secret of secrets) safe = safe.split(secret).join("[redacted]");
  return safe;
}

function printTable(snapshots: readonly Record<string, unknown>[]): void {
  for (let ordinal = 1; ordinal <= SNAPSHOT_COUNT; ordinal += 1) {
    const snapshot = snapshots.find((candidate) => candidate.snapshot_ordinal === ordinal);
    if (!snapshot) {
      console.log(`\nSnapshot ${ordinal}: NOT FOUND`);
      continue;
    }
    const targets = snapshot.target_fixtures as FixtureAudit[];
    console.log(`\nSnapshot ${snapshot.snapshot_ordinal} (database id ${snapshot.snapshot_id})`);
    console.log(`generated_at=${snapshot.generated_at} flag=${snapshot.snapshot_flag}`);
    console.table(targets.map((fixture) => ({
      fixture: `${fixture.home}–${fixture.away}`,
      snapshot_id: fixture.snapshot_id,
      stored_quote_timestamp: fixture.stored_quote_timestamp ?? "UNAVAILABLE",
      live_fetch_timestamp: fixture.live_fetch_timestamp ?? "UNAVAILABLE",
      cache_hit: fixture.cache_hit ?? "UNAVAILABLE",
      drift_percentage: fixture.drift_percentage === null ? "UNAVAILABLE" : `${fixture.drift_percentage}%`,
      provenance_flag: fixture.provenance_flag,
    })));
  }
}

async function run(): Promise<number> {
  if (!process.env.DATABASE_URL?.trim()) {
    console.error("MW19 audit aborted: DATABASE_URL is required; no in-memory fallback or synthetic data is permitted.");
    return 2;
  }

  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query("BEGIN READ ONLY");
    const auditDb = drizzle(client);
    const snapshotRows = await auditDb.select().from(v8CausalSnapshots)
      .where(and(
        eq(v8CausalSnapshots.season, SEASON),
        eq(v8CausalSnapshots.matchweek, MATCHWEEK),
        eq(v8CausalSnapshots.leagueSlug, LEAGUE_SLUG),
      ))
      .orderBy(asc(v8CausalSnapshots.generatedAt), asc(v8CausalSnapshots.id))
      .limit(SNAPSHOT_COUNT);

    const snapshots = snapshotRows.map((row, index) => auditSnapshot(row, index + 1));
    const missingSnapshotOrdinals = Array.from(
      { length: SNAPSHOT_COUNT },
      (_, index) => index + 1,
    ).filter((ordinal) => !snapshots.some((snapshot) => snapshot.snapshot_ordinal === ordinal));
    let persistentCache: Record<string, unknown>;
    try {
      const cacheRows = await auditDb.select({
        leagueSlug: leagueOddsCache.leagueSlug,
        sportKey: leagueOddsCache.sportKey,
        fetchedAt: leagueOddsCache.fetchedAt,
        expiresAt: leagueOddsCache.expiresAt,
        responseJson: leagueOddsCache.responseJson,
      }).from(leagueOddsCache).where(eq(leagueOddsCache.leagueSlug, LEAGUE_SLUG)).limit(1);
      persistentCache = {
        warning: "Current mutable cache metadata only; not historical Snapshot 1–5 live-fetch evidence.",
        rows: cacheRows.map((row) => ({
          league_slug: row.leagueSlug,
          sport_key: row.sportKey,
          fetched_at: row.fetchedAt.toISOString(),
          expires_at: row.expiresAt.toISOString(),
          response_json_row_count: Array.isArray(row.responseJson) ? row.responseJson.length : null,
        })),
      };
    } catch (error) {
      // A missing/legacy cache table must not erase already-read snapshot rows.
      persistentCache = { warning: "Cache metadata unavailable", error: safeError(error) };
    }

    const report = {
      schema: "mw19-read-only-snapshot-audit-v1",
      audited_at: new Date().toISOString(),
      read_only_transaction: true,
      database_writes: 0,
      filters: { season: SEASON, matchweek: MATCHWEEK, league_slug: LEAGUE_SLUG },
      snapshots,
      missing_snapshot_ordinals: missingSnapshotOrdinals,
      persistent_league_odds_cache: persistentCache,
      conclusion: snapshots.length === 0
        ? "NO_SNAPSHOTS_FOUND"
        : missingSnapshotOrdinals.length > 0
          ? "INCOMPLETE_SNAPSHOT_SET"
          : snapshots.every((snapshot) => snapshot.snapshot_flag === "UNPROVEN")
            ? "UNPROVEN_NO_HISTORICAL_LIVE_FETCH_EVIDENCE"
            : "REVIEW_REQUIRED_SEE_SNAPSHOT_FLAGS",
    };

    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`MW19 read-only audit: ${SEASON}, MW${MATCHWEEK}, ${LEAGUE_SLUG}`);
      console.log(`Snapshots returned: ${snapshots.length} (maximum ${SNAPSHOT_COUNT})`);
      if (snapshots.length === 0) console.log("No matching snapshot rows were found.");
      printTable(snapshots);
      console.log("\nPersistent cache context (not live-fetch evidence):");
      console.log(JSON.stringify(persistentCache, null, 2));
      console.log(`\nConclusion: ${report.conclusion}`);
    }
    return 0;
  } finally {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original audit result/error; rollback is still attempted.
      } finally {
        client.release();
      }
    }
    await pool.end();
  }
}

run().then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  console.error(`MW19 audit failed: ${safeError(error)}`);
  process.exitCode = 2;
});
