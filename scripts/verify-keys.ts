#!/usr/bin/env tsx
/**
 * ĞIGI GIVØ — API key & data-layer verification.
 *
 *   npm run verify:keys
 *   npm run verify:keys -- --base http://localhost:3000
 *   npm run verify:keys -- --json          # machine-readable output
 *
 * WHY THIS EXISTS
 * ---------------
 * The question "are the keys working?" cannot be answered with HTTP status
 * codes. Three different failures all return 200:
 *
 *   - a dead upstream          → `[]` with status 200
 *   - a rate limit             → `[]` with status 200
 *   - a valid key with no rows → `[]` with status 200
 *
 * So every check below inspects the PAYLOAD: does it contain real team names,
 * real odds, real scores, real crest URLs? A response that is empty is graded
 * ⚠️ or ❌ regardless of its status code, and the harness says which of the
 * three causes it thinks applied.
 *
 * It reads `.env.local` / `.env` from the repo root so it sees the same keys
 * the app does, and prints only whether a key is present — never its value.
 */

import { config as loadEnv } from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

// `.env.local` first (Next.js precedence), then `.env`. Both are loaded so the
// harness matches whatever the running server was started with.
for (const file of [".env.local", ".env"]) {
  const path = resolve(process.cwd(), file);
  if (existsSync(path)) loadEnv({ path, override: false });
}

// ─── Types ────────────────────────────────────────────────────────────────────

type Grade = "✅" | "⚠️" | "❌";

interface Check {
  name: string;
  url: string;
  keys: string[];
  grade: Grade;
  /** One line, plain language. This is what the user reads. */
  verdict: string;
  /** Status + the concrete evidence found in the payload. */
  evidence: string[];
  /** What to check in .env.local when this fails. */
  hint?: string;
}

// ─── Small helpers ────────────────────────────────────────────────────────────

const baseArgIndex = process.argv.indexOf("--base");
const BASE =
  baseArgIndex !== -1 && process.argv[baseArgIndex + 1]
    ? process.argv[baseArgIndex + 1].replace(/\/$/, "")
    : process.env.VERIFY_BASE ?? "http://localhost:3000";

const AS_JSON = process.argv.includes("--json");

function envValue(name: string): string {
  if (name === "ODDS_API_KEY" || name === "THE_ODDS_API_KEY") {
    return process.env.THE_ODDS_API_KEY?.trim() || process.env.ODDS_API_KEY?.trim() || "";
  }
  return (process.env[name] ?? "").trim();
}

/** True when the env var is set to something non-empty and not a placeholder. */
function keyPresent(name: string): boolean {
  const value = envValue(name);
  // The .env.example placeholders would otherwise look like real keys.
  if (!value || /your_.*_here|^x+$|^changeme$/i.test(value)) return false;
  return true;
}

/** "your_api_football_key_here" is present-but-invalid; report it distinctly. */
function keyLooksPlaceholder(name: string): boolean {
  const value = envValue(name);
  return value !== "" && /your_.*_here|^changeme$/i.test(value);
}

interface FetchResult {
  status: number;
  ms: number;
  body: unknown;
  text: string;
  error?: string;
}

