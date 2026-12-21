// ĞIGI GIVØ — Ranking-mode performance API.
//
// Returns a per-mode performance report (Ranks A–D plus the Rank E Vault shortlist).
// The default comparison is the pre-kickoff ranked snapshots in performance_log;
// value bets and slips can be included
// explicitly with source=all.
//
// Query parameters
//   days    7 | 30 | 90 | all | <n>     window on the bet date (default 30)
//   from    YYYY-MM-DD                  custom range start (overrides days)
//   to      YYYY-MM-DD                  custom range end
//   mode    A | B | C | D | E | all     restrict the returned reports
//   league  free text                   matches competition name or slug
//   result  WIN|LOSS|PUSH|VOID|PENDING  result filter
//   source  pick | valueBet | slip | all  product filter (default pick)
//   search  free text                   match / market / selection search
//   limit   max bet rows per mode (default 1500, max 5000)
//   refresh true                        bypass cache and force fresh calculation
//
// All aggregation lives in `@/lib/performance/modeAnalytics` (pure + unit
// tested); this route only loads rows, normalises them and applies filters.

import { db } from "@/db";
import { accumulatorPerformance, performanceLog, rankingForecastSnapshots, savedSlips, valueBetLog } from "@/db/schema";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import {
  RANKING_MODES,
  applyFilters,
  betFromSlipRow,
  betFromValueBetRow,
  betsFromPerformanceRow,
  buildComparison,
  buildModeReport,
  dayOffset,
  perfectMatch,
  type ModeBet,
  type RankingModeKey,
} from "@/lib/performance/modeAnalytics";
import { mergePerformanceSnapshotRows } from "@/lib/performance/forecastSnapshot";
import { requireAppAuth } from "@/lib/apiAuth";

export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 1500;
const MAX_LIMIT = 5000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

type CacheEntry = {
  data: unknown;
  timestamp: number;
};

// In-memory cache at module level for 1-hour TTL
const cache = new Map<string, CacheEntry>();

function getCacheKey(url: URL): string {
  const days = url.searchParams.get("days") ?? "30";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  const mode = (url.searchParams.get("mode") ?? "all").toUpperCase();
  const league = url.searchParams.get("league") ?? "";
  const result = url.searchParams.get("result") ?? "";
  const source = url.searchParams.get("source") ?? "pick";
  const search = url.searchParams.get("search") ?? "";
  const limit = url.searchParams.get("limit") ?? "";
  // Key includes date range and all relevant filters
  return `modes:${days}:${from}:${to}:${mode}:${league}:${result}:${source}:${search}:${limit}`;
}

function parseWindow(url: URL): { from: string; to: string | null; days: string } {
  const now = new Date();
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const daysRaw = (url.searchParams.get("days") ?? "30").toLowerCase();

  if (from) return { from, to: to ?? null, days: "custom" };
  if (daysRaw === "all") return { from: dayOffset(now, 3650), to: to ?? null, days: "all" };
  const days = Math.min(Math.max(Number(daysRaw) || 30, 1), 3650);
  return { from: dayOffset(now, days), to: to ?? null, days: String(days) };
}

