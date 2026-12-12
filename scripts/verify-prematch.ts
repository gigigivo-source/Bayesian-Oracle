#!/usr/bin/env tsx
/**
 * ĞIGI GIVØ — live pre-match real-data verification.
 *
 * The proof is intentionally narrower than the UI's broad completeness badge:
 * an upcoming fixture passes when at least one advanced team-stat field (xG,
 * shots, shots on target, or corners) is present for BOTH teams and each value
 * has exact aggregator field-source attribution. This proves real ingestion
 * without requiring every optional field to be populated.
 *
 * Usage (run where RAPIDAPI_KEY is configured; legacy aliases are accepted):
 *   npx tsx scripts/verify-prematch.ts
 *   npx tsx scripts/verify-prematch.ts --json
 *   npx tsx scripts/verify-prematch.ts --home "Arsenal" --away "Chelsea" --date 2026-09-19 --json
 *
 * Exit codes: 0 = advanced-stat proof with per-side source attribution ·
 *             1 = no qualifying advanced-stat proof ·
 *             2 = API-Football key missing/invalid/unreachable ·
 *             3 = invalid manual fixture arguments or no fixture found.
 * The report never contains an API key value.
 */

import dotenv from "dotenv";
dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });

import { StatsAggregator, type StatsFetchResult } from "../src/lib/data/aggregator";
import {
  ADVANCED_PROOF_FIELDS,
  buildAdvancedStatProof,
  redactProofText,
  redactProofUrl,
  type AdvancedStatProof,
} from "../src/lib/data/prematchVerification";
import {
  checkApiFootballKey,
  footballSeason,
} from "../src/lib/data/sources/apiFootball";
import {
  MATCH_STAT_FIELDS,
  nonNullFieldCount,
  type CanonicalMatchStats,
  type StatField,
} from "../src/lib/data/types";

const BASE =
  (process.env.API_FOOTBALL_BASE ?? "").trim() || "https://api-football-v1.p.rapidapi.com/v3";
const LEAGUE_ID = 39; // Premier League

function rapidApiHeaders(key: string): Record<string, string> {
  let host = "api-football-v1.p.rapidapi.com";
  try { host = new URL(BASE).host; } catch { /* retain standard RapidAPI host */ }
  return { "x-rapidapi-key": key, "x-rapidapi-host": host };
}

