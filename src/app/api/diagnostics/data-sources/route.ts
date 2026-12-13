// ĞIGI GIVØ — Per-source data health diagnostics.
//
//   GET /api/diagnostics/data-sources
//   GET /api/diagnostics/data-sources?timeout=3000
//
// Reports EVERY stats source's status:
//   · reachable    — a live probe answered (any HTTP status proves the host
//                    responded; only network-error/timeout mean blocked)
//   · key valid    — env var present; API-Football is additionally verified
//                    live against /status (checkApiFootballKey)
//   · last success — last time the aggregator merged real fields from it
//                    (and how many), plus last failure reason + http status
//   · diagnostics.perSourceFailures — the per-source outcomes from the most
//                    recent Universal Ask run
//
// Read-only: performs lightweight GET probes and reads orchestration state. It
// never writes, caches, or mutates provider results.

import { oracleStatsDiagnostics } from "@/lib/data/oracleStatsService";
import { getOracleSourceCatalog } from "@/lib/data/oracleSourceCatalog";
import { checkApiFootballKey } from "@/lib/data/sources/apiFootball";
import { fetchWithTimeout } from "@/lib/data/http";
import type { StatSourceName } from "@/lib/data/types";

export const dynamic = "force-dynamic";

interface SourceProbe {
  /** Host as it must appear in a network allowlist. */
  host?: string;
  /** Lightweight probe URL (any answer proves reachability). */
  url?: string;
  /** Env vars gating this source (informational — the handler may have a default). */
  keyEnv?: string[];
  note?: string;
}

const PROBES: Record<StatSourceName, SourceProbe> = {
  "SportScore": {
    host: "sportscore.com",
    url: "https://sportscore.com/api/v1/sports",
  },
  "API-Football": {
    host: "api-football-v1.p.rapidapi.com",
    url: "https://api-football-v1.p.rapidapi.com/v3/status",
    keyEnv: ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
  },
  "Bzzoiro": {
    host: "sports.bzzoiro.com",
    url: "https://sports.bzzoiro.com/api/v2/events/?limit=1",
    keyEnv: ["BZOOIRO_KEY"],
    note: "post-match xG/xGA and optional consensus odds; key presence is reported, while coverage/quota depends on the account",
  },
  "Football-Data.org": {
    host: "api.football-data.org",
    url: "https://api.football-data.org/v4/competitions",
    keyEnv: ["FOOTBALL_DATA_KEY"],
    note: "free-tier match results are keyed and quota-limited to 10 requests/minute",
  },
  "ESPN": {
    host: "site.api.espn.com",
    url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?limit=1",
    note: "canonical boxscore fallback requires an ESPN-native event ID and a non-pre match state",
  },
  "StatsBomb": {
    host: "raw.githubusercontent.com",
    url: "https://raw.githubusercontent.com/statsbomb/open-data/master/data/competitions.json",
    note: "open data is static and mostly historical — recent matches are skipped gracefully",
  },
  "datafc": {
    keyEnv: ["DATAFCC_ENDPOINT"],
    note: "self-hosted sidecar — probed only when DATAFCC_ENDPOINT is set",
  },
  "FBref": {
    host: "fbref.com",
    url: "https://fbref.com/en/",
    note: "403s from their WAF are environment issues; the handler logs them and moves on",
  },
  "Understat": {
    host: "understat.com",
    url: "https://understat.com/",
    note: "Big-5 leagues only",
  },
  "OpenLigaDB": {
    host: "api.openligadb.de",
    url: "https://api.openligadb.de/getavailableleagues",
    note: "German leagues only",
  },
  "Highlightly": {
    host: "soccer.highlightly.net",
    url: `https://soccer.highlightly.net/matches?date=${new Date().toISOString().slice(0, 10)}`,
    keyEnv: ["HIGHLIGHTLY_KEY"],
    note: "matches and statistics use Highlightly-native match IDs and the x-rapidapi-key header",
  },
  "StrikerAPI": {
    host: "mcp.strikerapi.com",
    url: "https://mcp.strikerapi.com/",
    keyEnv: ["STRIKERAPI_API_KEY"],
    note: "match statistics use a provider-native game ID; odds in the provider response are excluded",
  },
  "PitchAPI": {
    host: "api.pitchapi.dev",
    url: `https://api.pitchapi.dev/v1/date/${new Date().toISOString().slice(0, 10)}?status=played`,
    keyEnv: ["PITCHAPI_API_KEY"],
    note: "match statistics use a provider-native ID and a verified full-match period",
  },
  "worldcup2026": {
    host: "worldcup2026-api.vercel.app",
    url: "https://worldcup2026-api.vercel.app/api/teams",
    note: "World Cup feed only — other leagues are gated off before any request",
  },
  "TheSportsDB": {
    host: "www.thesportsdb.com",
    url: "https://www.thesportsdb.com/api/v1/json/3/all_leagues.php",
    keyEnv: ["THESPORTSDB_KEY"],
    note: "falls back to the public free test key \"3\" (rate-limited) when unset",
  },
  "GitHubDatasets": {
    host: "raw.githubusercontent.com",
    url: "https://raw.githubusercontent.com/schochastics/football-data/main/README.md",
    note: "historical CSV backfill — matches located by date + teams, not ESPN ids",
  },
};

/** Outcomes that prove the host was actually contacted. */
const REACHED = new Set([
  "ok",
  "not-found",
  "rate-limited",
  "server-error",
  "http-error",
  "invalid-json",
  "empty",
]);

