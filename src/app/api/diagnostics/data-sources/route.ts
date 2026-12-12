// ĞIGI GIVØ — Per-source data health diagnostics.
//
//   GET /api/diagnostics/data-sources
//   GET /api/diagnostics/data-sources?timeout=8000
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

const PROBES: Partial<Record<StatSourceName, SourceProbe>> = {
  "SportScore": {
    host: "sportscore.com",
    url: "https://sportscore.com/api/v1/sports",
  },
  "API-Football": {
    host: "v3.football.api-sports.io",
    url: "https://v3.football.api-sports.io/status",
    keyEnv: ["API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
  },
  "StatsBomb": {
    host: "raw.githubusercontent.com",
    note: "disabled by the 34-source manifest; diagnostics do not probe this host",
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
  "worldcup2026": {
    host: "worldcup2026-api.vercel.app",
    note: "disabled by the 34-source manifest; diagnostics do not probe this host",
  },
  "TheSportsDB": {
    host: "www.thesportsdb.com",
    url: "https://www.thesportsdb.com/api/v1/json/3/all_leagues.php",
    keyEnv: ["THESPORTSDB_KEY"],
    note: "falls back to the public free test key \"3\" (rate-limited) when unset",
  },
  "GitHubDatasets": {
    host: "raw.githubusercontent.com",
    note: "disabled by the 34-source manifest; diagnostics do not probe this host",
  },
  "OpenFootAPI": {
    host: "openfootapi.com",
    url: "https://openfootapi.com/v1/health",
    keyEnv: ["OPENFOOT_API_KEY"],
    note: "native fixture ID lookup; xG is available only after kickoff and requires a Developer+ key",
  },
  FotMob: { host: "www.fotmob.com", note: "registered scaffold; no provider request until the endpoint/payload contract is verified" },
  Bzzoiro: { host: "sports.bzzoiro.com", keyEnv: ["BZOOIRO_KEY"], note: "finished-match xG adapter; no standalone health probe" },
  SofaScoreExtra: { host: "api.sofascore.com", note: "registered scaffold; native event ID and response schema are not verified" },
  FootballStandings: { host: "site.api.espn.com", note: "ESPN is an adjacent fixture/summary feed; no separate standings adapter is enabled" },
  ClubElo: { host: "api.clubelo.com", note: "registered scaffold; Elo has no canonical match-stat field" },
  "Open-Meteo": { host: "api.open-meteo.com", note: "registered scaffold; venue coordinates are not present in the match query" },
  "ASA Public": { host: "api.americansocceranalysis.com", note: "manifest-provided host; no verified endpoint contract" },
  MoviOdds: { host: "api.moviodds.com", note: "odds are handled separately by Market Wing; no canonical-stat probe" },
  Oddsmagnet: { host: "api.oddsmagnet.com", note: "odds are handled separately by Market Wing; no canonical-stat probe" },
  OddsBench: { host: "api.oddsbench.com", note: "manifest-provided host; no verified endpoint contract" },
  livescoreFootball: { host: "worldcup26.ir", note: "tournament live-score host; no verified match-stat endpoint" },
  FootballVideos: { host: "videos.example.com", note: "example.com placeholder; never contacted" },
  StrikerAPI: { host: "api.strikerapi.com", keyEnv: ["STRIKERAPI_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  PitchAPI: { host: "api.pitchapi.com", keyEnv: ["PITCHAPI_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  PlayerElo: { host: "api.playerelo.com", keyEnv: ["PLAYERELO_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  KickoffAPI: { host: "api.kickoffapi.com", keyEnv: ["KICKOFFAPI_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  FootballLeagues: { host: "api.footballleagues.com", keyEnv: ["FOOTBALLLEAGUES_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  FootyStats: { host: "api.footystats.com", keyEnv: ["FOOTYSTATS_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  Lumify: { host: "api.lumify.com", keyEnv: ["LUMIFY_KEY"], note: "betting-split host; no canonical-stat adapter is enabled" },
  FDB4: { host: "api.fdb4.com", keyEnv: ["FDB4_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  FootballMashape: { host: "football-api.p.mashape.com", keyEnv: ["FOOTBALL_DATA_MASHAPE_KEY"], note: "registered scaffold; endpoint contract is unverified" },
  Transfermarkt: { host: "transfermarkt-api.vercel.app", note: "wrapper path and response schema are unverified" },
};

/** Canonical handlers that intentionally fail closed in this manifest. */
const DISABLED_SOURCES = new Set<StatSourceName>([
  "FotMob",
  "SofaScoreExtra",
  "FootballStandings",
  "ClubElo",
  "Open-Meteo",
  "ASA Public",
  "MoviOdds",
  "Oddsmagnet",
  "OddsBench",
  "livescoreFootball",
  "FootballVideos",
  "StrikerAPI",
  "PitchAPI",
  "PlayerElo",
  "KickoffAPI",
  "FootballLeagues",
  "FootyStats",
  "Lumify",
  "FDB4",
  "FootballMashape",
  "Transfermarkt",
  "StatsBomb",
  "worldcup2026",
  "GitHubDatasets",
]);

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
    Math.max(Number(url.searchParams.get("timeout")) || 6000, 1000),
    15_000,
  );
  const started = Date.now();

  // Universal Ask state: per-source health + the last orchestration trace.
  const diag = oracleStatsDiagnostics();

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

      const disabled = DISABLED_SOURCES.has(s.source as StatSourceName);
      // Key validity: API-Football is verified live; TheSportsDB is always
      // usable (free test key default); other enabled keyed sources are env-based.
      // Disabled adapters cannot validate credentials, even if a key is present.
      let keyValid: boolean | null;
      if (disabled) keyValid = null;
      else if (s.source === "API-Football") keyValid = apiFootballKey.valid;
      else if (s.source === "TheSportsDB") keyValid = true;
      else keyValid = s.keyPresent;

      let status: string;
      if (!s.registered) status = "no-handler";
      else if (disabled) status = "disabled";
      else if (keyValid === false) status = "key-missing-or-invalid";
      else if (s.coolingDown) status = "cooldown";
      else if (live && !live.reachable) status = "host-unreachable";
      else if (s.lastSuccessAt) status = "ok";
      else if (s.lastFailureAt) status = "ok-no-data";
      else status = "not-attempted";

      return {
        source: s.source,
        priority: s.priority,
        enabled: s.registered && !disabled,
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
    disabled: count((r) => r.status === "disabled"),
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
            ? "One or more enabled sources have a missing/invalid key — check .env.local. TheSportsDB always works via its free test key."
            : summary.disabled > 0
              ? `${summary.disabled} registered sources are intentionally disabled until their contracts are verified; keys alone do not activate them.`
              : "All enabled sources are reachable and keyed. 'ok-no-data' means the host answered but has no record of recent matches.",
    },
    { headers: { "cache-control": "no-store" } },
  );
}