async function get(path: string, timeoutMs = 90_000): Promise<FetchResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, {
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, ms: Date.now() - started, body, text };
  } catch (err) {
    return {
      status: 0,
      ms: Date.now() - started,
      body: null,
      text: "",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Pull a nested value by dotted path. */
function at(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

/** A plausible team name: 2+ chars, at least one letter, not a placeholder. */
function looksLikeTeam(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (s.length < 2 || s.length > 60) return false;
  if (!/[A-Za-zÀ-ÿ]/.test(s)) return false;
  return !/^(tbd|unknown|team\s*\d|home team|away team|n\/a|-+)$/i.test(s);
}

function looksLikeUrl(v: unknown): boolean {
  if (typeof v !== "string") return false;
  // Extension form: https://…/crest.png, …/logo.svg?x=1
  if (/^https?:\/\/\S+\.(png|svg|jpg|jpeg|webp|gif)(\?\S*)?$/i.test(v)) return true;
  // Path form: TheSportsDB serves crests at
  //   https://r2.thesportsdb.com/images/media/team/crest/arsenal/W/football/
  // which has no filename at all. Rejecting that form made this check report
  // "0 of 168" on a feed where every single crest was present.
  return /^https?:\/\/[^\s]+\/(crest|badge|logo|team|images?)\//i.test(v);
}

function looksLikeOdds(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v > 1 && v < 1000;
}

/** The reason a 200-with-empty-body happened, as best we can infer it. */
function emptyReason(r: FetchResult, keys: string[]): string {
  if (r.status === 0) return `no response — ${r.error ?? "connection failed"}`;
  if (r.status === 401 || r.status === 403) return `HTTP ${r.status} — key rejected`;
  if (r.status === 429) return "HTTP 429 — rate limited";
  if (r.status >= 500) return `HTTP ${r.status} — upstream failed`;
  const err = asRecord(r.body)?.error;
  if (typeof err === "string") return `API returned an error: "${err}"`;
  const msg = asRecord(r.body)?.message;
  if (typeof msg === "string") return `API says: "${msg}"`;
  const missing = keys.filter((k) => !keyPresent(k));
  if (missing.length > 0) return `no ${missing.join(" / ")} configured in .env.local`;
  if (keys.some(keyLooksPlaceholder)) return "key is still the .env.example placeholder";
  return "endpoint answered but returned nothing — likely upstream empty or blocked";
}

// ─── Environment summary ──────────────────────────────────────────────────────

const KEY_NAMES = [
  "DATABASE_URL",
  "RAPIDAPI_KEY",
  "API_FOOTBALL_KEY",
  "FOOTBALL_API_KEY",
  "FOOTBALL_DATA_KEY",
  "BZOOIRO_KEY",
  "THESPORTSDB_KEY",
  "THE_ODDS_API_KEY",
  "HIGHLIGHTLY_KEY",
] as const;

function envSummary(): Array<{ key: string; state: string }> {
  return KEY_NAMES.map((k) => {
    const value = envValue(k);
    if (keyPresent(k)) return { key: k, state: `set (${value.length} chars)` };
    if (keyLooksPlaceholder(k)) return { key: k, state: "PLACEHOLDER from .env.example" };
    return { key: k, state: "not set" };
  });
}

// ─── The checks ───────────────────────────────────────────────────────────────

const checks: Check[] = [];
function record(c: Check) {
  checks.push(c);
  if (!AS_JSON) {
    process.stdout.write(`\n${c.grade}  ${c.name}\n`);
    process.stdout.write(`    ${c.verdict}\n`);
    for (const e of c.evidence) process.stdout.write(`      · ${e}\n`);
    if (c.hint) process.stdout.write(`    ↳ ${c.hint}\n`);
  }
}

/** /api/live — API-Football / ESPN live scoreboard. */
async function checkLive() {
  const r = await get("/api/live");
  const live = asArray(at(r.body, "live"));
  const count = at(r.body, "liveCount");

  const sample = live.find((f) => {
    const rec = asRecord(f);
    return rec && looksLikeTeam(at(rec, "home.name")) && looksLikeTeam(at(rec, "away.name"));
  });
  const names = sample ? `${at(sample, "home.name")} v ${at(sample, "away.name")}` : null;
  const scores = sample ? asArray([at(sample, "home.score"), at(sample, "away.score")]) : [];

  if (r.status !== 200) {
    record({
      name: "/api/live",
      url: `${BASE}/api/live`,
      keys: ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
      grade: "❌",
      verdict: `Failed — ${emptyReason(r, ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"])}`,
      evidence: [`HTTP ${r.status} in ${r.ms}ms`, r.text.slice(0, 200)],
      hint: "Verify RAPIDAPI_KEY is not expired/rate-limited in the RapidAPI dashboard",
    });
    return;
  }
  if (names) {
    record({
      name: "/api/live",
      url: `${BASE}/api/live`,
      keys: ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
      grade: "✅",
      verdict: `Real data — ${live.length} live fixture(s)`,
      evidence: [`HTTP 200 in ${r.ms}ms`, `sample: ${names}`, `scores: ${scores.join("-") || "in play"}`],
    });
    return;
  }
  record({
    name: "/api/live",
    url: `${BASE}/api/live`,
    keys: ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
    grade: "⚠️",
    verdict:
      live.length === 0
        ? `Reachable but zero live fixtures — ${emptyReason(r, ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"])}`
        : "Fixtures returned without recognisable team names",
    evidence: [`HTTP 200 in ${r.ms}ms`, `liveCount: ${String(count)}`],
    hint:
      "Zero live matches is normal outside kick-off windows. Re-run during a match window to confirm the key works.",
  });
}

/** /api/standings — Football-Data.org league table. */
async function checkStandings() {
  const league = "eng.1";
  const r = await get(`/api/standings?league=${league}`);
  const entries = asArray(at(r.body, "entries"));
  const source = at(r.body, "source");
  const message = at(r.body, "message");

  // The route serves one shape (rank/team/points) whatever the source. A table
  // that arrives in the football-data.org native shape (team.name/position)
  // means the adapter was bypassed and the UI would render blank rows — that is
  // exactly the "20 entries, empty table" symptom this check exists to catch.
  const badShape = entries.filter((e) => at(e, "team") !== undefined && typeof at(e, "team") !== "string");
  const valid = entries.filter((e) => typeof at(e, "team") === "string" && looksLikeTeam(at(e, "team")));

  if (valid.length > 0) {
    const first = asRecord(valid[0]);
    record({
      name: `/api/standings?league=${league}`,
      url: `${BASE}/api/standings?league=${league}`,
      keys: ["FOOTBALL_DATA_KEY"],
      grade: "✅",
      verdict: `Real table — ${valid.length} teams${typeof source === "string" ? ` (${source})` : ""}`,
      evidence: [
        `HTTP 200 in ${r.ms}ms`,
        `#1 ${String(at(first, "rank"))}. ${String(at(first, "team"))} — ${String(at(first, "points"))} pts, ${String(at(first, "played"))} played`,
        at(first, "teamLogo") ? "crest: present" : "crest: missing",
      ],
    });
    return;
  }
  record({
    name: `/api/standings?league=${league}`,
    url: `${BASE}/api/standings?league=${league}`,
    keys: ["FOOTBALL_DATA_KEY"],
    grade: "❌",
    verdict:
      badShape.length > 0
        ? `SHAPE BUG — ${badShape.length} rows arrived but the UI cannot render them (team is an object, not a name)`
        : `Empty table — ${emptyReason(r, ["FOOTBALL_DATA_KEY"])}`,
    evidence: [
      `HTTP ${r.status} in ${r.ms}ms`,
      `entries: ${entries.length}`,
      typeof message === "string" ? `API says: "${message}"` : "",
    ].filter(Boolean),
    hint: "Check FOOTBALL_DATA_KEY at https://www.football-data.org/client/register — the free tier allows 10 requests/minute.",
  });
}

/** /api/accumulator — engine picks + bookmaker odds. */
async function checkAccumulator() {
  const r = await get("/api/accumulator");
  const accas = asArray(at(r.body, "accumulators"));
  const analysed = at(r.body, "totalMatchesAnalysed") ?? at(r.body, "matchesAnalysed");
  const message = at(r.body, "message");

  const withPicks = accas.filter((a) => asArray(at(a, "picks")).length >= 2);
  if (withPicks.length > 0) {
    const first = asRecord(withPicks[0]);
    const pick = asRecord(asArray(at(first, "picks"))[0]);
    record({
      name: "/api/accumulator",
      url: `${BASE}/api/accumulator`,
      keys: ["THE_ODDS_API_KEY", "BZOOIRO_KEY"],
      grade: "✅",
      verdict: `Real accumulators — ${withPicks.length} slip(s) built`,
      evidence: [
        `HTTP 200 in ${r.ms}ms`,
        `first slip: "${String(at(first, "name"))}" · ${String(at(first, "legs"))} legs · odds ${String(at(first, "combinedOdds"))}`,
        `leg: ${String(at(pick, "homeTeam"))} v ${String(at(pick, "awayTeam"))} — ${String(at(pick, "marketName"))}`,
      ],
    });
    return;
  }
  record({
    name: "/api/accumulator",
    url: `${BASE}/api/accumulator`,
    keys: ["THE_ODDS_API_KEY", "BZOOIRO_KEY"],
    grade: "⚠️",
    verdict: `No accumulators — ${emptyReason(r, [])}`,
    evidence: [
      `HTTP ${r.status} in ${r.ms}ms`,
      `accumulators: 0 · matchesAnalysed: ${analysed === undefined || analysed === null ? "not reported (route returned before the engine ran)" : String(analysed)}`,
      typeof message === "string" ? `API says: "${message}"` : "",
    ].filter(Boolean),
    hint:
      "The builder needs ≥2 fixtures with a price above its hit-rate floor. If matchesAnalysed is 0, fixtures are not arriving; if it is >0, the odds/hit-rate filter rejected everything.",
  });
}

/** /api/arbitrage — must be real prices only, never synthetic (see PR #240). */
async function checkArbitrage() {
  const r = await get("/api/arbitrage?probe=verify", 250_000);
  const arbs = asArray(at(r.body, "qualifyingArbitrages"));
  const priced = at(r.body, "matchesPriced");
  const fetched = at(r.body, "matchesFetched");
  const message = at(r.body, "message");

  const synthetic = arbs.filter((a) => String(at(a, "dataQuality")).toLowerCase() === "synthetic");
  if (synthetic.length > 0) {
    record({
      name: "/api/arbitrage",
      url: `${BASE}/api/arbitrage`,
      keys: ["THE_ODDS_API_KEY"],
      grade: "❌",
      verdict: "REGRESSION — synthetic arbitrage has returned. These are not real bets.",
      evidence: [`${synthetic.length} of ${arbs.length} entries are Synthetic`],
      hint: "This is the PR #240 defect. Do not act on these numbers.",
    });
    return;
  }

  const sameMatchOk = arbs.every((a) => {
    const ids = asArray(at(a, "matches")).map((m) => String(at(m, "fixtureId")));
    return new Set(ids).size === 1;
  });

  // A partial scan is NOT "no arbitrage" — it means the fixture feed did not
  // answer. Conflating the two is what made a 20s cold cache look like a
  // healthy empty board. Report it as a hard failure with the timing.
  if (at(r.body, "partial") === true) {
    record({
      name: "/api/arbitrage",
      url: `${BASE}/api/arbitrage`,
      keys: ["ARBITRAGE_FEED_TIMEOUT_MS / fixture feed"],
      grade: "❌",
      verdict: `PARTIAL scan — the fixture feed did not answer (${r.ms}ms)`,
      evidence: [
        `HTTP ${r.status} in ${r.ms}ms`,
        `matchesFetched: ${String(fetched)} · matchesPriced: ${String(priced)}`,
        typeof message === "string" ? `API says: "${message}"` : "",
        "The timeout is 90s (ARBITRAGE_FEED_TIMEOUT_MS). Reaching it means the fixture feed itself is stuck.",
      ].filter(Boolean),
      hint:
        "Warm /api/fixtures?days=7&stats=0 first. If that is also slow, the bottleneck is the feed, not arbitrage.",
    });
    return;
  }

  if (priced === 0) {
    record({
      name: "/api/arbitrage",
      url: `${BASE}/api/arbitrage`,
      keys: ["THE_ODDS_API_KEY"],
      grade: "⚠️",
      verdict: "No fixture carried a complete real bookmaker 1X2 market",
      evidence: [
        `HTTP ${r.status} in ${r.ms}ms (${at(r.body, "partial") === true ? "PARTIAL" : "complete scan"})`,
        `matchesFetched: ${String(fetched)} · matchesPriced: 0`,
        typeof message === "string" ? `API says: "${message}"` : "",
      ].filter(Boolean),
      hint:
        "Needs THE_ODDS_API_KEY (or ODDS_API_KEY) with supported 1X2 bookmaker coverage. API-Football is not an odds source for this route, and arbitrage deliberately refuses consensus/model prices.",
    });
    return;
  }

  record({
    name: "/api/arbitrage",
    url: `${BASE}/api/arbitrage`,
    keys: ["THE_ODDS_API_KEY"],
    grade: arbs.length > 0 ? "✅" : "⚠️",
    verdict:
      arbs.length > 0
        ? `Real arbitrage — ${arbs.length} opportunity(ies) across ${String(priced)} priced fixture(s)`
        : `Scanned ${String(priced)} priced fixture(s) — no arbitrage existed (normal)`,
    evidence: [
      `HTTP ${r.status} in ${r.ms}ms`,
      `${String(fetched)} fixtures fetched · ${String(priced)} priced from real books`,
      `same-match invariant: ${sameMatchOk ? "held" : "VIOLATED"}`,
      ...(arbs.length > 0
        ? [
            `best: ${String(at(asRecord(arbs[0]), "profitMarginPct"))}% · strategy ${String(at(asRecord(arbs[0]), "strategy"))}`,
          ]
        : []),
    ],
  });
}

/** /api/value-bets — must be empty unless real bookmaker odds exist. */
async function checkValueBets() {
  const r = await get("/api/value-bets");
  const rec = asRecord(r.body);
  const err = rec?.error;

  if (r.status >= 500 || typeof err === "string") {
    record({
      name: "/api/value-bets",
      url: `${BASE}/api/value-bets`,
      keys: ["DATABASE_URL", "THE_ODDS_API_KEY"],
      grade: "❌",
      verdict: `Failed — ${String(err ?? `HTTP ${r.status}`)}`,
      evidence: [`HTTP ${r.status} in ${r.ms}ms`],
      hint:
        r.status === 500
          ? 'A 500 "Failed" here is usually the DATABASE_URL layer, not the odds key. Check /api/health first.'
          : "Verify THE_ODDS_API_KEY (or ODDS_API_KEY).",
    });
    return;
  }

  const syntheticProvider = JSON.stringify(r.body ?? "").includes("Fair Market Model");
  if (syntheticProvider) {
    record({
      name: "/api/value-bets",
      url: `${BASE}/api/value-bets`,
      keys: ["THE_ODDS_API_KEY"],
      grade: "❌",
      verdict: 'REGRESSION — "Fair Market Model" is back. Those are model prices, not a market.',
      evidence: ["synthetic provider string found in the payload"],
      hint: "This is the PR #240 defect returning.",
    });
    return;
  }

  const list = asArray(rec?.valueBets ?? rec?.bets ?? rec?.results ?? rec);
  record({
    name: "/api/value-bets",
    url: `${BASE}/api/value-bets`,
    keys: ["THE_ODDS_API_KEY", "DATABASE_URL"],
    grade: list.length > 0 ? "✅" : "⚠️",
    verdict:
      list.length > 0
        ? `Real value bets — ${list.length} found`
        : "Reachable, no value bets — requires real bookmaker prices to differ from the model",
    evidence: [
      `HTTP ${r.status} in ${r.ms}ms`,
      `entries: ${list.length}`,
      "no synthetic provider present",
    ],
    hint: list.length === 0 ? "Empty is the honest result without a real odds feed. Verify THE_ODDS_API_KEY (or ODDS_API_KEY)." : undefined,
  });
}

/** Team crests — TheSportsDB. */
async function checkLogos() {
  const r = await get("/api/fixtures?days=7&stats=0", 180_000);
  const upcoming = asArray(at(r.body, "upcoming"));
  let withLogo = 0;
  let sample: string | null = null;
  for (const f of upcoming) {
    for (const side of ["home", "away"]) {
      const logo = at(f, `${side}.logo`);
      if (looksLikeUrl(logo)) {
        withLogo++;
        if (!sample) sample = String(logo);
      }
    }
  }

  if (withLogo > 0) {
    record({
      name: "Team crests",
      url: `${BASE}/api/fixtures?days=7`,
      keys: ["THESPORTSDB_KEY / API_FOOTBALL_KEY"],
      grade: "✅",
      verdict: `Real crest URLs — ${withLogo} of ${upcoming.length * 2} team slots`,
      evidence: [
        `HTTP 200 in ${r.ms}ms`,
        `sample: ${sample}`,
        // Crests no longer cost a request per team; flag if that regresses.
        `${Math.round((withLogo / (upcoming.length * 2)) * 100)}% coverage`,
      ],
    });
    return;
  }
  record({
    name: "Team crests",
    url: `${BASE}/api/fixtures?days=7`,
    keys: ["THESPORTSDB_KEY / API_FOOTBALL_KEY"],
    grade: "⚠️",
    verdict:
      upcoming.length === 0
        ? `No fixtures to attach crests to — ${emptyReason(r, [])}`
        : `Fixtures returned but 0 of ${upcoming.length * 2} team slots had a crest URL`,
    evidence: [`HTTP ${r.status} in ${r.ms}ms`, `upcoming: ${upcoming.length}`],
    hint:
      "Crests resolve from an identity map first (no requests), then API-Football per league, then TheSportsDB. Zero crests means the resolver itself is failing, not a rate limit.",
  });
}

/** Database — the Neon connection. */
async function checkDatabase() {
  const health = await get("/api/health", 30_000);
  const ok = at(health.body, "ok") === true;
  if (!ok) {
    record({
      name: "Database (Neon)",
      url: `${BASE}/api/health`,
      keys: ["DATABASE_URL"],
      grade: "❌",
      verdict: `Database not reachable — ${keyPresent("DATABASE_URL") ? "DATABASE_URL is set but the query failed" : "no DATABASE_URL in .env.local"}`,
      evidence: [`HTTP ${health.status} in ${health.ms}ms`, health.text.slice(0, 160)],
      hint:
        "Run `npm run db:push` (see docs/DATABASE_SETUP_TERMUX.md §6) — a reachable Neon database with no tables fails the same way.",
    });
    return;
  }

  // A read alone proves little: an empty table reads fine. This is a real
  // round-trip through the ORM.
  const slips = await get("/api/slips", 30_000);
  const slipsOk = slips.status === 200 && Array.isArray(at(slips.body, "slips"));
  const perf = await get("/api/performance", 60_000);
  const perfOk = perf.status === 200 && asRecord(perf.body) !== null;

  const grade: Grade = slipsOk && perfOk ? "✅" : "⚠️";
  record({
    name: "Database (Neon)",
    url: `${BASE}/api/health · /api/slips · /api/performance`,
    keys: ["DATABASE_URL"],
    grade,
    verdict:
      grade === "✅"
        ? "Reads succeeding — health ok, slips query ran, performance aggregated"
        : "Health ok but a data route failed",
    evidence: [
      `health: ${ok ? "ok" : "fail"}`,
      `/api/slips: HTTP ${slips.status} · ${asArray(at(slips.body, "slips")).length} slip(s)`,
      `/api/performance: HTTP ${perf.status} · totalMatches ${String(at(perf.body, "totalMatches"))}`,
    ],
    hint:
      grade === "⚠️"
        ? "If slips 500s with 'Database request failed', the tables may not exist — run `npm run db:push`."
        : undefined,
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!AS_JSON) {
    console.log("ĞIGI GIVØ — API key & data-layer verification");
    console.log(`target: ${BASE}`);
    console.log("\nEnvironment (values are never printed):");
    for (const { key, state } of envSummary()) {
      console.log(`  ${state.startsWith("set") ? "✅" : state.startsWith("PLACEHOLDER") ? "⚠️ " : "· "} ${key.padEnd(20)} ${state}`);
    }
    console.log("\nChecking endpoints… (this can take a few minutes on a cold cache)");
  }

  // Sequential on purpose: several routes share caches and network budget, and
  // running them in parallel would make a rate limit look like a key failure.
  await checkDatabase();
  await checkLive();
  await checkStandings();
  await checkAccumulator();
  await checkArbitrage();
  await checkValueBets();
  await checkLogos();

  const working = checks.filter((c) => c.grade === "✅");
  const partial = checks.filter((c) => c.grade === "⚠️");
  const failing = checks.filter((c) => c.grade === "❌");

  if (AS_JSON) {
    console.log(JSON.stringify({ base: BASE, env: envSummary(), checks, summary: { working: working.length, partial: partial.length, failing: failing.length } }, null, 2));
  } else {
    console.log("\n" + "─".repeat(66));
    console.log(`✅ Working ${working.length}   ⚠️  Partial ${partial.length}   ❌ Failing ${failing.length}`);
    if (failing.length > 0) {
      console.log("\nFailing — check these keys:");
      for (const c of failing) console.log(`  · ${c.name} → ${c.keys.join(", ")}`);
    }
    if (partial.length > 0) {
      console.log("\nPartial — reachable but no usable data:");
      for (const c of partial) console.log(`  · ${c.name}`);
    }
    console.log("\nReminder: a 200 with an empty array is NOT a pass. Only ✅ means real data.");
  }

  // Non-zero exit when anything is failing, so this can gate CI or a script.
  process.exitCode = failing.length > 0 ? 1 : 0;
}

void main();