interface CliArgs {
  home: string | null;
  away: string | null;
  date: string | null;
  json: boolean;
  invalidManualArgs: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { home: null, away: null, date: null, json: false, invalidManualArgs: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[i + 1] ?? "";
    if (!value.trim() || value.startsWith("--")) {
      if (["home", "away", "date"].includes(key)) args.invalidManualArgs = true;
      continue;
    }
    i++;
    switch (key) {
      case "home": args.home = value.trim() || null; break;
      case "away": args.away = value.trim() || null; break;
      case "date": args.date = value.trim() || null; break;
      default: break;
    }
  }
  return args;
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

interface AfFixture {
  id: number;
  date: string;
  statusShort: string;
  home: string;
  away: string;
}

interface VerificationProof {
  schema: "gigi-givo.prematch-verification.v1";
  checkedAt: string;
  status: string;
  passed: boolean;
  exitCode: number;
  key: {
    configured: boolean;
    valid: boolean | null;
    reachable: boolean | null;
    httpStatus: number | null;
    note: string | null;
  };
  fixture: null | {
    home: string;
    away: string;
    kickoff: string;
    leagueSlug: "eng.1";
    season: number;
    apiFootballFixtureId: number | null;
  };
  dataQualityBadge: "Real" | "Mixed" | "Synthetic" | null;
  canonicalFieldCount: { filled: number; required: number } | null;
  advancedStatProof: AdvancedStatProof | null;
  fieldSources: StatsFetchResult["fieldSources"] | null;
  sourceAttempts: Array<{
    source: string;
    status: string;
    reason: string | null;
    detail: string | null;
    fields: number;
    http: Array<{ url: string; status: string; httpStatus: number | null; ms: number }>;
  }>;
  statsSources: string[];
  error?: string;
}

async function nextPremierLeagueFixtures(key: string, season: number): Promise<AfFixture[]> {
  const res = await fetch(`${BASE}/fixtures?league=${LEAGUE_ID}&season=${season}&next=38`, {
    headers: rapidApiHeaders(key),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`/fixtures?next=38 → HTTP ${res.status}`);
  const body = (await res.json()) as {
    response?: Array<{
      fixture: { id: number; date: string; status: { short: string } };
      teams: { home: { name: string }; away: { name: string } };
    }>;
  };
  return (body.response ?? [])
    .map((fixture) => ({
      id: fixture.fixture.id,
      date: fixture.fixture.date,
      statusShort: fixture.fixture.status.short,
      home: fixture.teams.home.name,
      away: fixture.teams.away.name,
    }))
    .filter((fixture) => fixture.statusShort === "NS");
}

/** Same broad completeness badge calculation as the prior verifier. */
function classifyForBadge(stats: CanonicalMatchStats | null): "Real" | "Mixed" | "Synthetic" {
  if (!stats) return "Synthetic";
  const required = MATCH_STAT_FIELDS.length * 2;
  return nonNullFieldCount(stats) >= required ? "Real" : "Mixed";
}

function emptyProof(jsonKey: VerificationProof["key"]): VerificationProof {
  return {
    schema: "gigi-givo.prematch-verification.v1",
    checkedAt: new Date().toISOString(),
    status: "not-run",
    passed: false,
    exitCode: 1,
    key: jsonKey,
    fixture: null,
    dataQualityBadge: null,
    canonicalFieldCount: null,
    advancedStatProof: null,
    fieldSources: null,
    sourceAttempts: [],
    statsSources: [],
  };
}

function configuredSecretValues(): string[] {
  return Object.entries(process.env)
    .filter(([name, value]) => Boolean(value?.trim()) && /(?:key|token|secret|password|credential|endpoint|database|url|base)/i.test(name))
    .map(([, value]) => value!.trim());
}

function safeFieldSources(
  sources: StatsFetchResult["fieldSources"],
  secrets: readonly string[],
): StatsFetchResult["fieldSources"] {
  const cleanSide = (side: StatsFetchResult["fieldSources"]["home"]) => {
    const clean: StatsFetchResult["fieldSources"]["home"] = {};
    for (const [field, source] of Object.entries(side)) {
      if (typeof source !== "string") continue;
      const safe = redactProofText(source, secrets);
      if (safe === source) clean[field as StatField] = safe;
    }
    return clean;
  };
  return { home: cleanSide(sources.home), away: cleanSide(sources.away) };
}

function safeSourceLabel(value: string, secrets: readonly string[]): string | null {
  const safe = redactProofText(value, secrets);
  return safe === value ? safe : null;
}

function emit(proof: VerificationProof, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(proof, null, 2));
    return;
  }

  console.log("═".repeat(72));
  console.log("GIGI GIVO — pre-match real-data verification");
  console.log("═".repeat(72));
  console.log(`Status: ${proof.status} · pass=${proof.passed}`);
  const keyState = !proof.key.configured
    ? "missing"
    : proof.key.valid === true
      ? "valid"
      : proof.key.valid === false
        ? "invalid"
        : "unverified";
  console.log(`API-Football key: ${keyState}${proof.key.note ? ` — ${proof.key.note}` : ""}`);
  if (proof.fixture) {
    console.log(`Fixture: ${proof.fixture.home} vs ${proof.fixture.away}`);
    console.log(`  kickoff: ${proof.fixture.kickoff} · season ${proof.fixture.season} · API-Football ID ${proof.fixture.apiFootballFixtureId ?? "manual/unresolved"}`);
  }
  if (proof.error) console.log(`Error: ${proof.error}`);

