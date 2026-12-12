// ĞIGI GIVØ — One-time historical performance backfill.
//
// Fetches historical fixtures for ALL competitions (multi-source aggregator:
// ESPN primary, TheSportsDB / OpenLigaDB / API-Football fallbacks), runs each
// finished match through the current prediction engine (multi-source
// enrichment + confidence gate) and writes the settled verifications to the
// performance tables with leagueSlug + competitionName populated.
//
// Trigger manually via POST. Protected by BACKFILL_SECRET or CRON_SECRET, sent
// as `Authorization: Bearer <secret>` (header only — no query secret).
// Idempotent: re-running skips matches already
// in performance_log, so partial runs can simply be repeated.
//
//   curl -X POST "https://…/api/backfill/performance" \
//     -H "Authorization: Bearer $BACKFILL_SECRET" \
//     -H "Content-Type: application/json" \
//     -d '{ "days": 60 }'
//
// Body (all optional):
//   days         number   look-back window in days            (default 60)
//   from / to    string   explicit YYYY-MM-DD range (overrides days)
//   leagues      string[] subset of league slugs               (default: ALL)
//   timeBudgetMs number   stop starting new matches after      (default 240000)
//
// Response: { totalProcessed, totalSucceeded, totalFailed, ... }

import { db } from "@/db";
import { requireBackfillAuth } from "@/lib/apiAuth";
import { performanceLog } from "@/db/schema";
import { eq } from "drizzle-orm";
import { LEAGUES } from "@/lib/leagues";
import { runOracleAllModesWithStandings } from "@/lib/engine/oracle";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";
import { evaluateFinishedMatch } from "@/lib/engine";
import {
  fetchApiFootballFixtures,
  fetchEspnFixtures,
  fetchOpenLigaDbFixtures,
  fetchTheSportsDbFixtures,
  savePerformanceLog,
  buildTop10Detail,
  fetchEspnBoxscore,
  saveValueBets,
  oddsFromFixture,
  statsToBoxscore,
  type AggregatedFixture,
  type CompetitionFixtures,
} from "../../cron/daily-picks/core";
import { peekOracleStats } from "@/lib/data/oracleStatsService";
import { canonicalStatsAdvancedEvidence } from "@/lib/engine/advancedEvidence";
import type { FixtureLite } from "@/lib/espn";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const env = (name: string): string => (process.env[name] ?? "").trim();

// ─── Historical stats priority (Part 5) ──────────────────────────────────────
// Live APIs rarely serve matches older than a few days. For backfill, the
// aggregator tries the GitHub-backed sources FIRST, then falls through to the
// live sources for whatever they still serve.
const GITHUB_FIRST_PRIORITY = [
  "StatsBomb",
  "GitHubDatasets",
  "SportScore",
  "API-Football",
  "datafc",
  "worldcup2026",
  "FBref",
  "TheSportsDB",
  "OpenLigaDB",
  "Highlightly",
  "Understat",
  // Added after the original historical source order; it remains eligible but
  // follows the GitHub-first sources because it primarily serves recent xG.
  "OpenFootAPI",
];

/** Read the (already cached) canonical stats for a fixture — populated by the
 *  oracle run above with the GitHub-first priority. */
function peekStats(fx: FixtureLite) {
  return peekOracleStats({
    leagueSlug: fx.leagueSlug,
    eventId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    date: fx.date,
    // The cache key is state-aware — use the same GitHub-first order and state
    // as the oracle run or the read silently misses.
    state: fx.state,
  }, { priority: GITHUB_FIRST_PRIORITY })?.stats ?? null;
}

// ─── Date window helpers ──────────────────────────────────────────────────────

function fmtDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function fmtCompact(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

interface Window {
  from: Date;
  to: Date;
  days: string[];       // YYYY-MM-DD, inclusive
  compactDays: string[];// YYYYMMDD
}

function resolveWindow(body: { from?: string; to?: string; days?: number }): Window {
  const to = body.to ? new Date(`${body.to}T23:59:59Z`) : new Date();
  const days = Number.isFinite(body.days) && (body.days ?? 0) > 0 ? Math.round(body.days!) : 60;
  const from = body.from
    ? new Date(`${body.from}T00:00:00Z`)
    : new Date(to.getTime() - (days - 1) * 24 * 3600_000);

  const daysList: string[] = [];
  const compact: string[] = [];
  const cursor = new Date(from);
  while (cursor <= to) {
    daysList.push(fmtDay(cursor));
    compact.push(fmtCompact(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return { from, to, days: daysList, compactDays: compact };
}

// ─── Multi-source historical fixture fetching per league ─────────────────────

async function fetchHistoricalForLeague(
  slug: string,
  window: Window,
): Promise<AggregatedFixture[]> {
  // ESPN primary — scoreboard range queries in ≤7-day chunks (limit=50).
  const chunks: AggregatedFixture[] = [];
  for (let i = 0; i < window.compactDays.length; i += 7) {
    const range = `${window.compactDays[i]}-${window.compactDays[Math.min(i + 6, window.compactDays.length - 1)]}`;
    chunks.push(...(await fetchEspnFixtures(slug, range)));
  }

  // Fallbacks only when ESPN returned nothing for the league (smaller leagues).
  if (chunks.length === 0) {
    if (slug.startsWith("ger.")) {
      chunks.push(...(await fetchOpenLigaDbFixtures(window.from, window.to)));
    }
    if (chunks.length === 0) {
      chunks.push(...(await fetchTheSportsDbFixtures(window.days)));
    }
    if (chunks.length === 0) {
      chunks.push(...(await fetchApiFootballFixtures(window.days)));
    }
  }
  return chunks;
}

// ─── Main backfill ────────────────────────────────────────────────────────────

export interface BackfillSummary {
  ok: boolean;
  totalProcessed: number;
  totalSucceeded: number;
  totalFailed: number;
  leaguesSwept: number;
  valueBetsLogged: number;
  evidenceRejectedMatches: number;
  window: { from: string; to: string };
  failures: Array<{ leagueSlug: string; eventId: string; error: string }>;
  ranAt: string;
}

async function runBackfill(body: {
  from?: string; to?: string; days?: number; leagues?: string[]; timeBudgetMs?: number;
}): Promise<BackfillSummary> {
  const window = resolveWindow(body);
  const budget = Number.isFinite(body.timeBudgetMs) && (body.timeBudgetMs ?? 0) > 0
    ? body.timeBudgetMs!
    : 240_000;
  const deadline = Date.now() + budget;

  const allowlist = new Set((body.leagues ?? []).filter(Boolean));
  const slugs = LEAGUES.map((l) => l.slug).filter((s) => allowlist.size === 0 || allowlist.has(s));

  const summary: BackfillSummary = {
    ok: true,
    totalProcessed: 0,
    totalSucceeded: 0,
    totalFailed: 0,
    leaguesSwept: 0,
    valueBetsLogged: 0,
    evidenceRejectedMatches: 0,
    window: { from: fmtDay(window.from), to: fmtDay(window.to) },
    failures: [],
    ranAt: new Date().toISOString(),
  };

  console.log(
    `[Backfill] Starting historical sweep ${summary.window.from} → ${summary.window.to} ` +
    `(${slugs.length} competitions, budget ${Math.round(budget / 1000)}s)`,
  );

  for (const slug of slugs) {
    if (Date.now() > deadline) {
      console.log(`[Backfill] Time budget reached — ${summary.totalProcessed} matches processed; re-run to continue.`);
      break;
    }
    try {
      const fixtures = await fetchHistoricalForLeague(slug, window);
      if (fixtures.length === 0) continue;
      summary.leaguesSwept++;

      const comp: CompetitionFixtures = {
        leagueSlug: slug,
        competitionName: fixtures[0].fixture.leagueName,
        fixtures,
      };

      for (const { fixture: fx } of fixtures) {
        if (Date.now() > deadline) break;
        if (fx.state !== "post" || fx.home.score === null || fx.away.score === null) continue;
        summary.totalProcessed++;

        try {
          // Idempotency is per (eventId, rankingMode) — one performance row per
          // mode. Existing rows may pre-date late provider/boxscore data, so
          // pending rows are re-evaluated (using THEIR mode) instead of being
          // left with individual bets stuck at PENDING.
          const existing = await db
            .select({
              id: performanceLog.id,
              pending: performanceLog.pending,
              rankingMode: performanceLog.rankingMode,
            })
            .from(performanceLog)
            .where(eq(performanceLog.eventId, fx.id));

          const haveModes = new Set(
            existing.map((r) => (r.rankingMode ?? "B").toUpperCase() as string),
          );
          const missingModes = ALL_RANKING_MODES.filter((m) => !haveModes.has(m));
          const pendingRows = existing.filter((r) => r.pending > 0);
          const needWork = existing.length === 0 || missingModes.length > 0 || pendingRows.length > 0;

          if (needWork) {
            const preds = await runOracleAllModesWithStandings(fx, { statsPriority: GITHUB_FIRST_PRIORITY });
            if (preds.size === 0) {
              // Unplayable by the engine — integrity over volume.
              summary.totalFailed++;
              summary.failures.push({ leagueSlug: slug, eventId: fx.id, error: "unplayable (no real data sources)" });
              continue;
            }
            const canonicalStats = peekStats(fx);
            const bettingEvidence = canonicalStatsAdvancedEvidence(canonicalStats);
            if (!bettingEvidence.qualified) {
              summary.evidenceRejectedMatches++;
              console.info(
                `[Backfill] ${fx.home.name} vs ${fx.away.name}: value-bet logging withheld; ` +
                `advanced evidence missing ${bettingEvidence.missing.join(", ") || "field attribution"}.`,
              );
            }
            const boxscore = (await fetchEspnBoxscore(fx.leagueSlug, fx.id))
              ?? statsToBoxscore(canonicalStats);

            // 1) Re-settle rows that still carry PENDING picks, in their own mode.
            for (const row of pendingRows) {
              const rowMode: RankingMode = ALL_RANKING_MODES.includes(
                (row.rankingMode ?? "B").toUpperCase() as RankingMode,
              ) ? ((row.rankingMode ?? "B").toUpperCase() as RankingMode) : "B";
              const pred = preds.get(rowMode) ?? preds.get("B") ?? null;
              if (!pred) continue;
              evaluateFinishedMatch(fx, pred, boxscore);
              const detail = buildTop10Detail(pred);
              const hits = detail.filter((pick) => pick.outcome === "HIT").length;
              const misses = detail.filter((pick) => pick.outcome === "MISS").length;
              const pending = detail.filter((pick) => pick.outcome === "PENDING").length;
              const decided = hits + misses;
              await db.update(performanceLog).set({
                top10Detail: detail,
                hits,
                misses,
                pending,
                accuracy: decided > 0 ? hits / decided : 0,
              }).where(eq(performanceLog.id, row.id));
            }

            // 2) Save every mode this match does not have a row for yet.
            let saved = false;
            for (const mode of missingModes) {
              const pred = preds.get(mode) ?? null;
              if (!pred) continue;
              if (await savePerformanceLog(fx, comp.competitionName, pred, boxscore, mode)) {
                saved = true;
                if (bettingEvidence.qualified) {
                  const vbs = await saveValueBets(
                    fx,
                    comp.competitionName,
                    pred,
                    oddsFromFixture(fx),
                    mode,
                    bettingEvidence.qualified,
                  );
                  summary.valueBetsLogged += vbs;
                }
              }
            }
            if (saved || pendingRows.length > 0) summary.totalSucceeded++;
          } else {
            // Fully covered in a previous run — count as succeeded (idempotent no-op).
            summary.totalSucceeded++;
          }
        } catch (err) {
          summary.totalFailed++;
          summary.failures.push({
            leagueSlug: slug,
            eventId: fx.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }

        if (summary.totalProcessed % 25 === 0) {
          console.log(`[Backfill] ${summary.totalProcessed} matches processed (${summary.totalSucceeded} succeeded, ${summary.totalFailed} failed)`);
        }
      }
    } catch (err) {
      console.error(`[Backfill] SKIPPED league ${slug}:`, err instanceof Error ? err.message : String(err));
    }
  }

  console.log(
    `[Backfill] Done: ${summary.totalProcessed} processed, ${summary.totalSucceeded} succeeded, ${summary.totalFailed} failed, ` +
    `${summary.evidenceRejectedMatches} value-bet evidence-gated across ${summary.leaguesSwept} competitions`,
  );
  return summary;
}

// ─── Handler ──────────────────────────────────────────────────────────────────
// Auth lives in @/lib/apiAuth: bearer header only (no ?key= query secret),
// constant-time compare, and FAIL CLOSED in production when neither
// BACKFILL_SECRET nor CRON_SECRET is set.

export async function POST(req: Request) {
  const denied = requireBackfillAuth(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({})) as {
      from?: string; to?: string; days?: number; leagues?: string[]; timeBudgetMs?: number;
    };
    return Response.json(await runBackfill(body));
  } catch (err) {
    console.error("[Backfill] failed:", err);
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : "Backfill failed" },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  // GET exposes a dry-run of the window only (no processing).
  const denied = requireBackfillAuth(req);
  if (denied) return denied;
  const window = resolveWindow({});
  return Response.json({
    ok: true,
    hint: "POST to this endpoint to run the backfill (see route docs).",
    defaultWindow: { from: fmtDay(window.from), to: fmtDay(window.to), days: window.days.length },
  });
}