export async function GET(req: Request) {
  const url = new URL(req.url);
  const timeoutMs = Math.min(
    Math.max(Number(url.searchParams.get("timeout")) || 3_000, 1000),
    3_000,
  );
  const started = Date.now();

  // Universal Ask state: per-source health + the last orchestration trace.
  const diag = oracleStatsDiagnostics();
  const sourceCatalog = getOracleSourceCatalog();

  // Live key check for API-Football (GET /status with the configured key).
  const apiFootballKey = await checkApiFootballKey({ timeoutMs });

  const rows = await Promise.all(
    diag.sources.map(async (s) => {
      const probe = PROBES[s.source as StatSourceName] ?? {};
      // datafc is self-hosted: probe the configured endpoint when present.
      const probeUrl = s.source === "datafc"
        ? (process.env.DATAFCC_ENDPOINT ?? "").trim()
        : (probe.url ?? "");

      let live: {
        url: string;
        outcome: string;
        httpStatus: number | null;
        ms: number;
        reachable: boolean;
      } | null = null;
      if (probeUrl) {
        const t0 = Date.now();
        const res = await fetchWithTimeout(probeUrl, { timeoutMs, text: true });
        live = {
          url: probeUrl,
          outcome: res.status,
          httpStatus: res.httpStatus,
          ms: Date.now() - t0,
          reachable: REACHED.has(res.status),
        };
      }

      // Key validity: API-Football is verified live; TheSportsDB is always
      // usable (free test key default); other keyed sources are env-based.
      let keyValid: boolean | null;
      if (s.source === "API-Football") keyValid = apiFootballKey.valid;
      else if (s.source === "TheSportsDB") keyValid = true;
      else keyValid = s.keyPresent;

      let status: string;
      if (!s.registered) status = "no-handler";
      else if (keyValid === false) status = "key-missing-or-invalid";
      else if (s.coolingDown) status = "cooldown";
      else if (live && !live.reachable) status = "host-unreachable";
      else if (s.lastSuccessAt) status = "ok";
      else if (s.lastFailureAt) status = "ok-no-data";
      else status = "not-attempted";

      return {
        source: s.source,
        priority: s.priority,
        host: probe.host ?? null,
        status,
        reachable: live ? live.reachable : null,
        probe: live,
        requiresEnv: s.requiresEnv,
        keyPresent: s.keyPresent,
        keyValid,
        ...(s.source === "API-Football" ? { keyNote: apiFootballKey.note } : {}),
        ...(probe.note ? { note: probe.note } : {}),
        coolingDown: s.coolingDown,
        lastAttemptAt: s.lastAttemptAt,
        lastSuccessAt: s.lastSuccessAt,
        lastSuccessFields: s.lastSuccessFields,
        lastFailureAt: s.lastFailureAt,
        lastFailureReason: s.lastFailureReason,
        lastFailureShort: s.lastFailureShort,
        lastFailureHttpStatus: s.lastFailureHttpStatus,
        lastReachableAt: s.lastReachableAt,
      };
    }),
  );

  const count = (f: (r: (typeof rows)[number]) => boolean): number =>
    rows.filter(f).length;

  const summary = {
    total: rows.length,
    ok: count((r) => r.status === "ok"),
    keyMissingOrInvalid: count((r) => r.status === "key-missing-or-invalid"),
    hostUnreachable: count((r) => r.status === "host-unreachable"),
    cooldown: count((r) => r.status === "cooldown"),
    okNoData: count((r) => r.status === "ok-no-data"),
    notAttempted: count((r) => r.status === "not-attempted"),
  };

  return Response.json(
    {
      checkedAt: new Date().toISOString(),
      timeoutMs,
      elapsedMs: Date.now() - started,
      summary,
      sources: rows,
      sourceRegistry: {
        url: "/api/stats/sources",
        catalogCount: sourceCatalog.length,
        canonicalHandlerCount: sourceCatalog.filter((source) => source.canonical_stats.state === "handler-registered").length,
        configuredCanonicalAdapterCount: sourceCatalog.filter((source) => source.canonical_stats.state === "configured-adapter").length,
        notIntegratedCanonicalCandidates: sourceCatalog
          .filter((source) => source.canonical_stats.state === "not-integrated")
          .map((source) => source.name),
      },
      apiFootballKey,
      // The exact per-source failure reasons from the aggregator's last walk —
      // this is what the UI can surface next to a Synthetic data-quality badge.
      diagnostics: {
        lastWalkAt: diag.lastWalkAt,
        lastCacheKey: diag.lastCacheKey,
        lastOutcome: diag.lastOutcome,
        lastPrimarySource: diag.lastPrimarySource,
        lastFieldCount: diag.lastFieldCount,
        perSourceFailures: diag.perSourceFailures,
      },
      hint:
        summary.hostUnreachable > 0
          ? "One or more hosts are unreachable — an egress/allowlist problem. Add the hosts to the allowlist (docs/NETWORK_ALLOWLIST.md) and re-run GET /api/diagnostics/connectivity."
          : summary.keyMissingOrInvalid > 0
            ? "One or more sources have a missing/invalid key — check .env.local. TheSportsDB always works via its free test key."
            : "All sources are reachable and keyed. 'ok-no-data' means the host answered but has no record of recent matches (expected for historical sources).",
    },
    { headers: { "cache-control": "no-store" } },
  );
}