export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const isRefresh = url.searchParams.get("refresh") === "true";
    const cacheKey = getCacheKey(url);

    // If refresh is requested, delete the cached entry for this request to force fresh calculation
    if (isRefresh) {
      cache.delete(cacheKey);
      // Also clear any other entries if user wants a full fresh refresh - to ensure no stale data
      // But per spec we only need to ignore this key; we still bypass cache check below
    }

    // Check cache if not a refresh request
    if (!isRefresh) {
      const cached = cache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
        return Response.json(cached.data, {
          headers: { "Cache-Control": "no-store", "X-Cache": "HIT" },
        });
      }
      // Auto-clear expired entry
      if (cached) {
        cache.delete(cacheKey);
      }
    }

    const window = parseWindow(url);
    const since = new Date(`${window.from}T00:00:00.000Z`);
    const through = window.to ? new Date(`${window.to}T23:59:59.999Z`) : null;
    const modeParam = (url.searchParams.get("mode") ?? "all").trim().toUpperCase();
    if (modeParam !== "ALL" && !RANKING_MODES.includes(modeParam as RankingModeKey)) {
      return Response.json({ ok: false, error: "Unknown ranking mode." }, { status: 400 });
    }
    const limit = Math.min(
      Math.max(Number(url.searchParams.get("limit")) || DEFAULT_LIMIT, 50),
      MAX_LIMIT,
    );
    const filters = {
      from: window.from,
      to: window.to,
      league: url.searchParams.get("league"),
      result: url.searchParams.get("result"),
      // The endpoint compares A–E ranked forecasts by default. Other products
      // are available explicitly with source=all/valueBet/slip.
      source: url.searchParams.get("source") ?? "pick",
      search: url.searchParams.get("search"),
    };

    const [joinedPerfRows, valueRows, slipRows] = await Promise.all([
      db.select({ performance: performanceLog, snapshot: rankingForecastSnapshots })
        .from(performanceLog)
        .leftJoin(rankingForecastSnapshots, eq(performanceLog.forecastSnapshotId, rankingForecastSnapshots.id))
        .where(and(
        gte(performanceLog.matchDate, window.from),
        ...(window.to ? [lte(performanceLog.matchDate, window.to)] : []),
        isNull(performanceLog.feature),
        eq(performanceLog.isPreMatch, true),
        inArray(performanceLog.rankingMode, [...RANKING_MODES]),
      )).limit(30000),
      db.select().from(valueBetLog).where(and(
        gte(valueBetLog.matchDate, window.from),
        ...(window.to ? [lte(valueBetLog.matchDate, window.to)] : []),
        eq(valueBetLog.isPreMatch, true),
        inArray(valueBetLog.rankingMode, [...RANKING_MODES]),
      )).limit(30000),
      db.select().from(savedSlips).where(and(
        gte(savedSlips.createdAt, since),
        ...(through ? [lte(savedSlips.createdAt, through)] : []),
        eq(savedSlips.isPreMatch, true),
        inArray(savedSlips.rankingMode, [...RANKING_MODES]),
      )).limit(5000),
    ]);
    const slipPerformanceRows = slipRows.length > 0
      ? await db.select().from(accumulatorPerformance)
          .where(inArray(accumulatorPerformance.slipId, slipRows.map((row) => row.id)))
          .limit(5000)
      : [];
    const slipPerformanceById = new Map(slipPerformanceRows.map((row) => [row.slipId, row]));

    const perfRows = mergePerformanceSnapshotRows(joinedPerfRows);

    // Pending performance rows inside the loaded window — the dashboard
    // backstop settles exactly these after the response is sent (see below).
    const pendingPerformanceEventIds = [...new Set(
      perfRows
        .filter((row) => (row.pending ?? 0) > 0)
        .map((row) => String(row.eventId)),
    )];

    // ── Normalise every product into a single bet stream ────────────────────
    const bets: ModeBet[] = [];
    const perfect = new Map<RankingModeKey, Set<string>>();
    const matches = new Map<RankingModeKey, Set<string>>();

    for (const row of perfRows) {
      const rowBets = betsFromPerformanceRow(row);
      if (rowBets.length === 0) continue;
      const mode = rowBets[0].mode;
      const matchingPicks = applyFilters(rowBets, filters);
      bets.push(...matchingPicks);
      if (matchingPicks.length === 0) continue;

      // Match-level extras follow the same report filters. Count distinct
      // event IDs so an accidental duplicate row cannot inflate coverage.
      const eventId = String(row.eventId);
      const matchSet = matches.get(mode) ?? new Set<string>();
      matchSet.add(eventId);
      matches.set(mode, matchSet);
      if (perfectMatch(row)) {
        const perfectSet = perfect.get(mode) ?? new Set<string>();
        perfectSet.add(eventId);
        perfect.set(mode, perfectSet);
      }
    }
    for (const row of valueRows) {
      const bet = betFromValueBetRow(row);
      if (bet) bets.push(bet);
    }
    for (const row of slipRows) {
      const audit = slipPerformanceById.get(row.id);
      const bet = betFromSlipRow({
        ...row,
        effectiveOdds: audit?.combinedOdds ?? null,
        returnAmount: audit?.returnAmount ?? null,
        pnl: audit?.pnl ?? null,
      });
      if (bet) bets.push(bet);
    }

    const filtered = applyFilters(bets, filters);
    const now = new Date();
    const reports = RANKING_MODES.map((mode) =>
      buildModeReport(
        mode,
        filtered.filter((b) => b.mode === mode),
        {
          tenOfTenHits: perfect.get(mode)?.size ?? 0,
          matchesTracked: matches.get(mode)?.size ?? 0,
          now,
        },
      ),
    );

    const comparison = buildComparison(reports);
    const selected = modeParam === "ALL"
      ? reports
      : reports.filter((r) => r.mode === modeParam);

    // Trim the raw bet log (charts/aggregates already used the full stream).
    const modes = selected.map((report) => ({
      ...report,
      betsTotal: report.bets.length,
      betsTruncated: report.bets.length > limit,
      bets: report.bets.slice(0, limit),
    }));

    const responseData = {
      ok: true,
      generatedAt: now.toISOString(),
      window: { days: window.days, from: window.from, to: window.to },
      filters: {
        mode: modeParam,
        league: filters.league ?? "",
        result: filters.result ?? "",
        source: filters.source ?? "",
        search: filters.search ?? "",
      },
      totals: {
        performanceRows: perfRows.length,
        valueBetRows: valueRows.length,
        slipRows: slipRows.length,
        bets: filtered.length,
      },
      comparison,
      modes,
    };

    // Dashboard backstop (settle-on-arrival): this load displayed those
    // pending rows, so settle them right after the response is sent —
    // idempotent per match (CAS guards) and capped so one load never
    // schedules an unbounded settle wave. Cache hits skip this by design
    // (TTL-bounded); the finished-match view and post-match stats arrival
    // hooks plus the cron sweep remain the guarantees.
    if (pendingPerformanceEventIds.length > 0) {
      scheduleEnsureSettled(pendingPerformanceEventIds.slice(0, 20));
    }

    // Store in cache with fresh timestamp
    cache.set(cacheKey, { data: responseData, timestamp: Date.now() });

    return Response.json(responseData, {
      headers: { "Cache-Control": "no-store", "X-Cache": isRefresh ? "REFRESH" : "MISS" },
    });
  } catch (error) {
    console.error("Ranking mode performance API error", error);
    return Response.json(
      { ok: false, error: "Unable to load ranking mode performance." },
      { status: 500 },
    );
  }
}