  if (proof.sourceAttempts.length) {
    console.log("\nSource attempts:");
    for (const attempt of proof.sourceAttempts) {
      console.log(`  ${attempt.source}: ${attempt.status}${attempt.reason ? ` (${attempt.reason})` : ""} · fields=${attempt.fields}`);
      for (const call of attempt.http) {
        console.log(`    [${call.status}${call.httpStatus !== null ? ` ${call.httpStatus}` : ""}] ${call.url} (${call.ms}ms)`);
      }
    }
  }
  if (proof.advancedStatProof) {
    console.log(`\nAdvanced-stat proof: ${proof.advancedStatProof.passed ? "PASS" : "FAIL"}`);
    if (proof.advancedStatProof.field && proof.advancedStatProof.home && proof.advancedStatProof.away) {
      console.log(`  ${proof.advancedStatProof.field}: home=${proof.advancedStatProof.home.value} (${proof.advancedStatProof.home.source}) · away=${proof.advancedStatProof.away.value} (${proof.advancedStatProof.away.source})`);
    } else {
      console.log(`  Required: ${ADVANCED_PROOF_FIELDS.join(", ")} with both-side values and sources.`);
    }
  }
  if (proof.dataQualityBadge) {
    console.log(`\nBroad data-quality badge: ${proof.dataQualityBadge}`);
    if (proof.canonicalFieldCount) {
      console.log(`  canonical fields ${proof.canonicalFieldCount.filled}/${proof.canonicalFieldCount.required}`);
    }
  }
  console.log("\nJSON proof:");
  console.log(JSON.stringify(proof, null, 2));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv);
  const secrets = configuredSecretValues();
  const log = (message: string) =>
    (args.json ? console.error : console.log)(redactProofText(message, secrets));
  const key = process.env.RAPIDAPI_KEY?.trim() || process.env.API_FOOTBALL_KEY?.trim() || process.env.FOOTBALL_API_KEY?.trim() || "";
  const proof = emptyProof({ configured: Boolean(key), valid: null, reachable: null, httpStatus: null, note: null });
  const manualFields = [args.home, args.away, args.date].filter(Boolean).length;
  const manual = manualFields === 3;

  if (args.invalidManualArgs || (manualFields !== 0 && !manual)) {
    proof.status = "incomplete-fixture-arguments";
    proof.exitCode = 3;
    proof.error = "Pass all three manual fixture arguments: --home, --away and --date.";
    emit(proof, args.json);
    return proof.exitCode;
  }
  if (manual && !isValidDate(args.date!)) {
    proof.status = "invalid-fixture-date";
    proof.exitCode = 3;
    proof.error = "--date must be a valid calendar date in YYYY-MM-DD format.";
    emit(proof, args.json);
    return proof.exitCode;
  }

  if (!key) {
    proof.status = "key-missing";
    proof.exitCode = 2;
    proof.key.note = "Set RAPIDAPI_KEY in .env.local; legacy API_FOOTBALL_KEY and FOOTBALL_API_KEY aliases are also recognized.";
    emit(proof, args.json);
    return proof.exitCode;
  }

  let keyReport: Awaited<ReturnType<typeof checkApiFootballKey>>;
  try {
    keyReport = await checkApiFootballKey({ log });
  } catch (error) {
    proof.status = "key-check-error";
    proof.exitCode = 2;
    proof.key.valid = null;
    proof.key.reachable = null;
    proof.key.httpStatus = null;
    proof.key.note = redactProofText(error instanceof Error ? error.message : String(error), secrets);
    emit(proof, args.json);
    return proof.exitCode;
  }
  proof.key.valid = keyReport.valid;
  proof.key.reachable = keyReport.reachable;
  proof.key.httpStatus = keyReport.httpStatus;
  proof.key.note = keyReport.note ? redactProofText(keyReport.note, secrets) : null;
  if (keyReport.valid !== true) {
    proof.status = keyReport.valid === false ? "key-invalid" : "key-check-unreachable";
    proof.exitCode = 2;
    emit(proof, args.json);
    return proof.exitCode;
  }

  let fixture: AfFixture | null = null;
  try {
    if (manual) {
      fixture = {
        id: 0,
        date: `${args.date}T15:00:00Z`,
        statusShort: "NS",
        home: args.home!,
        away: args.away!,
      };
    } else {
      const season = footballSeason(new Date().toISOString());
      fixture = (await nextPremierLeagueFixtures(key, season))[0] ?? null;
    }
  } catch (error) {
    proof.status = "fixture-fetch-error";
    proof.exitCode = 3;
    proof.error = redactProofText(error instanceof Error ? error.message : String(error), secrets);
    emit(proof, args.json);
    return proof.exitCode;
  }

  if (!fixture) {
    proof.status = "no-upcoming-fixture";
    proof.exitCode = 3;
    proof.error = "No upcoming Premier League fixture found; pass --home, --away and --date explicitly.";
    emit(proof, args.json);
    return proof.exitCode;
  }

  const season = footballSeason(fixture.date);
  proof.fixture = {
    home: redactProofText(fixture.home, secrets),
    away: redactProofText(fixture.away, secrets),
    kickoff: redactProofText(fixture.date, secrets),
    leagueSlug: "eng.1",
    season,
    apiFootballFixtureId: fixture.id || null,
  };

  const query = {
    leagueSlug: "eng.1",
    eventId: fixture.id ? `apif:${fixture.id}` : `verify:${fixture.home}-vs-${fixture.away}`,
    homeTeam: fixture.home,
    awayTeam: fixture.away,
    date: fixture.date,
    state: "pre" as const,
  };

  let stats: CanonicalMatchStats | null = null;
  let fieldSources: StatsFetchResult["fieldSources"] = { home: {}, away: {} };
  let attempts: StatsFetchResult["attempts"] = [];
  try {
    const aggregator = new StatsAggregator({ log });
    const result = await aggregator.fetchWithTrace(query, { force: true });
    stats = result.stats;
    fieldSources = result.fieldSources;
    attempts = result.attempts;
  } catch (error) {
    proof.status = "aggregator-error";
    proof.exitCode = 1;
    proof.error = redactProofText(error instanceof Error ? error.message : String(error), secrets);
    emit(proof, args.json);
    return proof.exitCode;
  }

  const safeSources = safeFieldSources(fieldSources, secrets);
  const advanced = buildAdvancedStatProof(stats, safeSources);
  const quality = classifyForBadge(stats);
  const filled = stats ? nonNullFieldCount(stats) : 0;
  const required = MATCH_STAT_FIELDS.length * 2;
  proof.dataQualityBadge = quality;
  proof.canonicalFieldCount = { filled, required };
  proof.advancedStatProof = advanced;
  proof.fieldSources = safeSources;
  proof.sourceAttempts = attempts.map((attempt) => ({
    source: redactProofText(attempt.source, secrets),
    status: attempt.status,
    reason: attempt.reason ? redactProofText(attempt.reason, secrets) : null,
    detail: attempt.detail ? redactProofText(attempt.detail, secrets) : null,
    fields: attempt.fields,
    http: (attempt.http ?? []).map((call) => ({
      url: redactProofText(redactProofUrl(call.url), secrets),
      status: call.status,
      httpStatus: call.httpStatus,
      ms: call.ms,
    })),
  }));
  proof.statsSources = (stats?.metadata.sources ?? [])
    .map((source) => safeSourceLabel(source, secrets))
    .filter((source): source is string => source !== null);
  proof.passed = advanced.passed;
  proof.exitCode = advanced.passed ? 0 : 1;
  proof.status = advanced.passed ? "advanced-stat-proof-passed" : "advanced-stat-proof-missing";

  emit(proof, args.json);
  return proof.exitCode;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error("verify-prematch crashed:", redactProofText(detail, configuredSecretValues()));
    process.exitCode = 1;
    if (process.argv.includes("--json")) {
      const key = process.env.RAPIDAPI_KEY?.trim() || process.env.API_FOOTBALL_KEY?.trim() || process.env.FOOTBALL_API_KEY?.trim() || "";
      const proof = emptyProof({ configured: Boolean(key), valid: null, reachable: null, httpStatus: null, note: null });
      proof.status = "unexpected-error";
      proof.exitCode = 1;
      proof.error = "Unexpected verifier error; see stderr for diagnostics.";
      console.log(JSON.stringify(proof, null, 2));
    }
  });
